import { pool, transaction } from './db';
import { hashToken, newToken, type Principal } from './auth';
import { CHUNKER_VERSION, EMBEDDING_VERSION } from './config';
import { modelName } from './embedder';
import { id, storeVersion, tombstoneSources } from './lifecycle';
import { enqueueIngest } from './jobs';
import { notFound } from './errors';
import { log } from './log';

export async function deleteCollection(by: Principal, name: string) {
  const result = await transaction(async (db) => {
    // An exclusive row lock blocks new source writes and grants until the tombstone commits.
    const collection = (
      await db.query<{ id: string }>('SELECT id FROM collection WHERE name=$1 AND deleted_at IS NULL FOR UPDATE', [name])
    ).rows[0];
    if (!collection) throw notFound();
    const sources = (
      await db.query<{ id: string }>('SELECT id FROM source WHERE collection_id=$1 ORDER BY id FOR UPDATE', [collection.id])
    ).rows;
    await tombstoneSources(db, sources.map((source) => source.id), by.id);
    const grants = await db.query('DELETE FROM "grant" WHERE collection_id=$1', [collection.id]);
    await db.query('UPDATE collection SET deleted_at=now() WHERE id=$1', [collection.id]);
    return { collection: name, deleted: true, sources_deleted: sources.length, grants_revoked: grants.rowCount ?? 0 };
  });
  log.info({ by: by.name, ...result }, 'collection_deleted');
  return result;
}

/** Sources locked and queued per committed transaction by `reindex --stale-embedding`. */
export const DEFAULT_REINDEX_BATCH = 100;
export type BulkReindexResult = {
  queued: number;
  batches: number;
  jobs: { source_id: string; job_id: string }[];
  failed: { source_id: string; error: string }[];
  /** Set when a batch kept failing as a whole; earlier batches stay committed. */
  aborted?: string;
};
/** Batch-level errors worth retrying: lock or statement timeout, deadlock, serialization. */
const TRANSIENT = new Set(['55P03', '57014', '40P01', '40001']);
export const BATCH_ATTEMPTS = 3;
// CLI-only authority. A disabled principal records audit ownership without a
// usable bearer token or any grants; no MCP/HTTP tool calls this function.
// Each batch of at most `batch` sources is locked and queued in its own transaction, so a
// large collection never holds every source lock at once. A source that cannot be queued is
// rolled back to its savepoint, reported in `failed` and skipped; the rest still commit.
export async function bulkReindexStale(
  collection?: string,
  {
    batch = DEFAULT_REINDEX_BATCH,
    lockTimeoutMs = 10_000,
  }: { batch?: number; lockTimeoutMs?: number } = {},
): Promise<BulkReindexResult> {
  if (!Number.isSafeInteger(batch) || batch < 1) throw new Error('Batch size must be at least 1');
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1)
    throw new Error('Lock timeout must be at least 1 ms');
  if (
    collection &&
    !(await pool.query('SELECT 1 FROM collection WHERE name=$1', [collection])).rowCount
  )
    throw new Error('Collection not found');
  const auditId = await transaction(async (db) => {
    const audit = (
      await db.query(
        `INSERT INTO principal(name,token_sha256,disabled_at)
      VALUES('__retriever_admin_reindex__',$1,now()) ON CONFLICT(name) DO UPDATE SET name=EXCLUDED.name
      RETURNING id,disabled_at`,
        [hashToken(newToken())],
      )
    ).rows[0];
    if (!audit.disabled_at) throw new Error('Reserved admin audit principal must be disabled');
    return audit.id as string;
  });
  const result: BulkReindexResult = { queued: 0, batches: 0, jobs: [], failed: [] };
  // Walk sources in id order; the cursor guarantees progress past failed or skipped sources.
  let after = '';
  let attempt = 0;
  for (;;) {
    const cursor = after;
    // Recorded only once the batch has committed.
    const jobs: BulkReindexResult['jobs'] = [],
      failed: BulkReindexResult['failed'] = [];
    let done: boolean;
    try {
      done = await transaction(async (db) => {
        // Fail a batch fast on a busy source instead of waiting out the statement timeout; it is retried.
        await db.query(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
        const sources = (
          await db.query(
            `SELECT s.id FROM source s
        JOIN collection c ON c.id=s.collection_id
        JOIN source_version v ON v.source_id=s.id AND v.version=s.current_version
        WHERE s.deleted_at IS NULL AND v.status='ready' AND s.id>$5
          AND (v.embedding_version<>$1 OR v.embedding_model<>$2 OR v.chunker_version<>$4)
          AND ($3::text IS NULL OR c.name=$3)
          AND NOT EXISTS(SELECT 1 FROM job j WHERE j.source_id=s.id AND j.kind='reindex' AND j.status IN ('queued','running'))
        ORDER BY s.id LIMIT $6 FOR UPDATE OF s`,
            [EMBEDDING_VERSION, modelName(), collection ?? null, CHUNKER_VERSION, after, batch],
          )
        ).rows as { id: string }[];
        if (!sources.length) return true;
        for (const source of sources) {
          after = source.id;
          await db.query('SAVEPOINT reindex_source');
          try {
            // The batch query may have waited for this lock on an older snapshot: recheck in a fresh
            // statement that the source is still stale and has no reindex queued by someone else.
            const still = await db.query(
              `SELECT 1 FROM source s
            JOIN source_version v ON v.source_id=s.id AND v.version=s.current_version
            WHERE s.id=$1 AND s.deleted_at IS NULL AND v.status='ready'
              AND (v.embedding_version<>$2 OR v.embedding_model<>$3 OR v.chunker_version<>$4)
              AND NOT EXISTS(SELECT 1 FROM job j WHERE j.source_id=s.id AND j.kind='reindex' AND j.status IN ('queued','running'))`,
              [source.id, EMBEDDING_VERSION, modelName(), CHUNKER_VERSION],
            );
            if (!still.rowCount) {
              await db.query('RELEASE SAVEPOINT reindex_source');
              continue;
            }
            const current = (
              await db.query(
                `SELECT c.* FROM source_content c JOIN source s ON s.id=c.source_id AND s.current_version=c.version WHERE s.id=$1`,
                [source.id],
              )
            ).rows[0];
            if (!current) throw new Error('Stored content unavailable');
            const stored = await storeVersion(
              db,
              source.id,
              {
                pages: current.pages,
                format: current.format,
                parser: 'stored-extracted-text',
                parserVersion: '1',
              },
              true,
            );
            const jobId = id('job');
            // stale_upgrade: the worker skips the job if the source is current by the time it runs.
            await db.query(
              `INSERT INTO job(id,source_id,kind,status,principal_id,payload,version)
          VALUES($1,$2,'reindex','queued',$3,'{"stale_upgrade":true}',$4)`,
              [jobId, source.id, auditId, stored.version],
            );
            await enqueueIngest(db, [{ id: jobId, source_id: source.id }]);
            await db.query('RELEASE SAVEPOINT reindex_source');
            jobs.push({ source_id: source.id, job_id: jobId });
          } catch (e) {
            await db.query('ROLLBACK TO SAVEPOINT reindex_source');
            failed.push({
              source_id: source.id,
              error: e instanceof Error ? e.message : 'Reindex enqueue failed',
            });
          }
        }
        return sources.length < batch;
      });
    } catch (e) {
      after = cursor;
      const code = (e as { code?: string }).code;
      if (code && TRANSIENT.has(code) && ++attempt < BATCH_ATTEMPTS) continue;
      result.aborted = e instanceof Error ? e.message : 'Batch failed';
      break;
    }
    attempt = 0;
    if (jobs.length || failed.length) result.batches++;
    result.jobs.push(...jobs);
    result.failed.push(...failed);
    if (done) break;
  }
  result.queued = result.jobs.length;
  return result;
}
