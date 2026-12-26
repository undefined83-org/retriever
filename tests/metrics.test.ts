import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireTestDatabase } from './database';

const database = requireTestDatabase();
const { pool } = await import('../src/lib/server/db');
const { migrate } = await import('../src/lib/server/migrations');
const { collectionLabel, observe, registry, startMetrics, stopMetrics } =
  await import('../src/lib/server/metrics');
const {
  closeUsage,
  describe: row,
  flushUsage,
  recordUsage,
} = await import('../src/lib/server/usage');

const call = { principal: 'p', surface: 'mcp', tool: 'search', ok: true, latency_ms: 40 } as const;
const value = async (name: string, labels: Record<string, string>) =>
  (await registry.getSingleMetric(name)!.get()).values.find((v) =>
    Object.entries(labels).every(([k, x]) => (v.labels as Record<string, unknown>)[k] === x),
  )?.value;

beforeEach(() => registry.resetMetrics());
afterAll(async () => {
  await closeUsage();
  await pool.end();
});

describe('metrics (retriever#32)', () => {
  it('labels one collection by name and never uses text from a failed call', () => {
    expect(collectionLabel({ ok: true, collections: ['docs'] })).toBe('docs');
    expect(collectionLabel({ ok: true, collections: ['docs', 'runbooks'] })).toBe('multiple');
    expect(collectionLabel({ ok: true, collections: [] })).toBe('none');
    expect(collectionLabel({ ok: true, collections: null })).toBe('none');
    expect(collectionLabel({ ok: false, collections: ['made up by the caller'] })).toBe('none');
  });
  it('counts calls by status, weak searches and latency', async () => {
    observe({ ...call, collections: ['docs'], no_match: true });
    observe({ ...call, collections: ['docs'], low_confidence: true });
    observe({ ...call, ok: false, error_code: 'forbidden', collections: ['x'] });
    const requests = 'retriever_requests_total';
    expect(await value(requests, { tool: 'search', collection: 'docs', status: 'ok' })).toBe(2);
    expect(await value(requests, { collection: 'none', status: 'forbidden' })).toBe(1);
    expect(await value('retriever_search_no_match_total', { collection: 'docs' })).toBe(1);
    expect(await value('retriever_search_low_confidence_total', { collection: 'docs' })).toBe(1);
    const text = await registry.metrics();
    // 40 ms falls in the 0.05 s bucket, so the milliseconds were converted to seconds.
    expect(text).toMatch(/duration_seconds_bucket\{[^}]*le="0.025"[^}]*\} 0\n/);
    expect(text).toMatch(/duration_seconds_bucket\{[^}]*le="0.05"[^}]*\} 3\n/);
  });
  it('serves only GET /metrics on its own port', async () => {
    const server = startMetrics(0);
    try {
      if (!server.listening) await once(server, 'listening');
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      observe({ ...call, collections: ['docs'] });
      const ok = await fetch(`${base}/metrics`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-type')).toContain('text/plain');
      const body = await ok.text();
      expect(body).toContain('retriever_requests_total{');
      expect(body).toContain('nodejs_heap_size_used_bytes');
      expect((await fetch(`${base}/`)).status).toBe(404);
      expect((await fetch(`${base}/metrics`, { method: 'POST' })).status).toBe(404);
    } finally {
      await stopMetrics();
    }
  });
});

describe('search details on usage_event (migration 013)', () => {
  const result = { results: [], omitted_count: 4, index: { reranker: 'm' } };
  it('describes the project filter, the reranker and what was left out', () => {
    const input = { query: 'q', project: 'undefined83-org/paste' };
    expect(row('search', input, { ...result, unindexed_project: 'undefined83-org/paste' })).toMatchObject({
      project: 'undefined83-org/paste',
      rerank: true,
      omitted_count: 4,
      unindexed_project: true,
    });
    expect(row('search', input, { ...result, unindexed_project: null }).unindexed_project).toBe(
      false,
    );
    const plain = row('search', { query: 'q' }, { ...result, index: { reranker: null } });
    expect(plain).toMatchObject({ rerank: false, unindexed_project: null });
    expect(plain.project).toBeUndefined();
    // A failed search keeps the filter it asked for and has no result fields.
    expect(row('search', input, null)).toMatchObject({ project: 'undefined83-org/paste' });
    expect(row('search', input, null).rerank).toBeUndefined();
  });
  (database ? it : it.skip)('stores them', async () => {
    vi.stubEnv('EMBEDDER', 'hash');
    try {
      await migrate();
      const seen = () =>
        pool.query(
          `SELECT project,rerank,omitted_count,unindexed_project FROM usage_event WHERE principal='metrics-probe'`,
        );
      await pool.query(`DELETE FROM usage_event WHERE principal='metrics-probe'`);
      recordUsage({
        ...call,
        ...row('search', { query: 'q', project: 'a/b' }, { ...result, unindexed_project: null }),
        principal: 'metrics-probe',
      });
      await flushUsage();
      expect((await seen()).rows).toEqual([
        { project: 'a/b', rerank: true, omitted_count: 4, unindexed_project: false },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
