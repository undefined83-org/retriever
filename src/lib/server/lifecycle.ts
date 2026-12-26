import { projectSql } from './project';
import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool, transaction } from './db';
import { collectionAccess, sourceAccess, type Principal } from './auth';
import { CHUNKER_VERSION, EMBEDDING_VERSION } from './config';
import { modelName } from './embedder';
import { type Parsed, validateText } from './parser';
import { ServiceError, notFound } from './errors';
import { enqueueIngest } from './jobs';
import { applyRefreshSchedule, type RefreshStateView } from './url-refresh';
export const id = (prefix: string) => prefix + '_' + randomBytes(12).toString('base64url');
export const contentHash = (pages: Parsed['pages'], format: Parsed['format']) =>
  createHash('sha256')
    .update(JSON.stringify({ pages: pages.map((p) => ({ text: p.text, page: p.page })), format }))
    .digest('hex');
export type JobReceipt = {
  job_id: string;
  source_id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  deduplicated: boolean;
};
export async function storeVersion(
  db: PoolClient,
  sourceId: string,
  parsed: Parsed,
  force = false,
  placeholder = false,
) {
  if (!placeholder) validateText(parsed);
  const hash = contentHash(parsed.pages, parsed.format);
  const source = (await db.query('SELECT * FROM source WHERE id=$1 FOR UPDATE', [sourceId]))
    .rows[0];
  const previous = (
    await db.query('SELECT * FROM source_version WHERE source_id=$1 AND version=$2', [
      sourceId,
      source.current_version,
    ])
  ).rows[0];
  if (
    !force &&
    !source.deleted_at &&
    previous?.content_sha256 === hash &&
    previous.status === 'ready' &&
    previous.embedding_model === modelName() &&
    previous.embedding_version === EMBEDDING_VERSION &&
    previous.chunker_version === CHUNKER_VERSION &&
    (
      await db.query('SELECT 1 FROM chunk WHERE source_id=$1 AND version=$2 LIMIT 1', [
        sourceId,
        source.current_version,
      ])
    ).rowCount &&
    !(
      await db.query(
        "SELECT 1 FROM job WHERE source_id=$1 AND status IN ('queued','running') LIMIT 1",
        [sourceId],
      )
    ).rowCount
  )
    return { version: source.current_version, deduplicated: true };
  const version = Number(
    (
      await db.query(
        'SELECT COALESCE(MAX(version),0)+1 AS version FROM source_version WHERE source_id=$1',
        [sourceId],
      )
    ).rows[0].version,
  );
  await db.query(
    `INSERT INTO source_version(source_id,version,content_sha256,bytes,parser,parser_version,chunker_version,embedding_model,embedding_version,status)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending')`,
    [
      sourceId,
      version,
      hash,
      Buffer.byteLength(parsed.pages.map((p) => p.text).join('\n')),
      parsed.parser,
      parsed.parserVersion,
      CHUNKER_VERSION,
      modelName(),
      EMBEDDING_VERSION,
    ],
  );
  await db.query('INSERT INTO source_content(source_id,version,pages,format) VALUES($1,$2,$3,$4)', [
    sourceId,
    version,
    JSON.stringify(parsed.pages),
    parsed.format,
  ]);
  return { version, deduplicated: false };
}
// Reserve every mutation's place while holding the source row lock. Unknown URL
// text stays empty and pending until fetched; raw documents are never retained.
export async function reserveUrlVersion(db: PoolClient, sourceId: string) {
  return storeVersion(
    db,
    sourceId,
    { pages: [], format: 'text', parser: 'pending-url', parserVersion: '1' },
    true,
    true,
  );
}
export async function updateMetadata(
  db: PoolClient,
  sourceId: string,
  metadata: { title?: string; origin?: string; kind?: string },
) {
  await db.query(
    `UPDATE source SET title=COALESCE($2,title),origin=COALESCE($3,origin),kind=COALESCE($4,kind),updated_at=now()
    WHERE id=$1 AND (title IS DISTINCT FROM COALESCE($2,title) OR origin IS DISTINCT FROM COALESCE($3,origin) OR kind IS DISTINCT FROM COALESCE($4,kind))`,
    [sourceId, metadata.title ?? null, metadata.origin ?? null, metadata.kind ?? null],
  );
}
export async function replaceVersionContent(
  db: PoolClient,
  sourceId: string,
  version: number,
  parsed: Parsed,
  fetchedAt?: Date,
) {
  validateText(parsed);
  await db.query(
    `UPDATE source_version SET content_sha256=$3,bytes=$4,fetched_at=COALESCE($10::timestamptz,now()),parser=$5,parser_version=$6,
    chunker_version=$7,embedding_model=$8,embedding_version=$9 WHERE source_id=$1 AND version=$2`,
    [
      sourceId,
      version,
      contentHash(parsed.pages, parsed.format),
      Buffer.byteLength(parsed.pages.map((p) => p.text).join('\n')),
      parsed.parser,
      parsed.parserVersion,
      CHUNKER_VERSION,
      modelName(),
      EMBEDDING_VERSION,
      fetchedAt ?? null,
    ],
  );
  await db.query('UPDATE source_content SET pages=$3,format=$4 WHERE source_id=$1 AND version=$2', [
    sourceId,
    version,
    JSON.stringify(parsed.pages),
    parsed.format,
  ]);
}
/** Record metadata written with a source (records.ts, retriever#34). */
export type RecordMeta = {
  scope: string;
  effective_date: string;
  source_url: string;
  status: 'active' | 'superseded';
  superseded_by: string | null;
};
export async function ingest(
  principal: Principal,
  input: {
    collection: string;
    title: string;
    kind: string;
    origin: string;
    external_key?: string;
    refresh_interval_seconds?: number | null;
  },
  parsed?: Parsed,
): Promise<JobReceipt> {
  return (await ingestSource(principal, input, parsed)).receipt;
}
/** Serialize operations on a source identity within a collection (including NULL external keys). */
export async function lockSourceKey(
  db: PoolClient,
  collectionId: string,
  identity: string | [string, string],
) {
  const key = JSON.stringify([collectionId, identity]);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,562))', [key]);
}
/** ingest() that also writes record metadata in the same transaction and says whether the source is new. */
export async function ingestSource(
  principal: Principal,
  input: {
    collection: string;
    title: string;
    kind: string;
    origin: string;
    external_key?: string;
    record?: RecordMeta;
    refresh_interval_seconds?: number | null;
  },
  parsed?: Parsed,
): Promise<{ receipt: JobReceipt; created: boolean }> {
  return transaction(async (db) => {
    const collection = await collectionAccess(principal, input.collection, true, db);
    // Serialize identity creation before selecting, including NULL external keys.
    // When superseding another record, lock both keys in sorted order to avoid deadlocks and cycles.
    const supersededBy = input.record?.superseded_by ?? null;
    let source;
    if (supersededBy !== null && input.external_key !== undefined) {
      if (supersededBy === input.external_key)
        throw new ServiceError('invalid_input', 'superseded_by: not the record itself');
      const pair = [input.external_key, supersededBy].sort();
      for (const k of pair) await lockSourceKey(db, collection.id, k);
      const locked = (
        await db.query(
          'SELECT * FROM source WHERE collection_id=$1 AND external_key=ANY($2::text[]) ORDER BY external_key FOR UPDATE',
          [collection.id, pair],
        )
      ).rows;
      source = locked.find((r) => r.external_key === input.external_key);
      const next = locked.find((r) => r.external_key === supersededBy && !r.deleted_at);
      if (!next)
        throw new ServiceError('not_found', 'superseded_by names no record in this collection');
      if (next.record_superseded_by === input.external_key)
        throw new ServiceError(
          'invalid_input',
          'superseded_by: that record is itself superseded by this one',
        );
    } else {
      await lockSourceKey(db, collection.id, input.external_key ?? [input.origin, input.title]);
      source = (
        await db.query(
          input.external_key !== undefined
            ? 'SELECT * FROM source WHERE collection_id=$1 AND external_key=$2 FOR UPDATE'
            : 'SELECT * FROM source WHERE collection_id=$1 AND external_key IS NULL AND origin=$2 AND title=$3 FOR UPDATE',
          input.external_key !== undefined
            ? [collection.id, input.external_key]
            : [collection.id, input.origin, input.title],
        )
      ).rows[0];
    }
    const created = !source;
    if (!source)
      source = (
        await db.query(
          'INSERT INTO source(id,collection_id,kind,title,origin,external_key) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
          [
            id('src'),
            collection.id,
            input.kind,
            input.title,
            input.origin,
            input.external_key ?? null,
          ],
        )
      ).rows[0];
    const stored = parsed
      ? await storeVersion(db, source.id, parsed)
      : await reserveUrlVersion(db, source.id);
    const jobId = id('job'),
      status = stored.deduplicated ? 'succeeded' : 'queued';
    if (stored.deduplicated) await updateMetadata(db, source.id, input);
    if (input.kind === 'url' && input.refresh_interval_seconds !== undefined)
      await applyRefreshSchedule(db, source.id, input.refresh_interval_seconds);
    if (input.record)
      await db.query(
        `UPDATE source SET record_scope=$2,record_effective_date=$3,record_source_url=$4,record_status=$5,
          record_superseded_by=$6,updated_at=now() WHERE id=$1`,
        [
          source.id,
          input.record.scope,
          input.record.effective_date,
          input.record.source_url,
          input.record.status,
          input.record.superseded_by,
        ],
      );
    await db.query(
      `INSERT INTO job(id,source_id,kind,status,principal_id,version,deduplicated,finished_at,payload)
   VALUES($1,$2,'ingest',$3,$4,$5,$6,CASE WHEN $6 THEN now() END,$7)`,
      [
        jobId,
        source.id,
        status,
        principal.id,
        stored.version,
        stored.deduplicated,
        JSON.stringify({
          url: input.kind === 'url' ? input.origin : undefined,
          title: input.title,
          origin: input.origin,
          kind: input.kind,
          restore: !!source.deleted_at,
        }),
      ],
    );
    if (status === 'queued') await enqueueIngest(db, [{ id: jobId, source_id: source.id }]);
    return {
      receipt: { job_id: jobId, source_id: source.id, status, deduplicated: stored.deduplicated },
      created,
    };
  });
}
export async function queueSource(
  principal: Principal,
  sourceId: string,
  kind: 'refresh' | 'reindex',
  refreshIntervalSeconds?: number | null,
) {
  return transaction(async (db) => {
    await sourceAccess(principal, sourceId, true, db);
    const source = (await db.query('SELECT * FROM source WHERE id=$1 FOR UPDATE', [sourceId]))
      .rows[0];
    if (source.deleted_at) throw notFound();
    if (kind === 'refresh' && source.kind !== 'url')
      throw new ServiceError(
        'invalid_input',
        'Re-ingest text or files with the same external_key to update them',
      );
    if (kind === 'reindex' && !source.current_version)
      throw new ServiceError('invalid_input', 'Wait for initial ingestion before reindexing');
    if (kind === 'refresh' && refreshIntervalSeconds !== undefined)
      await applyRefreshSchedule(db, sourceId, refreshIntervalSeconds);
    let stored;
    if (kind === 'refresh') stored = await reserveUrlVersion(db, sourceId);
    else {
      const current = (
        await db.query('SELECT * FROM source_content WHERE source_id=$1 AND version=$2', [
          sourceId,
          source.current_version,
        ])
      ).rows[0];
      if (!current) throw new ServiceError('not_found', 'Source content unavailable');
      stored = await storeVersion(
        db,
        sourceId,
        {
          pages: current.pages,
          format: current.format,
          parser: 'stored-extracted-text',
          parserVersion: '1',
        },
        true,
      );
    }
    const jobId = id('job');
    await db.query(
      `INSERT INTO job(id,source_id,kind,status,principal_id,payload,version) VALUES($1,$2,$3,'queued',$4,$5,$6)`,
      [
        jobId,
        sourceId,
        kind,
        principal.id,
        JSON.stringify({
          url: kind === 'refresh' ? source.origin : undefined,
        }),
        stored.version,
      ],
    );
    await enqueueIngest(db, [{ id: jobId, source_id: sourceId }]);
    return { job_id: jobId, source_id: sourceId, status: 'queued' as const, deduplicated: false };
  });
}
export async function getJob(principal: Principal, jobId: string) {
  const job = (
    await pool.query(
      `SELECT j.* FROM job j JOIN source s ON s.id=j.source_id
    JOIN "grant" g ON g.collection_id=s.collection_id AND g.principal_id=$2 WHERE j.id=$1`,
      [jobId, principal.id],
    )
  ).rows[0];
  if (!job) throw notFound();
  return {
    job_id: job.id,
    source_id: job.source_id,
    kind: job.kind,
    status: job.status,
    attempts: job.attempts,
    deduplicated: job.deduplicated,
    error: job.error_code
      ? { code: job.error_code, message: job.error_message, retryable: job.retryable }
      : null,
    created_at: job.created_at.toISOString(),
    finished_at: job.finished_at?.toISOString() ?? null,
  };
}
export async function getSource(principal: Principal, sourceId: string) {
  const s = await sourceAccess(principal, sourceId);
  const versions = (
    await pool.query(
      'SELECT version,content_sha256,bytes,fetched_at,parser,parser_version,chunker_version,embedding_model,embedding_version,status FROM source_version WHERE source_id=$1 ORDER BY version DESC',
      [sourceId],
    )
  ).rows.map((v) => ({ ...v, fetched_at: v.fetched_at.toISOString() }));
  const count = (
    await pool.query('SELECT count(*)::int AS n FROM chunk WHERE source_id=$1 AND version=$2', [
      sourceId,
      s.current_version,
    ])
  ).rows[0].n;
  const hasRefresh =
    s.refresh_interval_seconds != null ||
    s.consecutive_refresh_failures > 0 ||
    s.last_refresh_at != null;
  const refresh: RefreshStateView | undefined = hasRefresh
    ? {
        interval_seconds: s.refresh_interval_seconds ?? null,
        next_refresh_at: s.next_refresh_at?.toISOString() ?? null,
        last_refresh_at: s.last_refresh_at?.toISOString() ?? null,
        consecutive_failures: Number(s.consecutive_refresh_failures ?? 0),
        last_error: s.last_refresh_error ?? null,
      }
    : undefined;
  return {
    source_id: s.id,
    collection: s.collection,
    title: s.title,
    kind: s.kind,
    origin: s.origin,
    external_key: s.external_key,
    current_version: s.current_version,
    versions,
    chunk_count: count,
    deleted: !!s.deleted_at,
    updated_at: s.updated_at.toISOString(),
    ...(refresh ? { refresh } : {}),
  };
}
export async function listCollections(principal: Principal, withProjects = false) {
  const [collections, projects] = await Promise.all([
    pool.query(
      `SELECT c.name AS collection,c.description,g.role,count(s.id)::int AS source_count,max(s.updated_at) AS updated_at
       FROM collection c JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1
       LEFT JOIN source s ON s.collection_id=c.id AND s.deleted_at IS NULL
       WHERE c.deleted_at IS NULL GROUP BY c.id,g.role ORDER BY c.name`,
      [principal.id],
    ),
    // Only on request: clients that cached the older output schema reject unknown fields.
    withProjects
      ? pool.query<{ collection: string; project: string; source_count: number }>(
          `SELECT c.name AS collection,p.project,count(*)::int AS source_count
 FROM collection c JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1 JOIN source s ON s.collection_id=c.id AND s.deleted_at IS NULL
 CROSS JOIN LATERAL (SELECT ${projectSql('s.origin')} AS project) p WHERE c.deleted_at IS NULL AND p.project IS NOT NULL
 GROUP BY c.name,p.project ORDER BY c.name,p.project`,
          [principal.id],
        )
      : null,
  ]);
  return collections.rows.map((r) => ({
    ...r,
    updated_at: r.updated_at?.toISOString() ?? null,
    ...(projects && {
      indexed_projects: projects.rows
        .filter((p) => p.collection === r.collection)
        .map(({ project, source_count }) => ({ project, source_count })),
    }),
  }));
}
export async function listSources(
  principal: Principal,
  collection: string,
  cursor?: string,
  limit = 25,
) {
  const c = await collectionAccess(principal, collection);
  if (cursor && !/^src_[A-Za-z0-9_-]+$/.test(cursor))
    throw new ServiceError('invalid_input', 'Invalid cursor');
  const rows = (
    await pool.query(
      'SELECT id AS source_id,title,kind,origin,current_version,deleted_at IS NOT NULL AS deleted,updated_at FROM source WHERE collection_id=$1 AND ($2::text IS NULL OR id>$2) ORDER BY id LIMIT $3',
      [c.id, cursor ?? null, limit + 1],
    )
  ).rows;
  return {
    sources: rows.slice(0, limit).map((r) => ({ ...r, updated_at: r.updated_at.toISOString() })),
    next_cursor: rows.length > limit ? rows[limit - 1].source_id : null,
  };
}
export async function deleteSource(principal: Principal, sourceId: string) {
  return transaction(async (db) => {
    await sourceAccess(principal, sourceId, true, db);
    await tombstoneSources(db, [sourceId], principal.id);
    return { source_id: sourceId, deleted: true as const };
  });
}

export async function tombstoneSources(db: PoolClient, sourceIds: string[], principalId: string) {
  if (!sourceIds.length) return;
  await db.query('UPDATE source SET deleted_at=now(),updated_at=now() WHERE id=ANY($1::text[])', [sourceIds]);
  await db.query('DELETE FROM chunk WHERE source_id=ANY($1::text[])', [sourceIds]);
  await db.query('DELETE FROM source_content WHERE source_id=ANY($1::text[])', [sourceIds]);
  await db.query(
    `UPDATE job SET status='failed',error_code='not_found',error_message='Source deleted',
     retryable=false,finished_at=now(),payload=NULL WHERE source_id=ANY($1::text[]) AND status IN ('queued','running')`,
    [sourceIds],
  );
  await db.query(
    "UPDATE source_version SET status='failed',error='Source deleted' WHERE source_id=ANY($1::text[]) AND status='pending'",
    [sourceIds],
  );
  await db.query(
    `INSERT INTO job(id,source_id,kind,status,principal_id,finished_at)
     SELECT job_id,source_id,'delete','succeeded',$3,now() FROM unnest($1::text[],$2::text[]) AS j(job_id,source_id)`,
    [sourceIds.map(() => id('job')), sourceIds, principalId],
  );
}
