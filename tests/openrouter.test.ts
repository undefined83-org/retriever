import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { requireTestDatabase } from './database';
import type { Principal } from '../src/lib/server/auth';

// undefined83-org/retriever#35: Voyage 4 embeddings and rerank through OpenRouter, the budget tiers, the backfill
// and the search switch. A fake OpenRouter answers through msw; an unhandled request fails the test.
const database = requireTestDatabase();
const suite = database ? describe.sequential : describe.skip;
const or = await import('../src/lib/server/openrouter');
const { v4Sql } = await import('../src/lib/server/search-v4');
const { SEARCH_SQL } = await import('../src/lib/server/search');
const { pool } = await import('../src/lib/server/db');
const { migrate } = await import('../src/lib/server/migrations');
const { authenticate, hashToken, newToken } = await import('../src/lib/server/auth');
const { invoke } = await import('../src/lib/server/tools');
const { runOneJob } = await import('../src/lib/server/worker');
const { installJobs } = await import('../src/lib/server/jobs');
const { backfillV4, v4Ready, resetV4Ready } = await import('../src/lib/server/v4-backfill');

const KEY = 'sk-or-test-not-a-real-key';
type Body = {
  model?: string;
  input?: string[];
  input_type?: string;
  query?: string;
  documents?: string[];
};
type Call = { path: string; body: Body; auth: string | null };
let calls: Call[] = [];
let usage = 0;
let fail: ((path: string) => number | null) | null = null;

// Bag-of-words vector in 1024 dimensions, so texts sharing words are near each other.
function fakeVector(text: string) {
  const v = new Array(1024).fill(0);
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    v[createHash('sha256').update(w).digest().readUInt16BE() % 1024] += 1;
  if (v.every((x) => x === 0)) v[0] = 1;
  return v;
}
const words = (t: string) => new Set(t.toLowerCase().match(/[a-z0-9]+/g) ?? []);
const BASE = 'http://openrouter.test/api/v1';
// One handler stands in for OpenRouter and records each call; any other request is an error.
const server = setupServer(
  http.all(`${BASE}/*`, async ({ request }) => {
    const path = new URL(request.url).pathname.replace('/api/v1', '');
    const text = await request.text();
    const body: Body = text ? (JSON.parse(text) as Body) : {};
    calls.push({ path, body, auth: request.headers.get('authorization') });
    const status = fail?.(path) ?? null;
    if (status) return HttpResponse.json({}, { status });
    if (path === '/key') return HttpResponse.json({ data: { usage_monthly: usage } });
    if (path === '/embeddings')
      return HttpResponse.json({
        data: (body.input as string[])
          .map((t, index) => ({ index, embedding: fakeVector(t) }))
          .reverse(),
        usage: { cost: 0 },
      });
    if (path === '/rerank') {
      const q = words(body.query ?? '');
      return HttpResponse.json({
        results: (body.documents as string[]).map((d, index) => ({
          index,
          relevance_score: [...words(d)].filter((w) => q.has(w)).length / q.size,
        })),
      });
    }
    return HttpResponse.json({}, { status: 404 });
  }),
);

function useOpenRouter(on: boolean) {
  if (on) {
    process.env.OPENROUTER_API_KEY = KEY;
    process.env.OPENROUTER_URL = BASE;
    process.env.SEARCH_BACKEND = 'openrouter';
  } else {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_URL;
    delete process.env.SEARCH_BACKEND;
  }
  or.resetOpenRouterState();
}

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => {
  calls = [];
  usage = 0;
  fail = null;
  useOpenRouter(true);
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  useOpenRouter(false);
});

describe('OpenRouter client (retriever#35)', () => {
  it('embeds in input order with zero data retention, unit length and 1024 dimensions', async () => {
    const out = await or.embedV4(['alpha beta', 'gamma'], 'document', 'tier1');
    expect(out).toHaveLength(2);
    expect(out[0]).toHaveLength(1024);
    expect(Math.hypot(...out[0])).toBeCloseTo(1, 6);
    const norm = (v: number[]) => v.map((x) => x / Math.hypot(...v));
    expect(out[1]).toEqual(norm(fakeVector('gamma')));
    const [call] = calls;
    expect(call.auth).toBe(`Bearer ${KEY}`);
    expect(call.body).toMatchObject({
      model: 'mongodb/voyage-4-large',
      input_type: 'search_document',
      dimensions: 1024,
      provider: { data_collection: 'deny' },
    });
  });

  it('picks the tier by monthly spend and caches the spend', async () => {
    expect(await or.currentTier()).toBe('tier1');
    usage = 7.5;
    expect(await or.currentTier()).toBe('tier1'); // cached for 5 minutes
    or.resetOpenRouterState();
    expect(await or.currentTier()).toBe('tier2');
    usage = 10;
    or.resetOpenRouterState();
    expect(await or.currentTier()).toBe('fallback');
    expect(calls.filter((c) => c.path === '/key')).toHaveLength(3);
  });

  it('uses the cheap tier when the spend is unknown, and falls back without a key', async () => {
    fail = (p) => (p === '/key' ? 500 : null);
    expect(await or.currentTier()).toBe('tier2');
    useOpenRouter(false);
    expect(await or.currentTier()).toBe('fallback');
  });

  it('does not retry 402 and pauses OpenRouter after a failed model call', async () => {
    fail = (p) => (p === '/embeddings' ? 402 : null);
    await expect(or.embedV4(['x'], 'query', 'tier1')).rejects.toMatchObject({
      message: 'openrouter_http_402',
      transient: false,
    });
    expect(calls.filter((c) => c.path === '/embeddings')).toHaveLength(1);
    expect(await or.currentTier()).toBe('fallback');
  });

  it('retries a 503 once for a query', async () => {
    let n = 0;
    fail = (p) => (p === '/embeddings' && n++ === 0 ? 503 : null);
    await expect(or.embedV4(['x'], 'query', 'tier2')).resolves.toHaveLength(1);
    expect(calls.filter((c) => c.path === '/embeddings').map((c) => c.body.model)).toEqual([
      'mongodb/voyage-4-lite',
      'mongodb/voyage-4-lite',
    ]);
  });

  it('rejects a response of the wrong shape', async () => {
    server.use(
      http.post(`${BASE}/embeddings`, () =>
        HttpResponse.json({ data: [{ index: 0, embedding: [1, 2, 3] }] }),
      ),
    );
    await expect(or.embedV4(['x'], 'query', 'tier1')).rejects.toMatchObject({
      message: 'openrouter_embeddings_shape',
    });
  });

  it('reranks in document order with the tier model', async () => {
    expect(await or.rerankV4('red apple', ['green pear', 'red apple pie'], 'tier1')).toEqual([
      0, 1,
    ]);
    await or.rerankV4('q', ['d'], 'tier2');
    expect(calls.map((c) => c.body.model)).toEqual([
      'mongodb/rerank-2.5',
      'mongodb/rerank-2.5-lite',
    ]);
  });

  it('rewrites the search SQL to the Voyage 4 column and version', () => {
    const sql = v4Sql(SEARCH_SQL, '$4', '$7');
    expect(sql).not.toMatch(/ch\.embedding <=>|ORDER BY embedding <=>|v\.embedding_model=/);
    expect(sql).toContain('ch.embedding_v4_version=$7');
    expect(() => v4Sql('SELECT 1', '$4', '$7')).toThrow('pattern missing');
  });
});

type SearchOut = {
  results: Array<{ title: string; scores: { rerank: number } }>;
  index: { embedding_model: string } & Record<string, unknown>;
};

suite('Voyage 4 backfill and search (retriever#35)', () => {
  let writer: Principal;

  const tool = async (name: Parameters<typeof invoke>[0], input: Record<string, unknown>) => {
    const result = await invoke(name, writer, input, false);
    if (result.isError) throw new Error(JSON.stringify(result.structuredContent));
    return result.structuredContent as SearchOut;
  };
  async function drain() {
    for (let i = 0; i < 50; i++) {
      if (!(await pool.query(`SELECT 1 FROM job WHERE status IN ('queued','running')`)).rowCount)
        return;
      await runOneJob();
    }
    throw new Error('jobs did not finish');
  }
  const counts = async () =>
    (
      await pool.query(
        `SELECT count(*) FILTER (WHERE embedding_v4 IS NOT NULL)::int AS v4, count(*)::int AS n FROM chunk`,
      )
    ).rows[0];

  beforeAll(async () => {
    process.env.EMBEDDER = 'hash';
    await migrate();
    await installJobs();
    await pool.query('TRUNCATE principal,collection,source,job CASCADE');
    await pool.query(`INSERT INTO collection(name) VALUES('v4')`);
    const token = newToken();
    const id = (
      await pool.query('INSERT INTO principal(name,token_sha256) VALUES($1,$2) RETURNING id', [
        'v4-writer',
        hashToken(token),
      ])
    ).rows[0].id;
    await pool.query(
      `INSERT INTO "grant"(principal_id,collection_id,role) SELECT $1,id,'write' FROM collection WHERE name='v4'`,
      [id],
    );
    writer = (await authenticate(token))!;
  });
  afterAll(() => {
    delete process.env.EMBEDDER;
  });

  it('stores no Voyage 4 vector without a key, then backfills them', async () => {
    useOpenRouter(false);
    for (const [title, text] of [
      ['Pears', 'Green pears ripen on the windowsill in autumn.'],
      ['Ships', 'Container ships carry freight between harbours.'],
    ])
      await tool('ingest_text', { collection: 'v4', title, text, format: 'text' });
    await drain();
    expect(await counts()).toEqual({ v4: 0, n: 2 });
    expect(await backfillV4()).toBe(0);

    useOpenRouter(true);
    resetV4Ready();
    expect(await v4Ready()).toBe(false);
    expect(await backfillV4()).toBe(2);
    expect(await backfillV4()).toBe(0);
    expect(await counts()).toEqual({ v4: 2, n: 2 });
    resetV4Ready();
    expect(await v4Ready()).toBe(true);
  });

  it('embeds new chunks on ingest and searches the Voyage 4 vectors with the OpenRouter rerank', async () => {
    await tool('ingest_text', {
      collection: 'v4',
      title: 'Apples',
      text: 'Red apples grow in the orchard next to the barn.',
      format: 'text',
    });
    await drain();
    expect(await counts()).toEqual({ v4: 3, n: 3 });
    calls = [];
    const r = await tool('search', { collections: ['v4'], query: 'red apples orchard' });
    expect(r.results[0].title).toBe('Apples');
    expect(r.results[0].scores.rerank).toBeCloseTo(1, 6);
    expect(r.index).toMatchObject({
      embedding_model: 'mongodb/voyage-4-large',
      embedding_version: 'voyage-4-1024-v1',
      reranker: 'mongodb/rerank-2.5',
    });
    expect(calls.map((c) => c.path).sort()).toEqual(['/embeddings', '/rerank']);
    expect(calls.find((c) => c.path === '/embeddings')!.body.input_type).toBe('search_query');
  });

  it('searches locally at the cap and when the query embedding fails', async () => {
    usage = 10;
    or.resetOpenRouterState();
    const capped = await tool('search', { collections: ['v4'], query: 'red apples orchard' });
    expect(capped.index.embedding_model).toBe('test-only/hash-384');
    expect(capped.results[0].title).toBe('Apples');

    usage = 0;
    or.resetOpenRouterState();
    fail = (p) => (p === '/embeddings' ? 500 : null);
    const failed = await tool('search', { collections: ['v4'], query: 'red apples orchard' });
    expect(failed.index.embedding_model).toBe('test-only/hash-384');
    expect(failed.results[0].title).toBe('Apples');
  });
});
