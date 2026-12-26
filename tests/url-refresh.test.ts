import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { requireTestDatabase } from './database';

// Must run before importing any server module (config caches DATABASE_URL on load).
const database = requireTestDatabase();
const { docsMarkdown } = await import('../src/lib/server/docs');
const { observeUrlRefresh, registerUrlRefreshMetrics, registry } = await import(
  '../src/lib/server/metrics'
);
const urlMod = await import('../src/lib/server/url');
const { fetchPageConditional } = await import('../src/lib/server/page-fetch');
const {
  MAX_REFRESH_INTERVAL_SECONDS,
  MIN_REFRESH_INTERVAL_SECONDS,
  URL_SCHEDULER_PRINCIPAL,
  clampHttpValidator,
  validateRefreshInterval,
} = await import('../src/lib/server/url-refresh');

describe('url-refresh helpers and metrics (watchdog#40)', () => {
  afterEach(() => {
    registerUrlRefreshMetrics(undefined);
    registry.resetMetrics();
    vi.restoreAllMocks();
  });

  it('validates refresh intervals and clamps HTTP validators', () => {
    expect(validateRefreshInterval(undefined)).toBeUndefined();
    expect(validateRefreshInterval(null)).toBeNull();
    expect(validateRefreshInterval(MIN_REFRESH_INTERVAL_SECONDS)).toBe(3600);
    expect(validateRefreshInterval(MAX_REFRESH_INTERVAL_SECONDS)).toBe(30 * 86_400);
    expect(() => validateRefreshInterval(60)).toThrow(/refresh_interval_seconds/);
    expect(() => validateRefreshInterval(MAX_REFRESH_INTERVAL_SECONDS + 1)).toThrow(
      /refresh_interval_seconds/,
    );
    expect(() => validateRefreshInterval(3600.5)).toThrow(/refresh_interval_seconds/);
    expect(clampHttpValidator('  "abc"  ')).toBe('"abc"');
    expect(clampHttpValidator('   ')).toBeNull();
    expect(clampHttpValidator('x'.repeat(600))?.length).toBe(512);
  });

  it('renders generated agent docs including records and refresh tools', () => {
    const md = docsMarkdown();
    for (const tool of ['get_record', 'list_records', 'upsert_record', 'supersede_record']) {
      expect(md).toContain(`### ${tool}`);
    }
    expect(md).toContain('refresh_interval_seconds');
  });

  it('exposes url refresh counters and bounded per-collection health gauges', async () => {
    observeUrlRefresh('not_modified');
    observeUrlRefresh('failed');
    registerUrlRefreshMetrics(async () => [
      { collection: 'product-docs', scheduled: 4, stale: 1, failing: 2 },
    ]);
    const text = await registry.metrics();
    expect(text).toContain('retriever_url_refreshes_total{outcome="not_modified"} 1');
    expect(text).toContain('retriever_url_refreshes_total{outcome="failed"} 1');
    expect(text).toContain('retriever_scheduled_url_sources{collection="product-docs"} 4');
    expect(text).toContain('retriever_stale_url_sources{collection="product-docs"} 1');
    expect(text).toContain('retriever_failing_url_sources{collection="product-docs"} 2');
  });

  it('short-circuits 304 Not Modified without invoking Firecrawl or llm-firewall', async () => {
    const fetchSpy = vi.spyOn(urlMod, 'fetchUrl').mockResolvedValue({
      bytes: Buffer.alloc(0),
      mediaType: '',
      url: 'https://example.org/spec',
      etag: '"v2"',
      lastModified: 'Thu, 24 Dec 2026 09:00:00 GMT',
      notModified: true,
    });
    const res = await fetchPageConditional('https://example.org/spec', { etag: '"v1"' });
    expect(fetchSpy).toHaveBeenCalledWith('https://example.org/spec', { etag: '"v1"' });
    expect(res).toEqual({
      status: 'not_modified',
      etag: '"v2"',
      lastModified: 'Thu, 24 Dec 2026 09:00:00 GMT',
    });
  });
});

const dbSuite = database ? describe.sequential : describe.skip;

dbSuite('scheduled URL refresh integration (watchdog#40)', () => {
  beforeAll(async () => {
    const { migrate } = await import('../src/lib/server/migrations');
    const { installJobs } = await import('../src/lib/server/jobs');
    await migrate();
    await installJobs();
  });

  it('schedules due URL sources, skips already-queued ones, and reports health counts', async () => {
    const { pool } = await import('../src/lib/server/db');
    const { authenticate, hashToken, newToken } = await import('../src/lib/server/auth');
    const { invoke } = await import('../src/lib/server/tools');
    const {
      resetSchedulerPrincipal,
      scheduleDueUrlRefreshes,
      urlRefreshHealthCounts,
    } = await import('../src/lib/server/url-refresh');
    const urlModule = await import('../src/lib/server/url');
    vi.spyOn(urlModule, 'resolvePublic').mockResolvedValue({ address: '93.184.216.34', family: 4 });
    resetSchedulerPrincipal();

    await pool.query('TRUNCATE collection, source, job CASCADE');
    await pool.query('DELETE FROM principal WHERE name <> $1', [URL_SCHEDULER_PRINCIPAL]);
    // Ensure disabled scheduler principal exists even if earlier suite truncated principal.
    await pool.query(
      `INSERT INTO principal(name, token_sha256, disabled_at)
       VALUES ($1, encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex'), now())
       ON CONFLICT (name) DO NOTHING`,
      [URL_SCHEDULER_PRINCIPAL],
    );
    const colId = (
      await pool.query("INSERT INTO collection(name) VALUES('ext-docs') RETURNING id")
    ).rows[0].id;
    const token = newToken();
    const pid = (
      await pool.query('INSERT INTO principal(name,token_sha256) VALUES($1,$2) RETURNING id', [
        'url-writer',
        hashToken(token),
      ])
    ).rows[0].id;
    await pool.query('INSERT INTO "grant"(principal_id,collection_id,role) VALUES($1,$2,$3)', [
      pid,
      colId,
      'write',
    ]);
    const writer = (await authenticate(token))!;

    const res = await invoke(
      'ingest_url',
      writer,
      {
        collection: 'ext-docs',
        url: 'https://example.org/handbook',
        refresh_interval_seconds: 3600,
      },
      false,
    );
    expect(res.isError).toBeUndefined();
    const { source_id } = res.structuredContent as { source_id: string };
    // Mark initial job done and make the source overdue + failing so scheduler & gauges see it.
    await pool.query("UPDATE job SET status='succeeded', finished_at=now() WHERE source_id=$1", [
      source_id,
    ]);
    await pool.query(
      `UPDATE source
       SET next_refresh_at = now() - interval '10 minutes',
           created_at = now() - interval '5 hours',
           consecutive_refresh_failures = 3,
           last_refresh_error = 'fetch_failed'
       WHERE id=$1`,
      [source_id],
    );

    const health = await urlRefreshHealthCounts();
    expect(health).toEqual([{ collection: 'ext-docs', scheduled: 1, stale: 1, failing: 1 }]);

    const src = await invoke('get_source', writer, { source_id }, false);
    expect(src.isError).toBeUndefined();
    expect(src.structuredContent).toMatchObject({
      refresh: {
        interval_seconds: 3600,
        consecutive_failures: 3,
        last_error: 'fetch_failed',
      },
    });

    expect(await scheduleDueUrlRefreshes()).toBe(1);
    // Second run skips because a refresh job is already queued.
    expect(await scheduleDueUrlRefreshes()).toBe(0);

    // Clearing the schedule removes it from health counts.
    const cleared = await invoke(
      'refresh_source',
      writer,
      { source_id, refresh_interval_seconds: null },
      false,
    );
    expect(cleared.isError).toBeUndefined();
    expect(await urlRefreshHealthCounts()).toEqual([]);
  });
});
