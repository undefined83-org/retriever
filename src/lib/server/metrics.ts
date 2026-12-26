// Prometheus metrics (retriever#32): request counts, weak searches and latency for every tool call
// and site search. They are served on their own port (METRICS_PORT), never on the public one: the
// labels name the agents that call Retriever.
import { createServer, type Server } from 'node:http';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';
import { logInternal } from './errors';
import { log } from './log';
import type { UsageEvent } from './usage';
import type { UrlRefreshHealthRow } from './url-refresh';

export const registry = new Registry();
const requests = new Counter({
  name: 'retriever_requests_total',
  help: 'Tool calls and site searches. status is ok or the error code.',
  labelNames: ['principal', 'surface', 'tool', 'collection', 'status'] as const,
  registers: [registry],
});
const noMatch = new Counter({
  name: 'retriever_search_no_match_total',
  help: 'Successful searches that returned nothing.',
  labelNames: ['principal', 'surface', 'collection'] as const,
  registers: [registry],
});
const lowConfidence = new Counter({
  name: 'retriever_search_low_confidence_total',
  help: 'Successful searches whose every hit was marked low-confidence.',
  labelNames: ['principal', 'surface', 'collection'] as const,
  registers: [registry],
});
const duration = new Histogram({
  name: 'retriever_request_duration_seconds',
  help: 'Time to answer a tool call or site search.',
  labelNames: ['surface', 'tool'] as const,
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [registry],
});
const urlRefreshes = new Counter({
  name: 'retriever_url_refreshes_total',
  help: 'Completed URL refresh jobs by outcome (updated, unchanged, not_modified, failed).',
  labelNames: ['outcome'] as const,
  registers: [registry],
});

export type UrlRefreshOutcome = 'updated' | 'unchanged' | 'not_modified' | 'failed';
export function observeUrlRefresh(outcome: UrlRefreshOutcome) {
  urlRefreshes.inc({ outcome });
}

type UrlHealthReader = () => Promise<UrlRefreshHealthRow[]>;
let urlHealthReader: UrlHealthReader | undefined;
let urlHealthInflight: Promise<UrlRefreshHealthRow[]> | undefined;

function readUrlHealth(): Promise<UrlRefreshHealthRow[]> {
  if (!urlHealthReader) return Promise.resolve([]);
  urlHealthInflight ??= urlHealthReader()
    .catch((error) => {
      logInternal(error, 'url_refresh_metrics');
      return [] as UrlRefreshHealthRow[];
    })
    .finally(() => {
      urlHealthInflight = undefined;
    });
  return urlHealthInflight;
}

new Gauge({
  name: 'retriever_scheduled_url_sources',
  help: 'Non-deleted URL sources with an active refresh schedule, by collection.',
  labelNames: ['collection'] as const,
  registers: [registry],
  async collect() {
    this.reset();
    for (const r of await readUrlHealth()) this.set({ collection: r.collection }, r.scheduled);
  },
});
new Gauge({
  name: 'retriever_stale_url_sources',
  help: 'Scheduled URL sources overdue past 2x their refresh interval, by collection.',
  labelNames: ['collection'] as const,
  registers: [registry],
  async collect() {
    this.reset();
    for (const r of await readUrlHealth()) this.set({ collection: r.collection }, r.stale);
  },
});
new Gauge({
  name: 'retriever_failing_url_sources',
  help: 'Scheduled URL sources with 3 or more consecutive refresh failures, by collection.',
  labelNames: ['collection'] as const,
  registers: [registry],
  async collect() {
    this.reset();
    for (const r of await readUrlHealth()) this.set({ collection: r.collection }, r.failing);
  },
});

/** Bind the Postgres reader for scheduled URL freshness gauges (called by web server boot/tests). */
export function registerUrlRefreshMetrics(reader: UrlHealthReader | undefined) {
  urlHealthReader = reader;
  urlHealthInflight = undefined;
}

/**
 * One label value per call: the collection when there is exactly one, `multiple` for several.
 * A failed call may name anything, so its collection is `none`; label values stay a closed set.
 */
export function collectionLabel(e: Pick<UsageEvent, 'ok' | 'collections'>) {
  if (!e.ok || !e.collections?.length) return 'none';
  return e.collections.length === 1 ? e.collections[0]! : 'multiple';
}

/** Count one call. Kept apart from the usage_event write, so a dropped row is still counted. */
export function observe(e: UsageEvent) {
  const collection = collectionLabel(e);
  const who = { principal: e.principal, surface: e.surface, collection };
  requests.inc({ ...who, tool: e.tool, status: e.ok ? 'ok' : (e.error_code ?? 'internal') });
  duration.observe({ surface: e.surface, tool: e.tool }, Math.max(0, e.latency_ms) / 1000);
  if (e.ok && e.tool === 'search') {
    if (e.no_match) noMatch.inc(who);
    if (e.low_confidence) lowConfidence.inc(who);
  }
}

let server: Server | undefined;
let defaultMetricsRegistered = false;
/** Serve GET /metrics on `port`. A failure here is logged and never stops the service. */
export function startMetrics(port: number) {
  if (server) return server;
  if (!defaultMetricsRegistered) {
    collectDefaultMetrics({ register: registry });
    defaultMetricsRegistered = true;
  }
  server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) => res.writeHead(200, { 'Content-Type': registry.contentType }).end(body),
      (error) => {
        logInternal(error, 'metrics');
        res.writeHead(500).end();
      },
    );
  });
  // Strictly above scraper/proxy idle keep-alive timeouts (skill graceful-shutdown).
  server.keepAliveTimeout = 120_000;
  server.requestTimeout = 30_000;
  server.on('error', (error) => logInternal(error, 'metrics_server'));
  server.listen(port, () => log.info({ port }, 'metrics_listening'));
  return server;
}
export async function stopMetrics() {
  const closing = server;
  server = undefined;
  if (!closing) return;
  closing.closeAllConnections();
  await new Promise<void>((done) => closing.close(() => done()));
}
