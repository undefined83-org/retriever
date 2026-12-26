// Scheduled URL refresh and freshness health (upstream-tracker#40).
// Runs on pg-boss `url-refresh` every 5 minutes in the always-on web pod so KEDA wakes
// `retriever-worker` whenever a scheduled URL source comes due.
import type { PoolClient } from 'pg';
import { pool, transaction } from './db';
import { CHUNKER_VERSION, EMBEDDING_VERSION } from './config';
import { modelName } from './embedder';
import { ServiceError, logInternal } from './errors';
import { QUEUE, enqueueIngest, jobBoss, type BossRole } from './jobs';
import { id, reserveUrlVersion } from './lifecycle';
import { log } from './log';
import type { FetchValidators } from './url';

export const URL_SCHEDULER_PRINCIPAL = '__retriever_url_scheduler__';
/** Minimum scheduled refresh cadence: 1 hour. */
export const MIN_REFRESH_INTERVAL_SECONDS = 3600;
/** Maximum scheduled refresh cadence: 30 days. */
export const MAX_REFRESH_INTERVAL_SECONDS = 30 * 86_400;
/** Consecutive refresh failures before a scheduled URL counts as failing in metrics/alerts. */
export const FAILING_REFRESH_THRESHOLD = 3;
const MAX_HEADER_CHARS = 512;

export type RefreshStateView = {
  interval_seconds: number | null;
  next_refresh_at: string | null;
  last_refresh_at: string | null;
  consecutive_failures: number;
  last_error: string | null;
};

export type UrlRefreshHealthRow = {
  collection: string;
  scheduled: number;
  stale: number;
  failing: number;
};

export function clampHttpValidator(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_HEADER_CHARS) : null;
}

export function validateRefreshInterval(seconds: number | null | undefined): number | null | undefined {
  if (seconds === undefined || seconds === null) return seconds;
  if (
    !Number.isInteger(seconds) ||
    seconds < MIN_REFRESH_INTERVAL_SECONDS ||
    seconds > MAX_REFRESH_INTERVAL_SECONDS
  ) {
    throw new ServiceError(
      'invalid_input',
      `refresh_interval_seconds must be an integer between ` +
        `${MIN_REFRESH_INTERVAL_SECONDS} and ${MAX_REFRESH_INTERVAL_SECONDS}`,
    );
  }
  return seconds;
}

/** Update a source's scheduled refresh interval inside an existing write transaction. */
export async function applyRefreshSchedule(
  db: PoolClient,
  sourceId: string,
  intervalSeconds: number | null | undefined,
) {
  if (intervalSeconds === undefined) return;
  validateRefreshInterval(intervalSeconds);
  if (intervalSeconds === null) {
    await db.query(
      `UPDATE source
       SET refresh_interval_seconds=NULL, next_refresh_at=NULL,
           consecutive_refresh_failures=0, last_refresh_error=NULL, updated_at=now()
       WHERE id=$1`,
      [sourceId],
    );
    return;
  }
  await db.query(
    `UPDATE source
     SET refresh_interval_seconds=$2,
         next_refresh_at=now() + make_interval(secs => $3),
         updated_at=now()
     WHERE id=$1`,
    [sourceId, intervalSeconds, intervalSeconds],
  );
}

/** Record a successful URL fetch/not-modified check and advance next_refresh_at if scheduled. */
export async function recordRefreshSuccess(
  db: PoolClient,
  sourceId: string,
  meta: { etag?: string | null; lastModified?: string | null },
) {
  const etag = meta.etag === undefined ? undefined : clampHttpValidator(meta.etag);
  const lastModified =
    meta.lastModified === undefined ? undefined : clampHttpValidator(meta.lastModified);
  await db.query(
    `UPDATE source
     SET http_etag = CASE WHEN $2::boolean THEN $3 ELSE http_etag END,
         http_last_modified = CASE WHEN $4::boolean THEN $5 ELSE http_last_modified END,
         last_refresh_at = now(),
         last_refresh_error = NULL,
         consecutive_refresh_failures = 0,
         next_refresh_at = CASE
           WHEN refresh_interval_seconds IS NOT NULL
           THEN now() + make_interval(secs => refresh_interval_seconds)
           ELSE NULL
         END
     WHERE id=$1`,
    [
      sourceId,
      etag !== undefined,
      etag ?? null,
      lastModified !== undefined,
      lastModified ?? null,
    ],
  );
}

/** Record a permanent URL fetch/refresh failure and back off to the next scheduled interval. */
export async function recordRefreshFailure(
  db: PoolClient,
  sourceId: string,
  errorCode: string,
) {
  await db.query(
    `UPDATE source
     SET last_refresh_at = now(),
         last_refresh_error = $2,
         consecutive_refresh_failures = consecutive_refresh_failures + 1,
         next_refresh_at = CASE
           WHEN refresh_interval_seconds IS NOT NULL
           THEN now() + make_interval(secs => refresh_interval_seconds)
           ELSE NULL
         END
     WHERE id=$1 AND kind='url'`,
    [sourceId, errorCode.slice(0, 64)],
  );
}

let schedulerPrincipalId: Promise<string> | undefined;
/** Disabled system principal that owns scheduled refresh job rows (migration 015). */
export async function schedulerPrincipal(): Promise<string> {
  schedulerPrincipalId ??= (async () => {
    const r = await pool.query('SELECT id, disabled_at FROM principal WHERE name=$1', [
      URL_SCHEDULER_PRINCIPAL,
    ]);
    if (!r.rows[0]) throw new Error('url scheduler principal missing: run migrations');
    if (!r.rows[0].disabled_at) throw new Error('url scheduler principal must be disabled');
    return r.rows[0].id as string;
  })().catch((err) => {
    schedulerPrincipalId = undefined;
    throw err;
  });
  return schedulerPrincipalId;
}

/** Test seam: clear cached scheduler principal id. */
export const resetSchedulerPrincipal = () => {
  schedulerPrincipalId = undefined;
};

/**
 * Enqueue refresh jobs for non-deleted scheduled URL sources whose next_refresh_at has arrived
 * and that have no queued or running job. Returns the count queued.
 */
export async function scheduleDueUrlRefreshes(limit = 50): Promise<number> {
  const due = (
    await pool.query<{ id: string }>(
      `SELECT s.id
       FROM source s
       WHERE s.deleted_at IS NULL
         AND s.kind = 'url'
         AND s.refresh_interval_seconds IS NOT NULL
         AND s.next_refresh_at <= now()
         AND NOT EXISTS (
           SELECT 1 FROM job j
           WHERE j.source_id = s.id AND j.status IN ('queued', 'running')
         )
       ORDER BY s.next_refresh_at ASC
       LIMIT $1`,
      [limit],
    )
  ).rows;
  if (!due.length) return 0;
  const principalId = await schedulerPrincipal();
  let queued = 0;
  for (const row of due) {
    const didQueue = await transaction(async (db) => {
      const s = (
        await db.query(
          `SELECT id, origin, kind, deleted_at, refresh_interval_seconds, next_refresh_at
           FROM source WHERE id=$1 FOR UPDATE`,
          [row.id],
        )
      ).rows[0];
      if (
        !s ||
        s.deleted_at ||
        s.kind !== 'url' ||
        !s.refresh_interval_seconds ||
        !s.next_refresh_at ||
        new Date(s.next_refresh_at).getTime() > Date.now()
      ) {
        return false;
      }
      const inFlight = (
        await db.query(
          `SELECT 1 FROM job WHERE source_id=$1 AND status IN ('queued','running') LIMIT 1`,
          [s.id],
        )
      ).rowCount;
      if (inFlight) return false;
      const stored = await reserveUrlVersion(db, s.id);
      const jobId = id('job');
      await db.query(
        `INSERT INTO job(id,source_id,kind,status,principal_id,payload,version)
         VALUES($1,$2,'refresh','queued',$3,$4,$5)`,
        [jobId, s.id, principalId, JSON.stringify({ url: s.origin, scheduled: true }), stored.version],
      );
      await db.query(
        `UPDATE source
         SET next_refresh_at = now() + make_interval(secs => refresh_interval_seconds)
         WHERE id=$1`,
        [s.id],
      );
      await enqueueIngest(db, [{ id: jobId, source_id: s.id }]);
      return true;
    });
    if (didQueue) queued++;
  }
  if (queued > 0) log.info({ queued }, 'url_refreshes_scheduled');
  return queued;
}

/**
 * Bounded per-collection freshness counts for Prometheus gauges.
 * A scheduled URL counts as stale when its last successful fetch (or creation if never fetched)
 * is older than 2x its configured refresh interval (minimum 2 hours).
 */
export async function urlRefreshHealthCounts(): Promise<UrlRefreshHealthRow[]> {
  const rows = (
    await pool.query<UrlRefreshHealthRow>(
      `SELECT c.name AS collection,
              count(*)::int AS scheduled,
              count(*) FILTER (
                WHERE COALESCE(v.fetched_at, s.created_at)
                  < now() - make_interval(secs => GREATEST(s.refresh_interval_seconds * 2, 7200))
              )::int AS stale,
              count(*) FILTER (
                WHERE s.consecutive_refresh_failures >= $1
              )::int AS failing
       FROM source s
       JOIN collection c ON c.id = s.collection_id AND c.deleted_at IS NULL
       LEFT JOIN source_version v
         ON v.source_id = s.id AND v.version = s.current_version AND v.status = 'ready'
       WHERE s.deleted_at IS NULL
         AND s.kind = 'url'
         AND s.refresh_interval_seconds IS NOT NULL
       GROUP BY c.name
       ORDER BY c.name`,
      [FAILING_REFRESH_THRESHOLD],
    )
  ).rows;
  return rows;
}

/** Resolve URL and optional HTTP validators for a refresh job. */
export async function loadRefreshTarget(
  sourceId: string,
): Promise<{ url: string; validators?: FetchValidators }> {
  const current = (
    await pool.query(
      `SELECT s.origin, s.kind, s.deleted_at, s.current_version, s.http_etag,
              s.http_last_modified, v.status AS version_status, v.embedding_model,
              v.embedding_version, v.chunker_version
       FROM source s
       LEFT JOIN source_version v
         ON v.source_id = s.id AND v.version = s.current_version
       WHERE s.id = $1`,
      [sourceId],
    )
  ).rows[0];
  if (current.deleted_at) throw new ServiceError('not_found', 'Source deleted');
  if (current.kind !== 'url')
    throw new ServiceError(
      'invalid_input',
      'Source is no longer a URL; re-ingest with the same external_key',
    );
  const versionCurrent =
    current.current_version > 0 &&
    current.version_status === 'ready' &&
    current.embedding_model === modelName() &&
    current.embedding_version === EMBEDDING_VERSION &&
    current.chunker_version === CHUNKER_VERSION;
  const validators =
    versionCurrent && (current.http_etag || current.http_last_modified)
      ? { etag: current.http_etag, lastModified: current.http_last_modified }
      : undefined;
  return { url: current.origin, validators };
}

/** Settle a 304 Not Modified refresh without re-embedding or invalidating current citations. */
export async function settleNotModified(
  db: PoolClient,
  jobId: string,
  sourceId: string,
  currentVersion: number,
  reservedVersion: number,
  meta: { etag?: string | null; lastModified?: string | null },
) {
  await recordRefreshSuccess(db, sourceId, meta);
  await db.query(
    'UPDATE source_version SET fetched_at=now() WHERE source_id=$1 AND version=$2',
    [sourceId, currentVersion],
  );
  await db.query('DELETE FROM source_version WHERE source_id=$1 AND version=$2', [
    sourceId,
    reservedVersion,
  ]);
  await db.query(
    `UPDATE job
     SET version=$2, deduplicated=true, status='succeeded',
         finished_at=now(), lease_until=NULL, payload=NULL, retryable=false
     WHERE id=$1`,
    [jobId, currentVersion],
  );
}

/** Work the 5-minute `url-refresh` pg-boss schedule on the always-on web pod. */
export async function startUrlRefreshScheduler(role: BossRole = 'web') {
  const boss = await jobBoss(role);
  await boss.work(QUEUE.urlRefresh, async () => {
    try {
      await scheduleDueUrlRefreshes();
    } catch (error) {
      logInternal(error, 'url_refresh_schedule');
      throw error;
    }
  });
}
