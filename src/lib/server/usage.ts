// Usage and quality data (retriever#10). Every tool call and site search leaves
// one usage_event row: who, which tool, how long, whether it failed, and for a
// search the query, its result count and scores and the top citations. Ingested
// content, URL credentials or queries, and caller-chosen keys are never stored here.
// Writes go through their own two-connection pool with short deadlines and a bounded
// backlog, so a slow or failing write is dropped and logged, never felt by the call.
import pg from 'pg';
import { guardPool, pool } from './db';
import { logInternal } from './errors';
import { config } from './config';
import { log } from './log';
import { observe } from './metrics';
import { QUEUE, jobBoss, type BossRole } from './jobs';

export type Surface = 'mcp' | 'site';
export type UsageEvent = {
  principal: string;
  surface: Surface;
  tool: string;
  ok: boolean;
  error_code?: string | null;
  latency_ms: number;
  collections?: string[] | null;
  query?: string | null;
  params?: Record<string, unknown>;
  result_count?: number | null;
  top_score?: number | null;
  top_semantic?: number | null;
  low_confidence?: boolean | null;
  no_match?: boolean | null;
  results?: unknown[] | null;
  project?: string | null;
  /** Whether a reranker ordered the results, not whether the caller asked for one. */
  rerank?: boolean | null;
  omitted_count?: number | null;
  unindexed_project?: boolean | null;
};

/**
 * Input fields kept as parameters: ids, names we issue and enum-like settings.
 * Content, files, titles, file names and external keys are caller text and are
 * left out; a URL keeps only its scheme, host and path.
 */
const PARAMS = [
  'top_k',
  'min_score',
  'context_chars',
  'citation_id',
  'source_id',
  'collection',
  'format',
  'media_type',
  'kind',
  'status',
  'limit',
] as const;
/** Scheme, host and path of an HTTP(S) URL: no credentials, query or fragment; other schemes are dropped. */
export function safeUrl(value: string) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}${u.pathname}`.slice(0, 500);
  } catch {
    return null;
  }
}
export const MAX_QUERY = 2000;
/** Citations kept per search: enough to judge the answer later, small per row. */
export const MAX_RESULTS = 20;

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => (x && typeof x === 'object' ? (x as Obj) : {});
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/** The row for one call: what was asked, and what came back. */
export function describe(
  tool: string,
  input: unknown,
  result: unknown,
): Omit<UsageEvent, 'principal' | 'surface' | 'ok' | 'latency_ms'> {
  const i = obj(input);
  const params: Obj = {};
  for (const k of PARAMS) if (i[k] !== undefined && typeof i[k] !== 'object') params[k] = i[k];
  if (typeof i.url === 'string') params.url = safeUrl(i.url);
  if (tool === 'search') params.mode = typeof i.mode === 'string' ? i.mode : 'hybrid';
  // Rerank is on by default; only a search that turned it off records it.
  if (tool === 'search' && i.rerank === false) params.rerank = false;
  if (typeof i.text === 'string') params.text_chars = i.text.length;
  if (typeof i.content_base64 === 'string')
    params.file_bytes = Math.floor((i.content_base64.length * 3) / 4);
  const r = obj(result);
  const collections = Array.isArray(r.searched_collections)
    ? (r.searched_collections as string[])
    : Array.isArray(i.collections)
      ? (i.collections as string[])
      : typeof i.collection === 'string'
        ? [i.collection]
        : typeof r.collection === 'string'
          ? [r.collection]
          : null;
  const out: ReturnType<typeof describe> = {
    tool,
    collections,
    query: typeof i.query === 'string' ? i.query.slice(0, MAX_QUERY) : null,
    params,
  };
  if (tool === 'search' && typeof i.project === 'string') out.project = i.project.slice(0, 200);
  if (Array.isArray(r.results) && tool === 'search') {
    const hits = r.results.map(obj);
    const semantic = hits.map((h) => num(obj(h.scores).semantic)).filter((x) => x !== null);
    Object.assign(out, {
      result_count: hits.length,
      top_score: num(hits[0]?.score),
      top_semantic: semantic.length ? Math.max(...semantic) : null,
      low_confidence: r.low_confidence === true,
      no_match: r.no_match === true,
      rerank: typeof obj(r.index).reranker === 'string',
      omitted_count: num(r.omitted_count),
      // Only a search filtered by project can answer this.
      unindexed_project: out.project ? typeof r.unindexed_project === 'string' : null,
      results: hits.slice(0, MAX_RESULTS).map((h) => ({
        citation_id: h.citation_id,
        source_id: h.source_id,
        page: obj(h.locator).page ?? null,
        score: num(h.score),
        semantic: num(obj(h.scores).semantic),
        keyword: num(obj(h.scores).keyword),
      })),
    });
  } else if (tool === 'fetch' && typeof r.citation_id === 'string') {
    out.result_count = 1;
  }
  return out;
}

const pending = new Set<Promise<void>>();
/** Writes allowed in flight; beyond this, events are dropped and counted. */
export const MAX_PENDING = 200;
let dropped = 0;
let lastDropLog = 0;
let usagePool: pg.Pool | undefined;
/** The writer pool (exported for tests). */
export function writer() {
  if (usagePool) return usagePool;
  usagePool = new pg.Pool({
    connectionString: config().DATABASE_URL,
    max: 2,
    // Waiting for one of the two connections never delays a caller (writes are fire-and-forget,
    // at most MAX_PENDING), so the wait may outlast a CPU-bound burst; 1 s dropped events in CI.
    connectionTimeoutMillis: 10_000,
    statement_timeout: 2000,
    query_timeout: 3000,
    idle_in_transaction_session_timeout: 5000,
  });
  return guardPool(usagePool, 'usage_pool');
}

/** Store one event without delaying the caller or using the request pool. */
export function recordUsage(e: UsageEvent) {
  observe(e);
  if (pending.size >= MAX_PENDING) {
    dropped++;
    if (Date.now() - lastDropLog > 60_000) {
      lastDropLog = Date.now();
      log.error({ dropped }, 'usage_dropped');
    }
    return;
  }
  const write = writer()
    .query(
      `INSERT INTO usage_event(principal,surface,tool,ok,error_code,latency_ms,collections,query,params,
 result_count,top_score,top_semantic,low_confidence,no_match,results,
 project,rerank,omitted_count,unindexed_project)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [
        e.principal,
        e.surface,
        e.tool,
        e.ok,
        e.error_code ?? null,
        Math.max(0, Math.round(e.latency_ms)),
        e.collections ?? null,
        e.query ?? null,
        JSON.stringify(e.params ?? {}),
        e.result_count ?? null,
        e.top_score ?? null,
        e.top_semantic ?? null,
        e.low_confidence ?? null,
        e.no_match ?? null,
        e.results ? JSON.stringify(e.results) : null,
        e.project ?? null,
        e.rerank ?? null,
        e.omitted_count ?? null,
        e.unindexed_project ?? null,
      ],
    )
    .then(
      () => {},
      (error) => logInternal(error, 'usage_event'),
    )
    .finally(() => pending.delete(write));
  pending.add(write);
}

/** Wait for writes in flight (tests and shutdown). */
export async function flushUsage() {
  while (pending.size) await Promise.all([...pending]);
}
/** Writes in flight and events dropped since start. */
export function usageStats() {
  return { pending: pending.size, dropped };
}
export async function closeUsage() {
  await flushUsage();
  await usagePool?.end();
  usagePool = undefined;
}

export function retentionDays() {
  return config().USAGE_RETENTION_DAYS;
}
const PRUNE_BATCH = 5000;
/** Delete events past retention in short batches; returns the number deleted. */
export async function pruneUsage(days = retentionDays(), maxBatches = 100, stop = () => false) {
  let total = 0;
  for (let i = 0; i < maxBatches && !stop(); i++) {
    const n =
      (
        await pool.query(
          `DELETE FROM usage_event WHERE id IN (
 SELECT id FROM usage_event WHERE at < now() - make_interval(days => $1) ORDER BY at LIMIT $2)`,
          [days, PRUNE_BATCH],
        )
      ).rowCount ?? 0;
    total += n;
    if (n < PRUNE_BATCH) break;
  }
  return total;
}
let pruneStopped = false;
/** The `usage-prune` handler: delete events past retention, stopping between batches on shutdown. */
export async function pruneJob() {
  return pruneUsage(retentionDays(), 100, () => pruneStopped);
}
/**
 * Work the hourly `usage-prune` schedule (jobs.ts). The API pod's PgBoss fires it, once across all
 * pods; a prune that fails is retried by pg-boss, then kept in `maintenance-dead`.
 */
export async function startUsagePruning(role: BossRole = 'web') {
  pruneStopped = false;
  const boss = await jobBoss(role);
  await boss.work(QUEUE.prune, async () => {
    try {
      await pruneJob();
    } catch (error) {
      logInternal(error, 'usage_prune');
      throw error;
    }
  });
}
/** Stop pruning after the current batch; stopJobBoss() then waits for the job to finish. */
export async function stopUsagePruning() {
  pruneStopped = true;
}

/** What the last `days` of usage show: calls per principal and tool, failures, latency and search quality. */
/**
 * Principals that only replay the golden set. Their searches are counted in the per-tool table
 * but left out of the weak-search list and the query export, which are about real agent use.
 */
export const EVAL_PRINCIPALS = ['golden-eval'];
export async function usageReport(days = 7) {
  const since = [days];
  const byTool = (
    await pool.query(
      `SELECT principal,surface,tool,count(*)::int AS calls,count(*) FILTER (WHERE NOT ok)::int AS errors,
 round(percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms))::int AS p50_ms,
 round(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms))::int AS p95_ms,
 count(*) FILTER (WHERE no_match)::int AS no_match,count(*) FILTER (WHERE low_confidence)::int AS low_confidence,
 round(avg(result_count)::numeric,1)::float AS avg_results,max(at) AS last_at
 FROM usage_event WHERE at > now() - make_interval(days => $1)
 GROUP BY principal,surface,tool ORDER BY calls DESC`,
      since,
    )
  ).rows;
  const errors = (
    await pool.query(
      `SELECT tool,error_code,count(*)::int AS n FROM usage_event
 WHERE NOT ok AND at > now() - make_interval(days => $1) GROUP BY tool,error_code ORDER BY n DESC LIMIT 20`,
      since,
    )
  ).rows;
  const weak = (
    await pool.query(
      `SELECT at,principal,query,result_count,round(top_semantic::numeric,3)::float AS top_semantic,no_match,low_confidence
 FROM usage_event WHERE tool='search' AND ok AND (no_match OR low_confidence)
 AND at > now() - make_interval(days => $1) AND principal <> ALL($2::text[]) ORDER BY at DESC LIMIT 20`,
      [days, EVAL_PRINCIPALS],
    )
  ).rows;
  return { days, byTool, errors, weak };
}
/**
 * Real agent and site searches, oldest first, with what each returned: the raw material for
 * golden questions (eval/golden/README.md). Golden-set replays are left out.
 */
export async function usageQueries(days = 7) {
  return (
    await pool.query(
      `SELECT at,principal,surface,collections,query,params,result_count,no_match,low_confidence,
 round(top_semantic::numeric,3)::float AS top_semantic,results
 FROM usage_event WHERE tool='search' AND ok AND query IS NOT NULL
 AND at > now() - make_interval(days => $1) AND principal <> ALL($2::text[]) ORDER BY at, id`,
      [days, EVAL_PRINCIPALS],
    )
  ).rows;
}
