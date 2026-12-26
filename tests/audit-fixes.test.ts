import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireTestDatabase } from './database';
import type { Principal } from '../src/lib/server/auth';
import * as urls from '../src/lib/server/url';
import { fetchPage, scanPieces } from '../src/lib/server/page-fetch';
import { startMetrics, stopMetrics } from '../src/lib/server/metrics';

// requireTestDatabase() sets process.env.DATABASE_URL from TEST_DATABASE_URL, so any
// module that transitively imports db.ts must be loaded after it (ESM static imports hoist).
const database = requireTestDatabase();
const { pool } = await import('../src/lib/server/db');
const { restCall } = await import('../src/lib/server/rest');
const { search } = await import('../src/lib/server/search');
const { resetV4Ready, v4Ready } = await import('../src/lib/server/v4-backfill');
const { authenticate, hashToken, newToken } = await import('../src/lib/server/auth');
const { migrate } = await import('../src/lib/server/migrations');
const { installJobs } = await import('../src/lib/server/jobs');
const { putRecord, supersedeRecord } = await import('../src/lib/server/records');

describe('audit fixes: page-fetch fail-closed SSRF & options', () => {
  let reply: () => { status: number; json: unknown } = () => ({ status: 200, json: {} });
  let firecrawlUrl = '';
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const r = reply();
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.json));
    });
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    firecrawlUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('fails closed when Firecrawl omits both metadata.url and metadata.sourceURL', async () => {
    vi.stubEnv('FIRECRAWL_URL', firecrawlUrl);
    vi.spyOn(urls, 'fetchUrl').mockResolvedValue({
      bytes: Buffer.from('<html><body><div id="root"></div><script src="/app.js"></script></body></html>'),
      mediaType: 'text/html',
      url: 'https://8.8.8.8/app',
    });
    reply = () => ({
      status: 200,
      json: {
        success: true,
        data: {
          markdown: '# Rendered\n\nContent without metadata URL.',
          html: '<h1>Rendered</h1><p>Content without metadata URL.</p>',
          metadata: { statusCode: 200 },
        },
      },
    });
    await expect(
      fetchPage('https://8.8.8.8/app', { renderAttemptMs: 500, renderDeadlineMs: 2_000, minRetryMs: 10 }),
    ).rejects.toMatchObject({ code: 'blocked_url', retryable: false });
  });

  it('honours options.shellChars when deciding whether static HTML is a script shell', async () => {
    vi.stubEnv('FIRECRAWL_URL', firecrawlUrl);
    const shortStatic =
      '<!doctype html><html><head><title>Short</title></head><body><article><h1>Short</h1>' +
      '<p>Forty characters of static body text here.</p></article><script src="/a.js"></script></body></html>';
    vi.spyOn(urls, 'fetchUrl').mockResolvedValue({
      bytes: Buffer.from(shortStatic),
      mediaType: 'text/html',
      url: 'https://8.8.8.8/short',
    });
    const parsed = await fetchPage('https://8.8.8.8/short', { shellChars: 10 });
    expect(parsed.parser).toBe('readability');
  });

  it('scanPieces terminates on surrogate pairs even when max is 1', () => {
    const pieces = scanPieces('😀a', 1, false);
    expect(pieces.join('')).toBe('😀a');
  });
});

describe('audit fixes: metrics server lifecycle and timeouts', () => {
  afterEach(async () => {
    await stopMetrics();
  });

  it('restarts cleanly without duplicate default-metric registration and sets keepAliveTimeout > 60s', async () => {
    const first = startMetrics(0);
    if (!first.listening) await once(first, 'listening');
    expect(first.keepAliveTimeout).toBeGreaterThan(60_000);
    await stopMetrics();

    const second = startMetrics(0);
    if (!second.listening) await once(second, 'listening');
    expect(second.keepAliveTimeout).toBe(120_000);
    const res = await fetch(`http://127.0.0.1:${(second.address() as AddressInfo).port}/metrics`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('nodejs_heap_size_used_bytes');
  });
});

describe('audit fixes: v4Ready single-flight coalescing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetV4Ready();
  });

  it('coalesces concurrent misses into a single database query', async () => {
    resetV4Ready();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const spy = vi.spyOn(pool, 'query').mockImplementation((async () => {
      await gate;
      return { rows: [{ missing: 0, total: 10 }] };
    }) as unknown as typeof pool.query);

    const calls = Array.from({ length: 15 }, () => v4Ready());
    release();
    const results = await Promise.all(calls);
    expect(results).toEqual(Array(15).fill(true));
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('audit fixes: REST 401 header and empty normalized search project', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('includes WWW-Authenticate: Bearer on 401 responses from restCall', async () => {
    const req = new Request('http://localhost/api/collections/org/records/k');
    const res = await restCall(req, false, async () => new Response('ok'));
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('rejects a search project filter that normalizes to empty instead of dropping it', async () => {
    vi.spyOn(pool, 'query').mockResolvedValue({ rows: [] } as never);
    const principal: Principal = { id: 'p1', name: 'tester', token: 'rtv_x' };
    await expect(search(principal, { query: 'hello', project: '///' })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(
      search(principal, { query: 'hello', project: 'https://gitlab.example/' }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

(database ? describe.sequential : describe.skip)('audit fixes: record mutual-supersession guards (DB)', () => {
  const COLLECTION = 'audit-records-test';
  let writer: Principal;
  const baseBody = {
    title: 'Standing ruling',
    text: '# Standing ruling\n\nPolicy text for audit verification.',
    format: 'markdown' as const,
    scope: 'org',
    effective_date: '2026-12-20',
    source_url: 'https://gitlab.example/org/repo/-/issues/1',
  };

  beforeAll(async () => {
    process.env.EMBEDDER = 'hash';
    await migrate();
    await installJobs();
    await pool.query('TRUNCATE principal,collection,source,job CASCADE');
    const colId = (
      await pool.query('INSERT INTO collection(name) VALUES($1) RETURNING id', [COLLECTION])
    ).rows[0].id;
    const token = newToken();
    const pId = (
      await pool.query('INSERT INTO principal(name,token_sha256) VALUES($1,$2) RETURNING id', [
        'audit-records-writer',
        hashToken(token),
      ])
    ).rows[0].id;
    await pool.query(
      `INSERT INTO "grant"(principal_id,collection_id,role) VALUES($1,$2,'write')`,
      [pId, colId],
    );
    writer = (await authenticate(token))!;
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE source,job CASCADE');
  });

  afterAll(async () => {
    delete process.env.EMBEDDER;
  });

  it('rejects mutual supersession via putRecord when target is already superseded by this key', async () => {
    await putRecord(writer, COLLECTION, 'ruling-a', baseBody);
    await putRecord(writer, COLLECTION, 'ruling-b', {
      ...baseBody,
      status: 'superseded',
      superseded_by: 'ruling-a',
    });
    await expect(
      putRecord(writer, COLLECTION, 'ruling-a', {
        ...baseBody,
        status: 'superseded',
        superseded_by: 'ruling-b',
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('prevents concurrent opposite-direction supersedeRecord calls from creating a cycle', async () => {
    await putRecord(writer, COLLECTION, 'ruling-x', baseBody);
    await putRecord(writer, COLLECTION, 'ruling-y', baseBody);
    const settled = await Promise.allSettled([
      supersedeRecord(writer, COLLECTION, 'ruling-x', { superseded_by: 'ruling-y' }),
      supersedeRecord(writer, COLLECTION, 'ruling-y', { superseded_by: 'ruling-x' }),
    ]);
    const ok = settled.filter((r) => r.status === 'fulfilled');
    const failed = settled.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'invalid_input' });
  });
});
