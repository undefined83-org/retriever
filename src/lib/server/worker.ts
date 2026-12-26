import { pool, transaction } from './db';
import { chunkPages, embeddingText, type Page } from './chunker';
import { embed, modelName, tokenCounter } from './embedder';
import { encodeDocuments } from './reranker';
import { errorBody, ServiceError, logInternal } from './errors';
import { LIMITS, EMBEDDING_VERSION, CHUNKER_VERSION, config } from './config';
import { contentHash, replaceVersionContent, updateMetadata } from './lifecycle';
import type { Parsed } from './parser';
import { fetchPageConditional, logUrlScanning } from './page-fetch';
import { observeUrlRefresh } from './metrics';
import {
  loadRefreshTarget,
  recordRefreshFailure,
  recordRefreshSuccess,
  settleNotModified,
  startUrlRefreshScheduler,
} from './url-refresh';
import { startUsagePruning, stopUsagePruning } from './usage';
import { log } from './log';
import { backfillTokens } from './token-backfill';
import { CHUNK_INSERT_BATCH, insertChunks } from './chunk-insert';
import { backfillV4, embedIngestV4 } from './v4-backfill';
import { V4_EMBEDDING_VERSION } from './openrouter';
import { TrustedError } from './safe-err';
import type { PoolClient } from 'pg';
import { QUEUE, adoptQueuedJobs, bossJobId, jobBoss, stopJobBoss, type BossRole } from './jobs';
export { backfillTokens, CHUNK_INSERT_BATCH, insertChunks };
const EXPIRED = 'Job lease expired after maximum attempts';
/** A row that ran out of attempts: fail it, its pending version and a restored tombstone's content. */
async function failExhausted(db: PoolClient, jobId: string) {
  const job = (
    await db.query(
      `UPDATE job SET status='failed',error_code='internal',error_message=$2,retryable=false,
 finished_at=now(),lease_until=NULL,payload=NULL WHERE id=$1 AND status IN ('queued','running') RETURNING source_id,version`,
      [jobId, EXPIRED],
    )
  ).rows[0];
  if (!job?.version) return;
  await db.query(
    `UPDATE source_version SET status='failed',error='Job attempts exhausted' WHERE source_id=$1 AND version=$2 AND status='pending'`,
    [job.source_id, job.version],
  );
  await db.query(
    'DELETE FROM source_content c USING source s WHERE c.source_id=s.id AND s.id=$1 AND s.deleted_at IS NOT NULL AND c.version=$2',
    [job.source_id, job.version],
  );
}
/**
 * Claim the source's oldest pending row. pg-boss runs one ingest job per source at a time
 * (key_strict_fifo), so no other worker holds this source; a row still `running` belonged to a
 * worker whose heartbeat stopped. A row out of attempts fails here instead. The one exception is a
 * row a worker of the previous release still leases (`lease_until` ahead): `{ leasedMs }` says how
 * long to wait, and nothing changes.
 */
async function claim(sourceId: string) {
  return transaction(async (db) => {
    await db.query('SELECT id FROM source WHERE id=$1 FOR UPDATE', [sourceId]);
    const row = (
      await db.query(
        `SELECT id,attempts,GREATEST(0,EXTRACT(EPOCH FROM lease_until-now())*1000)::int AS leased_ms
 FROM job WHERE source_id=$1 AND status IN ('queued','running')
 ORDER BY version NULLS FIRST,created_at,id LIMIT 1 FOR UPDATE`,
        [sourceId],
      )
    ).rows[0];
    if (!row) return undefined;
    if (row.leased_ms > 0) return { leasedMs: row.leased_ms as number };
    if (row.attempts >= LIMITS.attempts) {
      await failExhausted(db, row.id);
      return undefined;
    }
    return (
      await db.query(
        `UPDATE job SET status='running',attempts=attempts+1,started_at=now(),lease_until=NULL,error_code=NULL,error_message=NULL
 WHERE id=$1 RETURNING *`,
        [row.id],
      )
    ).rows[0];
  });
}
/** Thrown to pg-boss after a retryable failure was recorded on the row, so pg-boss runs the job again. */
class RetryLater extends TrustedError {}
export type IngestData = { job_id: string; source_id: string };
/** Test-only: the end-to-end test sets RETRIEVER_E2E_HOLD to a source's external_key so
 * that source's first attempt stays `running` until the test stops the server. */
async function e2eHold(job: { source_id: string; attempts: number }) {
  const key = config().RETRIEVER_E2E_HOLD;
  if (!key || job.attempts !== 1) return;
  const row = (await pool.query('SELECT external_key FROM source WHERE id=$1', [job.source_id]))
    .rows[0];
  if (row?.external_key === key) await new Promise<never>(() => {});
}
/**
 * Runs the source's oldest pending row once. Throws RetryLater when the row should run again.
 * Returns the milliseconds to wait when a worker of the previous release still leases that row.
 */
export async function runIngest(sourceId: string): Promise<number | void> {
  const job = await claim(sourceId);
  if (!job) return;
  if ('leasedMs' in job) return job.leasedMs;
  await e2eHold(job);
  let version: number | undefined = job.version ?? undefined;
  let isUrlFetch = job.kind === 'refresh';
  try {
    if (!version) throw new ServiceError('internal', 'Job has no reserved version', true);
    const metadata = (
      await pool.query('SELECT parser FROM source_version WHERE source_id=$1 AND version=$2', [
        job.source_id,
        version,
      ])
    ).rows[0];
    if (metadata?.parser === 'pending-url') isUrlFetch = true;
    let fetchedMeta: { etag: string | null; lastModified: string | null } | undefined;
    if (job.kind === 'reindex' || metadata?.parser === 'pending-url') {
      let parsed: Parsed | undefined;
      let notModified = false;
      if (job.kind !== 'reindex') {
        let url = job.payload.url;
        let validators: { etag?: string | null; lastModified?: string | null } | undefined;
        if (job.kind === 'refresh') {
          const target = await loadRefreshTarget(job.source_id);
          url = target.url;
          validators = target.validators;
        }
        // Fetched, rendered when a script shell, and scanned by the firewall before anything is stored.
        const fetched = await fetchPageConditional(url, validators);
        fetchedMeta = { etag: fetched.etag, lastModified: fetched.lastModified };
        if (fetched.status === 'not_modified') notModified = true;
        else parsed = fetched.parsed;
      }
      const deduplicated = await transaction(async (db) => {
        const s = (await db.query('SELECT * FROM source WHERE id=$1 FOR UPDATE', [job.source_id]))
          .rows[0];
        const j = (
          await db.query('SELECT status,attempts FROM job WHERE id=$1 FOR UPDATE', [job.id])
        ).rows[0];
        if (
          (s.deleted_at && !job.payload?.restore) ||
          j.status !== 'running' ||
          j.attempts !== job.attempts
        )
          throw new ServiceError('not_found', 'Source deleted or job lease lost');
        let fetchedAt: Date | undefined;
        if (job.kind === 'reindex' && job.payload?.stale_upgrade) {
          // A bulk stale upgrade queued earlier may have been overtaken: an ingest or refresh
          // that ran first already published a current version. Re-embedding it would only
          // invalidate fresh citations, so finish as a no-op on the current version.
          const current = (
            await db.query('SELECT * FROM source_version WHERE source_id=$1 AND version=$2', [
              job.source_id,
              s.current_version,
            ])
          ).rows[0];
          if (
            current?.status === 'ready' &&
            current.embedding_model === modelName() &&
            current.embedding_version === EMBEDDING_VERSION &&
            current.chunker_version === CHUNKER_VERSION
          ) {
            await db.query('DELETE FROM source_version WHERE source_id=$1 AND version=$2', [
              job.source_id,
              version,
            ]);
            await db.query(
              "UPDATE job SET version=$2,deduplicated=true,status='succeeded',finished_at=now(),lease_until=NULL,payload=NULL,retryable=false WHERE id=$1",
              [job.id, s.current_version],
            );
            return true;
          }
        }
        if (job.kind === 'reindex') {
          // Earlier source jobs finish first. Rebase the reserved version on the
          // current text now, so a queued reindex cannot restore an old snapshot.
          const current = (
            await db.query(
              'SELECT c.*,v.fetched_at FROM source_content c JOIN source_version v USING(source_id,version) WHERE c.source_id=$1 AND c.version=$2',
              [job.source_id, s.current_version],
            )
          ).rows[0];
          if (!current) throw new ServiceError('not_found', 'Source content unavailable');
          fetchedAt = current.fetched_at;
          parsed = {
            pages: current.pages,
            format: current.format,
            parser: 'stored-extracted-text',
            parserVersion: '1',
          };
        } else if (notModified) {
          if (s.deleted_at || !s.current_version)
            throw new ServiceError('fetch_failed', 'Unexpected 304 without current version', true);
          await settleNotModified(
            db,
            job.id,
            job.source_id,
            s.current_version,
            version!,
            fetchedMeta ?? {},
          );
          return true;
        } else {
          const current = (
            await db.query('SELECT * FROM source_version WHERE source_id=$1 AND version=$2', [
              job.source_id,
              s.current_version,
            ])
          ).rows[0];
          if (
            !s.deleted_at &&
            current?.status === 'ready' &&
            current.embedding_model === modelName() &&
            current.embedding_version === EMBEDDING_VERSION &&
            current.chunker_version === CHUNKER_VERSION &&
            current.content_sha256 === contentHash(parsed!.pages, parsed!.format) &&
            (
              await db.query('SELECT 1 FROM chunk WHERE source_id=$1 AND version=$2 LIMIT 1', [
                job.source_id,
                s.current_version,
              ])
            ).rowCount
          ) {
            await updateMetadata(db, job.source_id, job.kind === 'ingest' ? job.payload : {});
            if (fetchedMeta) await recordRefreshSuccess(db, job.source_id, fetchedMeta);
            await db.query(
              'UPDATE source_version SET fetched_at=now() WHERE source_id=$1 AND version=$2',
              [job.source_id, s.current_version],
            );
            await db.query('DELETE FROM source_version WHERE source_id=$1 AND version=$2', [
              job.source_id,
              version,
            ]);
            await db.query(
              "UPDATE job SET version=$2,deduplicated=true,status='succeeded',finished_at=now(),lease_until=NULL,payload=NULL,retryable=false WHERE id=$1",
              [job.id, s.current_version],
            );
            return true;
          }
        }
        await replaceVersionContent(db, job.source_id, version!, parsed!, fetchedAt);
        return false;
      });
      if (deduplicated) {
        if (job.kind === 'refresh') observeUrlRefresh(notModified ? 'not_modified' : 'unchanged');
        return;
      }
    }
    const content = (
      await pool.query('SELECT * FROM source_content WHERE source_id=$1 AND version=$2', [
        job.source_id,
        version,
      ])
    ).rows[0];
    if (!content) throw new ServiceError('parse_failed', 'Stored extracted text is missing');
    const chunks = chunkPages(content.pages as Page[], content.format);
    if (!chunks.length)
      throw new ServiceError('parse_failed', 'Document has no searchable passages');
    // Embed under the title the publication below will set (an ingest may rename the source).
    const title: string | null =
      job.payload?.title ??
      (await pool.query('SELECT title FROM source WHERE id=$1', [job.source_id])).rows[0]?.title ??
      null;
    const countTokens = await tokenCounter();
    const embeddings: number[][] = [];
    const texts = chunks.map((chunk) => embeddingText(title, chunk, countTokens));
    for (const t of texts) embeddings.push(await embed(t));
    const v4 = await embedIngestV4(texts);
    // Late-interaction rerank vectors of the chunk text (search scores the text, not the prefix).
    const tokens = await encodeDocuments(chunks.map((c) => c.text));
    await transaction(async (db) => {
      const s = (await db.query('SELECT * FROM source WHERE id=$1 FOR UPDATE', [job.source_id]))
        .rows[0];
      const j = (await db.query('SELECT status,attempts FROM job WHERE id=$1 FOR UPDATE', [job.id]))
        .rows[0];
      if (
        (s.deleted_at && !job.payload?.restore) ||
        j.status !== 'running' ||
        j.attempts !== job.attempts
      )
        throw new ServiceError('not_found', 'Source deleted or job lease lost');
      if (s.current_version <= version!) {
        await db.query('DELETE FROM chunk WHERE source_id=$1 AND version=$2', [
          job.source_id,
          version,
        ]);
        await insertChunks(
          db,
          job.source_id,
          version!,
          chunks,
          embeddings,
          tokens,
          CHUNK_INSERT_BATCH,
          v4 ? { vectors: v4, version: V4_EMBEDDING_VERSION } : null,
        );
        await db.query(
          "UPDATE source_version SET status='ready',error=NULL,embedding_version=$3,chunker_version=$4 WHERE source_id=$1 AND version=$2",
          [job.source_id, version, EMBEDDING_VERSION, CHUNKER_VERSION],
        );
        await db.query(
          'UPDATE source SET current_version=$2,deleted_at=NULL,updated_at=now(),title=COALESCE($3,title),origin=COALESCE($4,origin),kind=COALESCE($5,kind) WHERE id=$1',
          [
            job.source_id,
            version,
            job.payload?.title ?? null,
            job.payload?.origin ?? null,
            job.payload?.kind ?? null,
          ],
        );
        await db.query('DELETE FROM chunk WHERE source_id=$1 AND version<>$2', [
          job.source_id,
          version,
        ]);
      } else
        await db.query(
          "UPDATE source_version SET status='ready',error=NULL,embedding_version=$3,chunker_version=$4 WHERE source_id=$1 AND version=$2",
          [job.source_id, version, EMBEDDING_VERSION, CHUNKER_VERSION],
        );
      if (fetchedMeta) await recordRefreshSuccess(db, job.source_id, fetchedMeta);
      await db.query(
        "UPDATE job SET status='succeeded',finished_at=now(),lease_until=NULL,payload=NULL,retryable=false WHERE id=$1",
        [job.id],
      );
    });
    if (job.kind === 'refresh') observeUrlRefresh('updated');
  } catch (e) {
    const error = errorBody(e),
      retry = error.retryable && job.attempts < LIMITS.attempts;
    const changed = await transaction(async (db) => {
      await db.query('SELECT id FROM source WHERE id=$1 FOR UPDATE', [job.source_id]);
      const changed = await db.query(
        `UPDATE job SET status=$2,error_code=$3,error_message=$4,retryable=$5,
    finished_at=CASE WHEN $2='failed' THEN now() END,lease_until=NULL,
    next_attempt_at=now()+interval '1 second',payload=CASE WHEN $2='failed' THEN NULL ELSE payload END
    WHERE id=$1 AND status='running' AND attempts=$6`,
        [
          job.id,
          retry ? 'queued' : 'failed',
          error.code,
          error.message,
          error.retryable,
          job.attempts,
        ],
      );
      if (!retry && version && changed.rowCount) {
        // A failed restoration must leave its tombstone free of stored content.
        // Lock in the same source→job order used by publication and deletion.
        await db.query(
          'DELETE FROM source_content c USING source s WHERE c.source_id=s.id AND s.id=$1 AND s.deleted_at IS NOT NULL AND c.version=$2',
          [job.source_id, version],
        );
        await db.query(
          "UPDATE source_version SET status='failed',error=$3 WHERE source_id=$1 AND version=$2 AND status='pending'",
          [job.source_id, version, error.message],
        );
        if (isUrlFetch) await recordRefreshFailure(db, job.source_id, error.code);
      }
      return changed.rowCount;
    });
    if (!retry && changed && job.kind === 'refresh') observeUrlRefresh('failed');
    // pg-boss waits with backoff and jitter, then runs the source's job again (this row first).
    if (retry && changed) throw new RetryLater('ingest_retry', { cause: e });
  }
}
/** Rows an ingest job may run before its own; past that it retries, so one job cannot hog a worker. */
const ROWS_PER_JOB = 20;
const pending = async (jobId: string) =>
  Boolean(
    (await pool.query(`SELECT 1 FROM job WHERE id=$1 AND status IN ('queued','running')`, [jobId]))
      .rowCount,
  );
/**
 * The `ingest` handler. Each row has one pg-boss job, and the job settles only once its own row is
 * done. The source's older rows run first, in version order: normally there are none, but a pod of
 * the previous release may have queued one without a pg-boss job.
 */
export async function ingestJob(token: { data: IngestData }) {
  for (let rows = 0; await pending(token.data.job_id);) {
    if (rows >= ROWS_PER_JOB) throw new RetryLater('ingest_rows_ahead');
    const leasedMs = await runIngest(token.data.source_id);
    if (!leasedMs) rows++;
    else if (stopping) throw new RetryLater('ingest_row_leased');
    else await new Promise((r) => setTimeout(r, Math.min(leasedMs, 10_000)).unref());
  }
}
/**
 * The `ingest-dead` handler: pg-boss gave up on a source's job (its workers kept dying). Fail that
 * job's own row and delete the failed job, which would otherwise hold back the source's later jobs.
 * Only the job's own row: a retry of this handler must never fail a sibling that has not run.
 */
export async function ingestDeadJob(token: { data: IngestData }) {
  await transaction(async (db) => {
    await db.query('SELECT id FROM source WHERE id=$1 FOR UPDATE', [token.data.source_id]);
    await failExhausted(db, token.data.job_id);
  });
  await (await jobBoss()).deleteJob(QUEUE.ingest, bossJobId(token.data.job_id));
  log.warn({ jobId: token.data.job_id }, 'ingest_dead_letter');
}
/**
 * Tests and evals: fetch one ingest job, run it and settle it as a worker would. Returns false when
 * no job could be fetched (none queued, or each queued one waits behind its source's running job).
 */
export async function runOneJob(): Promise<boolean> {
  const boss = await jobBoss();
  const [token] = await boss.fetch<IngestData>(QUEUE.ingest);
  if (!token) return false;
  try {
    await ingestJob(token);
    await boss.complete(QUEUE.ingest, token);
  } catch (error) {
    if (!(error instanceof RetryLater)) logInternal(error, 'worker_database');
    await boss.fail(QUEUE.ingest, token);
  }
  return true;
}
/** Pause after each backfill batch, so a catch-up leaves the pod's one CPU to searches. */
const BACKFILL_PAUSE_MS = 1_000;
let stopping = false;
/** Ingest work waiting now: the `token-backfill` job yields to it. */
async function ingestWaiting() {
  return (
    await pool.query(
      "SELECT EXISTS(SELECT 1 FROM job WHERE status='queued' AND next_attempt_at<=now()) AS w",
    )
  ).rows[0].w as boolean;
}
/**
 * The `token-backfill` handler, scheduled every minute: fill missing rerank vectors in small batches
 * until none are left, ingest work is waiting or the worker stops. The next run continues.
 */
export async function backfillJob() {
  await adoptQueuedJobs();
  while (!stopping && !(await ingestWaiting())) {
    // Rerank token vectors first (local, free), then Voyage 4 vectors (OpenRouter, paid, capped).
    if (!(await backfillTokens()) && !(await backfillV4Safely())) return;
    await new Promise((r) => setTimeout(r, BACKFILL_PAUSE_MS).unref());
  }
}
async function backfillV4Safely() {
  try {
    return await backfillV4();
  } catch (err) {
    log.warn({ err }, 'v4_backfill_failed');
    return 0;
  }
}
let started: Promise<void> | undefined;
/**
 * Work ingest and backfill jobs until stopWorker(). The API process also prunes usage rows unless
 * `pruneUsage` is false: the separate worker Deployment (`build/scripts/worker.js`) passes false,
 * because the always-on API pod prunes there.
 */
export function startWorker({
  pruneUsage = true,
  role = 'web',
}: { pruneUsage?: boolean; role?: BossRole } = {}): Promise<void> {
  if (started) return started;
  stopping = false;
  started = (async () => {
    const boss = await jobBoss(role);
    await adoptQueuedJobs();
    await boss.work<IngestData>(QUEUE.ingest, { localConcurrency: 1 }, async ([token]) => {
      try {
        await ingestJob(token);
      } catch (error) {
        if (!(error instanceof RetryLater)) logInternal(error, 'worker_database');
        throw error;
      }
    });
    await boss.work<IngestData>(QUEUE.ingestDead, async ([token]) => ingestDeadJob(token));
    await boss.work(QUEUE.backfill, async () => {
      try {
        await backfillJob();
      } catch (error) {
        logInternal(error, 'token_backfill');
        throw error;
      }
    });
    if (pruneUsage) {
      await startUsagePruning(role);
      await startUrlRefreshScheduler(role);
    }
    logUrlScanning();
  })().catch((error) => {
    started = undefined;
    throw error;
  });
  return started;
}
/** Stop taking jobs and let the running ones finish (pg-boss waits up to 30 s), then close pg-boss. */
export async function stopWorker() {
  stopping = true;
  started = undefined;
  await stopUsagePruning();
  await stopJobBoss();
}
