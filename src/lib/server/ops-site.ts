// Operations read models (Search Quality & Sources/Jobs) for the Zitadel-backed site (watchdog#40).
import { pool, transaction } from './db';
import { enqueueIngest } from './jobs';
import { ensureReadableSiteCollections } from './knowledge-site';
import { id, reserveUrlVersion } from './lifecycle';
import { ago } from '#lib/site/tree';

export type WeakQueryRow = {
  query: string;
  collection: string;
  principal: string;
  kind: 'no_match' | 'low_confidence';
  topSemantic: string | null;
  unindexedProject: string | null;
  ago: string;
};

export type SearchQualityReport = {
  totalSearches: number;
  confidentPct: string;
  lowConfCount: number;
  noMatchCount: number;
  p95Ms: number;
  unindexedCount: number;
  weakQueries: WeakQueryRow[];
};

export type ScheduledUrlRow = {
  id: string;
  title: string;
  collection: string;
  origin: string;
  cadence: string;
  status: 'failing' | 'stale' | 'ok' | 'pending';
  lastRefreshAgo: string;
  consecutiveFailures: number;
  lastError: string | null;
};

export type RecentJobRow = {
  id: string;
  source: string;
  collection: string;
  kind: string;
  status: string;
  when: string;
  note: string | null;
};

export async function searchQualityReport(days = 7): Promise<SearchQualityReport> {
  const [agg, weak] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE low_confidence IS TRUE)::int AS low_conf,
              COUNT(*) FILTER (WHERE no_match IS TRUE)::int AS no_match,
              COUNT(*) FILTER (WHERE unindexed_project IS TRUE)::int AS unindexed,
              COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms), 0)::int AS p95
       FROM usage_event
       WHERE at >= now() - make_interval(days => $1)
         AND tool = 'search' AND principal <> 'golden-eval'`,
      [days],
    ),
    pool.query(
      `SELECT query, collections, principal, no_match, top_semantic, unindexed_project, project, at
       FROM usage_event
       WHERE at >= now() - make_interval(days => $1)
         AND tool = 'search' AND principal <> 'golden-eval'
         AND (no_match IS TRUE OR low_confidence IS TRUE)
       ORDER BY at DESC
       LIMIT 25`,
      [days],
    ),
  ]);
  const row = agg.rows[0];
  const total = Number(row?.total ?? 0);
  const lowConf = Number(row?.low_conf ?? 0);
  const noMatch = Number(row?.no_match ?? 0);
  const confident = Math.max(0, total - lowConf - noMatch);
  const confidentPct = total > 0 ? ((confident * 100) / total).toFixed(1) : '100.0';
  return {
    totalSearches: total,
    confidentPct,
    lowConfCount: lowConf,
    noMatchCount: noMatch,
    p95Ms: Number(row?.p95 ?? 0),
    unindexedCount: Number(row?.unindexed ?? 0),
    weakQueries: weak.rows.map((w) => ({
      query: (w.query as string | null) ?? '(empty)',
      collection:
        Array.isArray(w.collections) && w.collections.length
          ? (w.collections as string[]).join(', ')
          : 'all',
      principal: (w.principal as string) ?? 'unknown',
      kind: w.no_match ? 'no_match' : 'low_confidence',
      topSemantic: typeof w.top_semantic === 'number' ? w.top_semantic.toFixed(2) : null,
      unindexedProject: w.unindexed_project ? ((w.project as string | null) ?? 'yes') : null,
      ago: ago((w.at as Date).toISOString()),
    })),
  };
}

export function formatCadence(seconds: number): string {
  const days = Math.trunc(seconds / 86400);
  if (days >= 1 && seconds % 86400 === 0) return `every ${days} d`;
  const hours = Math.trunc(seconds / 3600);
  if (hours >= 1 && seconds % 3600 === 0) return `every ${hours} h`;
  return `every ${Math.max(1, Math.round(seconds / 60))} m`;
}

export async function sourcesAndJobsReport(): Promise<{
  scheduledUrls: ScheduledUrlRow[];
  recentJobs: RecentJobRow[];
}> {
  const { principal, names } = await ensureReadableSiteCollections();
  if (!names.length) return { scheduledUrls: [], recentJobs: [] };
  const [urlsRes, jobsRes] = await Promise.all([
    pool.query(
      `SELECT s.id, s.title, c.name AS collection, s.origin, s.refresh_interval_seconds,
              s.last_refresh_at, s.last_refresh_error, s.consecutive_refresh_failures,
              (s.last_refresh_at IS NOT NULL
                AND s.last_refresh_at < now() - make_interval(secs => s.refresh_interval_seconds * 2)) AS is_stale
       FROM source s
       JOIN collection c ON c.id=s.collection_id AND c.name=ANY($2::text[]) AND c.deleted_at IS NULL
       JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1
       WHERE s.deleted_at IS NULL AND s.kind='url' AND s.refresh_interval_seconds IS NOT NULL
       ORDER BY s.consecutive_refresh_failures DESC, s.next_refresh_at ASC NULLS LAST
       LIMIT 40`,
      [principal.id, names],
    ),
    pool.query(
      `SELECT j.id, s.title AS source_title, c.name AS collection, j.kind, j.status,
              j.error_code, j.created_at
       FROM job j
       JOIN source s ON s.id=j.source_id
       JOIN collection c ON c.id=s.collection_id AND c.name=ANY($2::text[]) AND c.deleted_at IS NULL
       JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1
       ORDER BY j.created_at DESC
       LIMIT 30`,
      [principal.id, names],
    ),
  ]);
  const scheduledUrls: ScheduledUrlRow[] = urlsRes.rows.map((u) => {
    const interval = Number(u.refresh_interval_seconds);
    const failures = Number(u.consecutive_refresh_failures ?? 0);
    const lastAt = u.last_refresh_at ? (u.last_refresh_at as Date) : null;
    const isStale = Boolean(u.is_stale);
    const lastError = (u.last_refresh_error as string | null) ?? null;
    const status: ScheduledUrlRow['status'] =
      failures > 0 || lastError ? 'failing' : isStale ? 'stale' : lastAt ? 'ok' : 'pending';
    return {
      id: u.id as string,
      title: u.title as string,
      collection: u.collection as string,
      origin: (u.origin as string) ?? '',
      cadence: formatCadence(interval),
      status,
      lastRefreshAgo: ago(lastAt ? lastAt.toISOString() : null),
      consecutiveFailures: failures,
      lastError,
    };
  });
  const recentJobs: RecentJobRow[] = jobsRes.rows.map((j) => ({
    id: j.id as string,
    source: (j.source_title as string) ?? 'source',
    collection: j.collection as string,
    kind: j.kind as string,
    status: j.status as string,
    when: ago((j.created_at as Date).toISOString()),
    note: (j.error_code as string | null) ?? null,
  }));
  return { scheduledUrls, recentJobs };
}

export async function triggerSiteUrlRefresh(sourceId: string): Promise<boolean> {
  const { principal, names } = await ensureReadableSiteCollections();
  const check = await pool.query<{ id: string; origin: string }>(
    `SELECT s.id, s.origin FROM source s
     JOIN collection c ON c.id=s.collection_id AND c.name=ANY($2::text[]) AND c.deleted_at IS NULL
     JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1
     WHERE s.id=$3 AND s.deleted_at IS NULL AND s.kind='url'`,
    [principal.id, names, sourceId],
  );
  const row = check.rows[0];
  if (!row) return false;
  await transaction(async (db) => {
    await db.query('SELECT id FROM source WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [sourceId]);
    const stored = await reserveUrlVersion(db, sourceId);
    const jobId = id('job');
    await db.query(
      `INSERT INTO job(id,source_id,kind,status,principal_id,payload,version)
       VALUES($1,$2,'refresh','queued',$3,$4,$5)`,
      [jobId, sourceId, principal.id, JSON.stringify({ url: row.origin }), stored.version],
    );
    await enqueueIngest(db, [{ id: jobId, source_id: sourceId }]);
  });
  return true;
}
