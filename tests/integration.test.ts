import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { requireTestDatabase } from './database';
import type { Principal } from '../src/lib/server/auth';
import type { ToolName } from '../src/lib/server/tools';
import { CHUNKER_VERSION } from '../src/lib/server/config';
const database = requireTestDatabase();
const suite = database ? describe.sequential : describe.skip;
const { pool } = await import('../src/lib/server/db');
const { migrate, migrationsAtHead } = await import('../src/lib/server/migrations');
const { unindexedForeignKeys: unindexed } = await import('./foreign-keys');
const unindexedForeignKeys = () => unindexed(pool);
const { hashToken, newToken, authenticate } = await import('../src/lib/server/auth');
const { invoke } = await import('../src/lib/server/tools');
const { runOneJob, runIngest, backfillTokens, backfillJob, ingestDeadJob } =
  await import('../src/lib/server/worker');
const { installJobs, jobBoss, stopJobBoss, bossJobId, QUEUE, adoptQueuedJobs } =
  await import('../src/lib/server/jobs');
const { closeUsage, flushUsage, pruneUsage, usageQueries, usageReport } =
  await import('../src/lib/server/usage');
let a: Principal,
  b: Principal,
  reader: Principal,
  source = '',
  oldCitation = '',
  jobId = '';
// Test consumers inspect structured results, never the compact display text.
async function call(p: Principal, name: ToolName, input: unknown) {
  const result = await invoke(name, p, input, false);
  if (result.isError) throw new Error(JSON.stringify(result.structuredContent));
  return result.structuredContent as Record<string, any>;
}
async function drain(job: string) {
  for (let i = 0; i < 100; i++) {
    const status = await call(a, 'get_job', { job_id: job });
    if (['failed', 'succeeded'].includes(status.status)) return status;
    await runOneJob();
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Job timed out');
}
suite('Postgres pgvector lifecycle and access (real embeddings)', () => {
  beforeAll(async () => {
    delete process.env.EMBEDDER;
    await migrate();
    await migrate('down'); // 016 drops only the due-refresh partial index (watchdog#40)
    await migrate('down'); // 015 drops scheduled URL refresh columns and scheduler principal (watchdog#40)
    await migrate('down'); // 014 ends agents' docs-site sessions and drops their end time (apps-gitops#816)
    await migrate('down'); // 013 drops only the search fields of the usage log (retriever#32)
    await migrate('down'); // 012 drops the collection marker and removes the admin scope
    await migrate('down'); // 011 drops only the Voyage 4 vectors (rebuilt by the backfill, retriever#35)
    await migrate('down'); // 010 drops only the record metadata (retriever#34)
    await migrate('down'); // 009 drops only the principal service scopes (ao-next#1251)
    await migrate('down'); // 008 drops only the foreign-key indexes (no-transaction file)
    expect(await unindexedForeignKeys()).toHaveLength(2);
    await migrate('down'); // 007 drops only the weighted keyword vectors (derived from chunk and source)
    await migrate('down'); // 006 drops only the request budgets (disposable)
    await migrate('down'); // 005 drops only the rerank token vectors (recomputed by the worker)
    await migrate('down'); // 004 drops only the usage log
    await migrate('down'); // 003 drops only the docs-site sign-in tables and principal
    await migrate('down'); // 002 is independently reversible
    await expect(migrate('down')).rejects.toThrow('--drop-all-data');
    await migrate('down', { dropAllData: true });
    expect(await migrationsAtHead()).toBe(false);
    await migrate();
    expect(await migrationsAtHead()).toBe(true);
    // Every foreign key has a usable index (safe-migrations rule 14); a new one without fails here.
    expect(await unindexedForeignKeys()).toEqual([]);
    await installJobs();
    await installJobs(); // the deploy step runs again on every rollout
    await pool.query(`DELETE FROM ${'pgboss'}.job`);
    await pool.query('TRUNCATE principal,collection CASCADE');
    async function principal(name: string) {
      const token = newToken();
      const row = (
        await pool.query('INSERT INTO principal(name,token_sha256) VALUES($1,$2) RETURNING id', [
          name,
          hashToken(token),
        ])
      ).rows[0];
      return { id: row.id, name, token };
    }
    a = await principal('integration-A');
    b = await principal('integration-B');
    reader = await principal('integration-reader');
    await pool.query("INSERT INTO collection(name) VALUES('public-docs'),('other')");
    await pool.query(
      `INSERT INTO "grant" SELECT $1,id,'write' FROM collection WHERE name='public-docs'`,
      [a.id],
    );
    await pool.query(`INSERT INTO "grant" SELECT $1,id,'read' FROM collection WHERE name='other'`, [
      b.id,
    ]);
    await pool.query(
      `INSERT INTO "grant" SELECT $1,id,'read' FROM collection WHERE name='public-docs'`,
      [reader.id],
    );
  });
  afterAll(async () => {
    await closeUsage();
    await stopJobBoss();
    await pool.end();
  });
  it('up → down → up preserves the preinstalled vector extension', async () => {
    expect(await migrationsAtHead()).toBe(true);
    expect(
      (await pool.query("SELECT extversion FROM pg_extension WHERE extname='vector'")).rowCount,
    ).toBe(1);
  });
  it('stays ready when a newer release has already migrated (overlapping rollout)', async () => {
    await pool.query("INSERT INTO schema_migrations(name) VALUES('999_next_release.up.sql')");
    try {
      expect(await migrationsAtHead()).toBe(true);
    } finally {
      await pool.query("DELETE FROM schema_migrations WHERE name='999_next_release.up.sql'");
    }
  });
  it('shares one request budget across pods: a burst, refusal, refill and no double spend', async () => {
    const { rateLimit } = await import('../src/lib/server/auth');
    const p = { id: 'limit-burst', name: 'limit', token: '' };
    for (let i = 0; i < 20; i++) await rateLimit(p, true, 1_000);
    await expect(rateLimit(p, true, 1_000)).rejects.toMatchObject({
      code: 'rate_limited',
      details: { retry_after_seconds: 3 },
    });
    await rateLimit(p, true, 4_000); // 3 s refills one mutation token
    await expect(rateLimit(p, true, 4_000)).rejects.toBeInstanceOf(Error);
    // A lagging clock on another pod refills nothing and never moves the bucket back.
    await expect(rateLimit(p, true, 2_000)).rejects.toBeInstanceOf(Error);
    // Two pods, each with its own connections, racing for one budget: exactly the capacity passes.
    const { Pool } = await import('pg');
    const pods = [0, 1].map(() => new Pool({ connectionString: database!, max: 5 }));
    try {
      const q = { id: 'limit-race', name: 'race', token: '' };
      const results = await Promise.allSettled(
        Array.from({ length: 50 }, (_, i) => rateLimit(q, true, 10_000, pods[i % 2])),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(20);
    } finally {
      await Promise.all(pods.map((pod) => pod.end()));
    }
  });
  it('loads the real q8 model and produces normalized 384-d vectors', async () => {
    const { embed } = await import('../src/lib/server/embedder');
    const v = await embed('A fictional quartz latch takes seventeen seconds');
    expect(v).toHaveLength(384);
    expect(Math.hypot(...v)).toBeCloseTo(1, 4);
  });
  it('persists a queued Markdown job, then indexes exact heading locators', async () => {
    const receipt = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Lumen manual',
      text: '# Lumen\n## Recovery\nThe violet latch fault requires waiting seventeen seconds before restarting the Lumen queue.',
      format: 'markdown',
      external_key: 'lumen',
    });
    expect(receipt.status).toBe('queued');
    source = receipt.source_id;
    jobId = receipt.job_id;
    expect((await call(a, 'get_source', { source_id: source })).current_version).toBe(0);
    expect((await drain(jobId)).status).toBe('succeeded');
    const result = await call(a, 'search', {
      query: '"violet latch fault"',
      collections: ['public-docs'],
    });
    expect(result.no_match).toBe(false);
    expect(result.results[0].locator.section).toEqual(['Lumen', 'Recovery']);
    oldCitation = result.results[0].citation_id;
    const fetched = await call(a, 'fetch', { citation_id: oldCitation, context_chars: 400 });
    expect(fetched.passage).toContain('seventeen seconds');
    expect(fetched.content_trust).toBe('untrusted_evidence');
  });
  it('deduplicates an identical identity/hash without allocating a version', async () => {
    const r = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Lumen manual',
      text: '# Lumen\n## Recovery\nThe violet latch fault requires waiting seventeen seconds before restarting the Lumen queue.',
      format: 'markdown',
      external_key: 'lumen',
    });
    expect(r).toMatchObject({ source_id: source, status: 'succeeded', deduplicated: true });
    expect((await call(a, 'get_source', { source_id: source })).versions).toHaveLength(1);
  });
  it('paraphrase retrieves relevant evidence and unrelated queries do not invent evidence', async () => {
    const result = await call(a, 'search', {
      query: 'How long must the Lumen queue pause after its violet latch fails?',
      collections: ['public-docs'],
      mode: 'semantic',
    });
    expect(result.results.some((r: any) => r.source_id === source)).toBe(true);
    const none = await call(a, 'search', {
      query: 'Recipes for chocolate soufflé in a medieval French bakery',
      collections: ['public-docs'],
    });
    expect(none.no_match).toBe(false);
    expect(none.results.length).toBeGreaterThan(0);
    expect(none.low_confidence).toBe(true);
    expect(none.results.every((r: any) => r.low_confidence)).toBe(true);
    const { search } = await import('../src/lib/server/search');
    const confident = await search(a, {
      query: 'Recipes for chocolate soufflé in a medieval French bakery',
      collections: ['public-docs'],
      top_k: 20,
      confident_only: true,
    });
    expect(confident.results).toEqual([]);
    const empty = await call(a, 'search', { query: 'chocolate', min_score: 1 });
    expect(empty).toMatchObject({ results: [], no_match: true, low_confidence: false });
  });
  it('without top_k returns the adaptive count, at most 2 chunks per page, and counts the rest', async () => {
    const sections = Array.from(
      { length: 14 },
      (_, i) =>
        `## Step ${i + 1}\nThe amber relay drill step ${i + 1} checks valve ${i + 1} pressure.`,
    ).join('\n');
    const r = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Amber relay drill',
      text: `# Amber relay drill\n${sections}`,
      format: 'markdown',
      external_key: 'amber-drill',
    });
    expect((await drain(r.job_id)).status).toBe('succeeded');
    const adaptive = await call(a, 'search', {
      query: 'amber relay drill valve pressure',
      collections: ['public-docs'],
    });
    const fromDrill = adaptive.results.filter((x: any) => x.source_id === r.source_id);
    expect(fromDrill).toHaveLength(2);
    const all = await call(a, 'search', {
      query: 'amber relay drill valve pressure',
      collections: ['public-docs'],
      top_k: 50,
    });
    expect(all.results.filter((x: any) => x.source_id === r.source_id)).toHaveLength(14);
    expect(all.omitted_count).toBe(0);
    expect(all.note).toBeNull();
    expect(adaptive.omitted_count).toBe(Math.min(all.results.length, 20) - adaptive.results.length);
    // Reranked by default, so an omitted chunk may outrank a returned one: no "lower-ranked".
    expect(adaptive.index.reranker).not.toBeNull();
    expect(adaptive.note).toBe(
      `${adaptive.omitted_count} chunks omitted; call search with top_k to see more.`,
    );
    const plain = await call(a, 'search', {
      query: 'amber relay drill valve pressure',
      collections: ['public-docs'],
      rerank: false,
    });
    expect(plain.note).toBe(
      `${plain.omitted_count} lower-ranked chunks omitted; call search with top_k to see more.`,
    );
    await call(a, 'delete_source', { source_id: r.source_id });
  });
  it('reranks the best chunks by late interaction by default and keeps the adaptive count', async () => {
    const decoys = Array.from(
      { length: 8 },
      (_, i) =>
        `## Copper gate note ${i + 1}\nThe copper gate log ${i + 1} lists who opened the copper gate on day ${i + 1}.`,
    ).join('\n');
    const r = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Copper gate',
      text: `# Copper gate\n${decoys}\n## Closing the copper gate\nTo close the copper gate, turn the brass wheel three times clockwise and wait for the green lamp.`,
      format: 'markdown',
      external_key: 'copper-gate',
    });
    expect((await drain(r.job_id)).status).toBe('succeeded');
    const { RERANK, RERANK_MODEL, TOKEN_VERSION, lateScore, queryVectors } =
      await import('../src/lib/server/reranker');
    const { rrf } = await import('../src/lib/server/search');
    // Ingest stored one current-version vector set per chunk.
    const stored = (
      await pool.query(
        'SELECT t.chunk_id::text AS id, t.version, t.vectors FROM chunk ch JOIN chunk_tokens t ON t.chunk_id=ch.id WHERE ch.source_id=$1',
        [r.source_id],
      )
    ).rows;
    const chunkCount = (
      await pool.query('SELECT count(*)::int AS n FROM chunk WHERE source_id=$1', [r.source_id])
    ).rows[0].n;
    expect(stored).toHaveLength(chunkCount);
    expect(
      stored.every((t) => t.version === TOKEN_VERSION && t.vectors.length % RERANK.dim === 0),
    ).toBe(true);
    const query = 'How do I close the copper gate?';
    const plain = await call(a, 'search', { query, collections: ['public-docs'], rerank: false });
    const reranked = await call(a, 'search', { query, collections: ['public-docs'] });
    expect(plain.index.reranker).toBeNull();
    expect(reranked.index.reranker).toBe(RERANK_MODEL);
    expect(reranked.results).toHaveLength(plain.results.length);
    expect(reranked.omitted_count).toBe(plain.omitted_count);
    // The same chunks as the plain response, reordered: rerank never swaps one the cut kept for one it left out.
    const ids = (x: { results?: unknown }) =>
      (x.results as { citation_id: string }[]).map((y) => y.citation_id);
    expect([...ids(reranked)].sort()).toEqual([...ids(plain)].sort());
    // The real model puts the answer first.
    expect(reranked.results[0].passage).toContain('brass wheel');
    expect(reranked.results[0].low_confidence).toBe(false);
    type Hit = {
      citation_id: string;
      source_id: string;
      locator: { page: number | null };
      passage: string;
      scores: Record<string, unknown>;
      low_confidence: boolean;
    };
    const hits = (x: { results?: unknown }) => x.results as Hit[];
    expect(hits(plain).every((x) => !('rerank' in x.scores))).toBe(true);
    // The head's order is RRF of its hybrid order and its MaxSim order over the stored vectors;
    // the rest keep the fused order with a null score.
    const plain20 = hits(
      await call(a, 'search', { query, collections: ['public-docs'], rerank: false, top_k: 20 }),
    );
    // The fixture ranks fewer than 20 chunks, so a smaller head makes the unscored tail visible.
    const candidates = RERANK.candidates;
    RERANK.candidates = 4;
    let all20: Hit[];
    try {
      all20 = hits(await call(a, 'search', { query, collections: ['public-docs'], top_k: 20 }));
    } finally {
      RERANK.candidates = candidates;
    }
    // The head is the per-page pool (at most 2 chunks of one page) of the hybrid order (#32 P1.5).
    const { rerankHead } = await import('../src/lib/server/rerank-head');
    const head = rerankHead(plain20, (x) => `${x.source_id}:${x.locator.page ?? ''}`, 4);
    const inHead = new Set(head);
    expect(plain20.length).toBeGreaterThan(head.length);
    const vectorsOf = async ({ citation_id, source_id }: Hit) => {
      const [, version, ordinal] = /@v(\d+)#c(\d+)$/.exec(citation_id)!.map(Number);
      return (
        await pool.query(
          'SELECT t.vectors FROM chunk ch JOIN chunk_tokens t ON t.chunk_id=ch.id WHERE ch.source_id=$1 AND ch.version=$2 AND ch.ordinal=$3',
          [source_id, version, ordinal],
        )
      ).rows[0].vectors as Buffer;
    };
    const q = await queryVectors(query);
    // ColBERT query augmentation: the question padded with [MASK]s to the query length.
    expect(q).toHaveLength(RERANK.queryLength);
    // Reference: the same pair scored in fp32 by an independent encoder (the eval-golden.ts recipe),
    // 0.97572; the stored int8 vectors move it by well under 0.005.
    const { encodeDocuments } = await import('../src/lib/server/reranker');
    const answerText =
      'To close the copper gate, turn the brass wheel three times clockwise and wait for the green lamp.';
    const [answer] = await encodeDocuments([answerText]);
    // Stored bytes do not depend on which chunks were encoded together (ingest vs backfill batches).
    const [, grouped] = await encodeDocuments([
      'A much longer neighbouring passage about valves, pressure gauges, maintenance windows, spare parts and the night shift rota, repeated so its token row is far longer than the answer. '.repeat(
        3,
      ),
      answerText,
      'Short.',
    ]);
    expect(Buffer.compare(grouped, answer)).toBe(0);
    expect(Math.abs(lateScore(q, answer) - 0.97572)).toBeLessThan(0.005);
    const own = await Promise.all(
      head.map(async (x) => lateScore(q, await vectorsOf(x))),
    );
    const byScore = head
      .map((x, i) => ({ id: x.citation_id, s: own[i], i }))
      .sort((x, y) => y.s - x.s || x.i - y.i)
      .map((x) => x.id);
    const f = rrf([head.map((x) => x.citation_id), byScore]);
    const expected = [
      ...head
        .map((x, i) => ({
          id: x.citation_id,
          s: own[i] as number | null,
          f: f.get(x.citation_id)!,
          i,
        }))
        .sort((x, y) => y.f - x.f || x.i - y.i),
      ...plain20.filter((x) => !inHead.has(x)).map((x) => ({ id: x.citation_id, s: null })),
    ];
    expect(all20.map((x) => x.citation_id)).toEqual(expected.map((x) => x.id));
    for (const [i, x] of all20.entries())
      if (expected[i].s === null) expect(x.scores.rerank).toBeNull();
      else expect(x.scores.rerank as number).toBeCloseTo(expected[i].s as number, 6);
    // top_k takes the head of the rerank order, which may hold a chunk the adaptive cut left out.
    const top = await call(a, 'search', { query, collections: ['public-docs'], top_k: 2 });
    const wide = await call(a, 'search', { query, collections: ['public-docs'], top_k: 20 });
    expect(hits(top).map((x) => x.citation_id)).toEqual(
      hits(wide)
        .slice(0, 2)
        .map((x) => x.citation_id),
    );
    // The adaptive response is the plain response's chunks in the rerank order.
    const shown = new Set(ids(plain));
    expect(ids(reranked)).toEqual(ids(wide).filter((x) => shown.has(x)));
    if (reranked.omitted_count > 0) expect(reranked.note).not.toContain('lower-ranked');
    // One head chunk with vectors of another version is not ranked on: the hybrid order stays.
    const [, staleVersion, staleOrdinal] = /@v(\d+)#c(\d+)$/.exec(head[0].citation_id)!.map(Number);
    await pool.query(
      `UPDATE chunk_tokens t SET version='old' FROM chunk ch
       WHERE t.chunk_id=ch.id AND ch.source_id=$1 AND ch.version=$2 AND ch.ordinal=$3`,
      [head[0].source_id, staleVersion, staleOrdinal],
    );
    const partial = await call(a, 'search', { query, collections: ['public-docs'], top_k: 20 });
    expect(partial.index.reranker).toBeNull();
    expect(ids(partial)).toEqual(plain20.map((x) => x.citation_id));
    // A head chunk without current vectors (not backfilled yet) keeps the hybrid order.
    const missing = (
      await pool.query(
        'DELETE FROM chunk_tokens t USING chunk ch WHERE t.chunk_id=ch.id AND ch.source_id=$1 RETURNING t.chunk_id::text AS id, t.vectors',
        [r.source_id],
      )
    ).rows;
    const fallback = await call(a, 'search', { query, collections: ['public-docs'], top_k: 20 });
    expect(fallback.index.reranker).toBeNull();
    expect(ids(fallback)).toEqual(plain20.map((x) => x.citation_id));
    expect(hits(fallback).map((x) => x.low_confidence)).toEqual(plain20.map((x) => x.low_confidence));
    expect(hits(fallback).every((x) => x.scores.rerank === null)).toBe(true);
    // The worker's backfill writes them again, byte for byte, and rerank resumes.
    let written = 0;
    for (let n = await backfillTokens(); n > 0; n = await backfillTokens()) written += n;
    expect(written).toBeGreaterThanOrEqual(missing.length);
    const again = new Map(
      (
        await pool.query(
          'SELECT chunk_id::text AS id, version, vectors FROM chunk_tokens WHERE chunk_id=ANY($1::bigint[])',
          [missing.map((m) => m.id)],
        )
      ).rows.map((t) => [t.id, t]),
    );
    for (const m of missing) {
      expect(again.get(m.id)?.version).toBe(TOKEN_VERSION);
      expect(Buffer.compare(again.get(m.id)!.vectors, m.vectors)).toBe(0);
    }
    // A chunk whose deletion is still uncommitted is skipped, not waited on; the rest of the batch
    // is written, and the chunk is filled on a later pass once it survives (rolled back).
    await pool.query(
      'DELETE FROM chunk_tokens t USING chunk ch WHERE t.chunk_id=ch.id AND ch.source_id=$1',
      [r.source_id],
    );
    const deleting = await pool.connect();
    const locked = missing[0].id;
    try {
      await deleting.query('BEGIN');
      await deleting.query('DELETE FROM chunk WHERE id=$1', [locked]);
      let timer: NodeJS.Timeout | undefined;
      const pass = await Promise.race([
        backfillTokens(missing.length + 50),
        new Promise<never>(
          (_, reject) =>
            (timer = setTimeout(
              () => reject(new Error('backfill waited on a locked chunk')),
              10_000,
            )),
        ),
      ]).finally(() => clearTimeout(timer));
      expect(pass).toBe(missing.length - 1);
      const filled = (
        await pool.query(
          'SELECT chunk_id::text AS id FROM chunk_tokens WHERE chunk_id=ANY($1::bigint[])',
          [missing.map((m) => m.id)],
        )
      ).rows.map((x) => x.id);
      expect(filled.sort()).toEqual(
        missing
          .map((m) => m.id)
          .filter((id) => id !== locked)
          .sort(),
      );
      // While the deletion stays open a sweep writes nothing, so the worker idles instead of re-encoding.
      expect(await backfillTokens()).toBe(0);
    } finally {
      await deleting.query('ROLLBACK');
      deleting.release();
    }
    for (let n = await backfillTokens(); n > 0; n = await backfillTokens());
    expect(
      (await pool.query('SELECT 1 FROM chunk_tokens WHERE chunk_id=$1', [locked])).rowCount,
    ).toBe(1);
    expect(await backfillTokens()).toBe(0);
    expect((await call(a, 'search', { query, collections: ['public-docs'] })).index.reranker).toBe(
      RERANK_MODEL,
    );
    await flushUsage();
    const logged = (
      await pool.query(
        `SELECT params FROM usage_event WHERE principal=$1 AND query=$2 ORDER BY id`,
        [a.name, query],
      )
    ).rows.map((x) => x.params);
    expect(logged).toEqual([
      { mode: 'hybrid', rerank: false },
      { mode: 'hybrid' },
      { mode: 'hybrid', rerank: false, top_k: 20 },
      { mode: 'hybrid', top_k: 20 },
      { mode: 'hybrid', top_k: 2 },
      { mode: 'hybrid', top_k: 20 },
      { mode: 'hybrid', top_k: 20 },
      { mode: 'hybrid', top_k: 20 },
      { mode: 'hybrid' },
    ]);
    await call(a, 'delete_source', { source_id: r.source_id });
  });
  it('schedules backfill and prune as pg-boss jobs, with failures kept in a dead-letter queue', async () => {
    const boss = await jobBoss();
    for (const name of [QUEUE.ingest, QUEUE.ingestDead, QUEUE.backfill, QUEUE.prune, QUEUE.urlRefresh])
      expect((await boss.getQueue(name))?.deadLetter).toBeTruthy();
    expect((await boss.getSchedules()).map((x) => x.name).sort()).toEqual(
      [QUEUE.backfill, QUEUE.prune, QUEUE.urlRefresh].sort(),
    );
    const { backfillJob } = await import('../src/lib/server/worker');
    const { pruneJob } = await import('../src/lib/server/usage');
    await pool.query(
      "INSERT INTO usage_event(at,principal,surface,tool,ok,latency_ms) VALUES(now()-interval '400 days','prune-probe','mcp','search',true,1)",
    );
    expect(await pruneJob()).toBeGreaterThanOrEqual(1);
    await backfillJob(); // nothing missing: returns at once
    // A failed run is not retried (the next minute's run continues) and lands in maintenance-dead.
    await boss.send(QUEUE.backfill, {});
    const [run] = await boss.fetch(QUEUE.backfill);
    await boss.fail(QUEUE.backfill, run!);
    expect((await boss.getJobById(QUEUE.backfill, run!.id))?.state).toBe('failed');
    expect(await boss.fetch(QUEUE.maintenanceDead)).toHaveLength(1);
  });
  it('records every call with its query, scores and citations but no ingested content', async () => {
    await flushUsage();
    const rows = (
      await pool.query(`SELECT * FROM usage_event WHERE principal=$1 ORDER BY id`, [a.name])
    ).rows;
    const exact = rows.find((r) => r.tool === 'search' && r.query === '"violet latch fault"');
    expect(exact).toMatchObject({
      surface: 'mcp',
      ok: true,
      error_code: null,
      collections: ['public-docs'],
      no_match: false,
      low_confidence: false,
    });
    expect(exact.result_count).toBeGreaterThan(0);
    expect(exact.results[0].citation_id).toBe(oldCitation);
    expect(exact.top_score).toBe(exact.results[0].score);
    expect(exact.latency_ms).toBeGreaterThanOrEqual(0);
    const soufflé = rows.find((r) => r.query?.startsWith('Recipes for chocolate'));
    expect(soufflé).toMatchObject({ low_confidence: true, no_match: false });
    expect(rows.find((r) => r.query === 'chocolate')).toMatchObject({
      result_count: 0,
      no_match: true,
      params: { min_score: 1 },
    });
    expect(exact.params).toEqual({ mode: 'hybrid' });
    const fetched = rows.find((r) => r.tool === 'fetch');
    expect(fetched).toMatchObject({ ok: true, result_count: 1, collections: ['public-docs'] });
    expect(fetched.params).toEqual({ citation_id: oldCitation, context_chars: 400 });
    const ingest = rows.find((r) => r.tool === 'ingest_text');
    expect(ingest.params).toMatchObject({ collection: 'public-docs', format: 'markdown' });
    expect(ingest.params.text_chars).toBeGreaterThan(0);
    // Caller text stays out: titles and external keys are not recorded.
    expect(ingest.params).not.toHaveProperty('external_key');
    expect(ingest.params).not.toHaveProperty('title');
    expect(JSON.stringify(rows)).not.toContain('seventeen seconds');
  });
  it('records failures with their error code and prunes events past retention', async () => {
    await invoke('get_source', b, { source_id: 'src_missing' }, false);
    // Built at runtime so the secret scanner does not read a credential in the source.
    const withCredentials = new URL('https://example.com/a/b?token=sekrit#x');
    withCredentials.username = 'user';
    withCredentials.password = 'hunter2';
    await invoke(
      'ingest_url',
      b,
      {
        collection: 'public-docs',
        url: withCredentials.href,
        external_key: 'key-sekrit',
      },
      false,
    );
    await flushUsage();
    const url = (
      await pool.query(`SELECT params FROM usage_event WHERE principal=$1 AND tool='ingest_url'`, [
        b.name,
      ])
    ).rows[0];
    expect(url.params.url).toBe('https://example.com/a/b');
    expect(JSON.stringify(url)).not.toMatch(/hunter2|sekrit/);
    const failed = (
      await pool.query(
        `SELECT ok,error_code,tool FROM usage_event WHERE principal=$1 AND tool='get_source' ORDER BY id DESC LIMIT 1`,
        [b.name],
      )
    ).rows[0];
    expect(failed).toEqual({ ok: false, error_code: 'not_found', tool: 'get_source' });
    await pool.query(
      `INSERT INTO usage_event(at,principal,surface,tool,ok,latency_ms) VALUES(now()-interval '181 days','old','mcp','search',true,1)`,
    );
    expect(await pruneUsage(180)).toBe(1);
    expect((await pool.query(`SELECT 1 FROM usage_event WHERE principal='old'`)).rowCount).toBe(0);
    const report = await usageReport(7);
    expect(
      report.byTool.find((r) => r.principal === a.name && r.tool === 'search').calls,
    ).toBeGreaterThan(2);
    expect(report.errors.some((r) => r.error_code === 'not_found')).toBe(true);
    // Golden-set replays count as traffic but stay out of the weak list and the query export.
    await pool.query(
      `INSERT INTO usage_event(principal,surface,tool,ok,latency_ms,query,result_count,no_match,low_confidence)
 VALUES('golden-eval','mcp','search',true,1,'replayed golden question',0,true,false)`,
    );
    const withEval = await usageReport(7);
    expect(withEval.byTool.some((r) => r.principal === 'golden-eval')).toBe(true);
    expect(withEval.weak.some((r) => r.principal === 'golden-eval')).toBe(false);
    const queries = await usageQueries(7);
    expect(queries.some((r) => r.principal === 'golden-eval')).toBe(false);
    const mine = queries.filter((r) => r.principal === a.name);
    expect(mine.length).toBeGreaterThan(2);
    expect(mine.every((r) => typeof r.query === 'string' && Array.isArray(r.results))).toBe(true);
  });
  it('returns identical not_found shapes for foreign and nonexistent objects on every surface', async () => {
    const cases: [ToolName, unknown][] = [
      ['get_source', { source_id: source }],
      ['get_source', { source_id: 'src_missing' }],
      ['get_job', { job_id: jobId }],
      ['get_job', { job_id: 'job_missing' }],
      ['fetch', { citation_id: oldCitation }],
      ['fetch', { citation_id: 'src_missing@v1#c0' }],
      ['search', { query: 'latch', collections: ['public-docs'] }],
      ['search', { query: 'latch', collections: ['missing'] }],
      ['list_sources', { collection: 'public-docs' }],
      ['delete_source', { source_id: source }],
      ['reindex_source', { source_id: source }],
      ['refresh_source', { source_id: source }],
      ['ingest_text', { collection: 'public-docs', title: 'x', text: 'x', format: 'text' }],
    ];
    for (const [name, input] of cases) {
      const r = await invoke(name, b, input, false);
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toEqual({
        code: 'not_found',
        message: 'Not found',
        retryable: false,
      });
    }
    expect(
      (await call(b, 'list_collections', {})).collections.map((c: any) => c.collection),
    ).toEqual(['other']);
    expect(
      (await invoke('delete_source', reader, { source_id: source }, false)).structuredContent,
    ).toEqual({ code: 'forbidden', message: 'Write access required', retryable: false });
  });
  it('extracts and indexes a real multipage PDF with independent page offsets', async () => {
    const pdf = await readFile('tests/fixtures/aster.pdf');
    const r = await call(a, 'ingest_file', {
      collection: 'public-docs',
      filename: 'aster.pdf',
      media_type: 'application/pdf',
      content_base64: pdf.toString('base64'),
      external_key: 'aster',
    });
    expect((await drain(r.job_id)).status).toBe('succeeded');
    const found = await call(a, 'search', { query: '"quartz reset sequence"', mode: 'keyword' });
    expect(found.results[0].locator.page).toBe(2);
    const f = await call(a, 'fetch', {
      citation_id: found.results[0].citation_id,
      context_chars: 4000,
    });
    expect(f.passage).toContain('three gentle pulses');
    expect(f.passage).not.toContain('amber handshake');
    // #32: no chunk holds every word, so the keyword leg falls back to any word.
    const fallback = await call(a, 'search', { query: 'quartz zebracornish', mode: 'keyword' });
    expect(fallback.results[0]?.locator.page).toBe(2);
    expect(fallback.no_match).toBe(false);
  });
  it('keeps old text visible while pending, swaps atomically, then makes old citations stale', async () => {
    const r = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Lumen manual',
      text: '# Lumen\n## Recovery\nThe cerulean latch now requires forty-two seconds of rest. Retire the previous procedure.',
      format: 'markdown',
      external_key: 'lumen',
    });
    expect((await call(a, 'fetch', { citation_id: oldCitation })).passage).toContain(
      'seventeen seconds',
    );
    expect((await drain(r.job_id)).status).toBe('succeeded');
    expect(
      (await invoke('fetch', a, { citation_id: oldCitation }, false)).structuredContent,
    ).toMatchObject({ code: 'stale_citation', current_version: 2 });
    const found = await call(a, 'search', { query: 'latch', collections: ['public-docs'] });
    expect(
      found.results
        .filter((x: any) => x.source_id === source)
        .every((x: any) => x.version === 2 && !x.passage.includes('seventeen')),
    ).toBe(true);
    expect(
      (await pool.query('SELECT DISTINCT version FROM chunk WHERE source_id=$1', [source])).rows,
    ).toEqual([{ version: 2 }]);
  });
  it('reindexes retained extracted text as a new version and rejects refresh for non-URLs', async () => {
    const r = await call(a, 'reindex_source', { source_id: source });
    expect((await drain(r.job_id)).status).toBe('succeeded');
    expect((await call(a, 'get_source', { source_id: source })).current_version).toBe(3);
    expect(
      (await invoke('refresh_source', a, { source_id: source }, false)).structuredContent,
    ).toMatchObject({ code: 'invalid_input' });
  });
  it('reruns a row whose worker died and enforces the attempts cap', async () => {
    const r = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Recovery',
      text: 'The saffron signal uses a walnut key.',
      format: 'text',
      external_key: 'lease',
    });
    // A worker took the row and died: pg-boss runs the source's job again after its heartbeat lapses.
    await pool.query("UPDATE job SET status='running',attempts=1 WHERE id=$1", [r.job_id]);
    expect((await drain(r.job_id)).attempts).toBe(2);
    const exhausted = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Exhausted',
      text: 'Transient work example.',
      format: 'text',
    });
    await pool.query("UPDATE job SET status='running',attempts=3 WHERE id=$1", [exhausted.job_id]);
    expect(await call(a, 'get_job', { job_id: exhausted.job_id })).toMatchObject({
      status: 'running',
    });
    expect(await drain(exhausted.job_id)).toMatchObject({ status: 'failed', attempts: 3 });
  });
  it('a dead-lettered job fails its row and stops holding back the source', async () => {
    const base = { collection: 'public-docs', format: 'text', external_key: 'dead-letter' };
    const first = await call(a, 'ingest_text', {
      ...base,
      title: 'Dead',
      text: 'The ochre dead letter marker.',
    });
    const second = await call(a, 'ingest_text', {
      ...base,
      title: 'Alive',
      text: 'The teal surviving marker.',
    });
    const boss = await jobBoss();
    const id = bossJobId(first.job_id);
    // pg-boss gave up on the first job: it is failed, and key_strict_fifo holds the second behind it.
    await pool.query(`UPDATE pgboss.job SET state='failed' WHERE name=$1 AND id=$2`, [
      QUEUE.ingest,
      id,
    ]);
    expect(await runOneJob()).toBe(false);
    await ingestDeadJob({ data: { job_id: first.job_id, source_id: first.source_id } });
    // pg-boss may run the dead-letter handler again: it must not fail the sibling that never ran.
    await ingestDeadJob({ data: { job_id: first.job_id, source_id: first.source_id } });
    expect((await call(a, 'get_job', { job_id: second.job_id })).status).toBe('queued');
    expect(await boss.getJobById(QUEUE.ingest, id)).toBeNull();
    expect((await call(a, 'get_job', { job_id: first.job_id })).status).toBe('failed');
    expect((await drain(second.job_id)).status).toBe('succeeded');
  });
  it('adopts rows queued before pg-boss once', async () => {
    const r = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Adopted',
      text: 'The plum adoption marker.',
      format: 'text',
    });
    // A row from the old release has no pg-boss job.
    await pool.query('DELETE FROM pgboss.job WHERE name=$1 AND id=$2', [
      QUEUE.ingest,
      bossJobId(r.job_id),
    ]);
    await adoptQueuedJobs();
    await adoptQueuedJobs();
    // A row written later (an old pod during a rollout, or a job retention removed) is adopted by the
    // next token-backfill run, without waiting for a worker restart.
    await pool.query('DELETE FROM pgboss.job WHERE name=$1 AND id=$2', [
      QUEUE.ingest,
      bossJobId(r.job_id),
    ]);
    await backfillJob();
    expect(
      (
        await pool.query('SELECT count(*)::int AS n FROM pgboss.job WHERE name=$1 AND id=$2', [
          QUEUE.ingest,
          bossJobId(r.job_id),
        ])
      ).rows[0].n,
    ).toBe(1);
    expect((await drain(r.job_id)).status).toBe('succeeded');
  });
  it('runs a row queued without a pg-boss job before a newer one, and settles a job only with its own row', async () => {
    const base = { collection: 'public-docs', format: 'text', external_key: 'rollout-order' };
    const old = await call(a, 'ingest_text', {
      ...base,
      title: 'Old',
      text: 'The amber legacy marker.',
    });
    const next = await call(a, 'ingest_text', {
      ...base,
      title: 'New',
      text: 'The jade newer marker.',
    });
    // A pod of the previous release queued the older row without a pg-boss job.
    await pool.query('DELETE FROM pgboss.job WHERE name=$1 AND id=$2', [
      QUEUE.ingest,
      bossJobId(old.job_id),
    ]);
    expect(await runOneJob()).toBe(true);
    expect((await call(a, 'get_job', { job_id: old.job_id })).status).toBe('succeeded');
    expect((await call(a, 'get_job', { job_id: next.job_id })).status).toBe('succeeded');
    const versions = (
      await pool.query('SELECT version FROM job WHERE id = ANY($1) ORDER BY finished_at', [
        [old.job_id, next.job_id],
      ])
    ).rows.map((r) => r.version);
    expect(versions).toEqual([...versions].sort((x, y) => x - y));
  });
  it('waits for a row a previous-release worker still leases, without failing it', async () => {
    const leased = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Leased',
      text: 'The cobalt lease marker.',
      format: 'text',
    });
    await pool.query(
      "UPDATE job SET status='running',attempts=3,lease_until=now()+interval '5 minutes' WHERE id=$1",
      [leased.job_id],
    );
    expect(await runIngest(leased.source_id)).toBeGreaterThan(200_000);
    expect(await call(a, 'get_job', { job_id: leased.job_id })).toMatchObject({
      status: 'running',
      attempts: 3,
    });
    // The lease lapses: the row is out of attempts and fails as before.
    await pool.query("UPDATE job SET lease_until=now()-interval '1 second' WHERE id=$1", [
      leased.job_id,
    ]);
    expect(await drain(leased.job_id)).toMatchObject({ status: 'failed', attempts: 3 });
  });
  it('hands draining handlers the stopping pg-boss, never a second one', async () => {
    const boss = await jobBoss();
    const stopping = stopJobBoss();
    expect(await jobBoss()).toBe(boss);
    await stopping;
    expect(await jobBoss()).not.toBe(boss);
  });
  it('permanent indexing failures preserve the previous ready version', async () => {
    const r = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Lumen manual',
      text: '## Excessive\nA small fictional section.\n'.repeat(5001),
      format: 'markdown',
      external_key: 'lumen',
    });
    const job = await drain(r.job_id);
    expect(job.status).toBe('failed');
    expect(job.attempts).toBe(1);
    expect(job.error).toMatchObject({ code: 'too_large', retryable: false });
    expect((await call(a, 'get_source', { source_id: source })).current_version).toBe(3);
    expect(
      (await call(a, 'search', { query: 'cerulean latch' })).results.some(
        (r: any) => r.source_id === source && r.version === 3,
      ),
    ).toBe(true);
  });
  it('delete cancels a queued ingestion before it can resurrect the source', async () => {
    const r = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Cancellation',
      text: 'The fictional indigo cancellation marker.',
      format: 'text',
    });
    await call(a, 'delete_source', { source_id: r.source_id });
    await runOneJob();
    expect((await call(a, 'get_job', { job_id: r.job_id })).status).toBe('failed');
    expect(await call(a, 'get_source', { source_id: r.source_id })).toMatchObject({
      deleted: true,
      current_version: 0,
      chunk_count: 0,
    });
  });
  it('deletes chunks, retains a tombstone and never serves deleted evidence', async () => {
    const r = await call(a, 'search', { query: 'cerulean latch', collections: ['public-docs'] });
    const citation = r.results.find((x: any) => x.source_id === source).citation_id;
    await call(a, 'delete_source', { source_id: source });
    expect((await call(a, 'get_source', { source_id: source })).deleted).toBe(true);
    expect(
      (await invoke('fetch', a, { citation_id: citation }, false)).structuredContent,
    ).toMatchObject({ code: 'stale_citation' });
    expect(
      (
        await call(a, 'search', { query: 'cerulean latch', collections: ['public-docs'] })
      ).results.some((x: any) => x.source_id === source),
    ).toBe(false);
    expect((await pool.query('SELECT * FROM chunk WHERE source_id=$1', [source])).rowCount).toBe(0);
    expect(
      (await pool.query('SELECT * FROM source_content WHERE source_id=$1', [source])).rowCount,
    ).toBe(0);
  });
  it('orders a reindex between pending replacements without reverting either update', async () => {
    const base = {
      collection: 'public-docs',
      title: 'Ordered',
      format: 'markdown',
      external_key: 'ordered',
    };
    const original = await call(a, 'ingest_text', {
      ...base,
      text: '# Ordered\n## State\nOriginal amber state.',
    });
    await drain(original.job_id);
    const update = await call(a, 'ingest_text', {
      ...base,
      text: '# Ordered\n## State\nReplacement blue state.',
    });
    const reindex = await call(a, 'reindex_source', { source_id: original.source_id });
    const later = await call(a, 'ingest_text', {
      ...base,
      text: '# Ordered\n## State\nLatest copper state.',
    });
    // A worker holds the source's next job: no other worker may run any of its later jobs.
    const boss = await jobBoss();
    const [held] = await boss.fetch(QUEUE.ingest);
    expect(held).toBeDefined();
    expect(await runOneJob()).toBe(false); // a second worker cannot bypass a live predecessor
    await boss.fail(QUEUE.ingest, held!); // released untouched: the row is still queued
    await pool.query('UPDATE pgboss.job SET start_after=now() WHERE name=$1 AND id=$2', [
      QUEUE.ingest,
      held!.id,
    ]);
    const claimed = await Promise.all([runOneJob(), runOneJob()]);
    expect(claimed.some(Boolean)).toBe(true);
    expect((await call(a, 'get_job', { job_id: update.job_id })).status).toBe('succeeded');
    expect((await drain(reindex.job_id)).status).toBe('succeeded');
    const mid = await call(a, 'fetch', { citation_id: original.source_id + '@v3#c0' });
    expect(mid.passage).toContain('Replacement blue');
    expect(mid.passage).not.toContain('Original amber');
    expect((await drain(later.job_id)).status).toBe('succeeded');
    expect(
      (await call(a, 'fetch', { citation_id: original.source_id + '@v4#c0' })).passage,
    ).toContain('Latest copper');
  });
  it('does not deduplicate the latest accepted request across a pending replacement', async () => {
    const base = { collection: 'public-docs', title: 'ABA', format: 'text', external_key: 'aba' };
    const first = await call(a, 'ingest_text', { ...base, text: 'Original azure marker.' });
    await drain(first.job_id);
    const replacement = await call(a, 'ingest_text', {
      ...base,
      text: 'Intermediate bronze marker.',
    });
    const last = await call(a, 'ingest_text', { ...base, text: 'Original azure marker.' });
    expect(last.deduplicated).toBe(false);
    await drain(replacement.job_id);
    await drain(last.job_id);
    expect((await call(a, 'fetch', { citation_id: first.source_id + '@v3#c0' })).passage).toBe(
      'Original azure marker.',
    );
    const repeat = await call(a, 'ingest_text', { ...base, text: 'Original azure marker.' });
    expect(repeat.deduplicated).toBe(true);
  });
  it('reserves URL versions before later updates and exposes eventual URL deduplication', async () => {
    const urls = await import('../src/lib/server/url');
    const mock = vi.spyOn(urls, 'fetchUrl').mockResolvedValue({
      bytes: Buffer.from('The fictional ivory URL marker.'),
      mediaType: 'text/plain',
      url: 'https://8.8.8.8/manual',
    });
    try {
      const input = {
        collection: 'public-docs',
        url: 'https://8.8.8.8/manual',
        external_key: 'url-order',
      };
      const first = await call(a, 'ingest_url', input);
      await drain(first.job_id);
      const duplicate = await call(a, 'ingest_url', input);
      const final = await drain(duplicate.job_id);
      expect(final.deduplicated).toBe(true);
      expect((await call(a, 'get_source', { source_id: first.source_id })).versions).toHaveLength(
        1,
      );
      const refresh = await call(a, 'refresh_source', { source_id: first.source_id });
      const replacement = await call(a, 'ingest_text', {
        collection: 'public-docs',
        title: 'URL replacement',
        format: 'text',
        external_key: 'url-order',
        text: 'The latest text replacement wins.',
      });
      await drain(refresh.job_id);
      await drain(replacement.job_id);
      const metadata = await call(a, 'get_source', { source_id: first.source_id });
      expect(metadata.current_version).toBe(3);
      expect((await call(a, 'fetch', { citation_id: first.source_id + '@v3#c0' })).passage).toBe(
        'The latest text replacement wins.',
      );
    } finally {
      mock.mockRestore();
    }
  });
  it('llm-firewall: a blocked or unscannable URL is never indexed; off changes nothing (retriever#27)', async () => {
    const http = await import('node:http');
    const scans: Record<string, string>[] = [];
    let verdict = (_body: Record<string, string>) => 'pass';
    // A fake llm-firewall: POST /v1/scan {text?, html?} -> {verdict, reasons} (infra/llm-firewall src/server.ts).
    const firewall = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw);
        scans.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ verdict: verdict(body), reasons: ['pattern:ignore_previous'] }));
      });
    });
    await new Promise<void>((r) => firewall.listen(0, '127.0.0.1', () => r()));
    const firewallUrl = `http://127.0.0.1:${(firewall.address() as { port: number }).port}`;
    const html = (marker: string) =>
      `<html><head><title>Coral gate</title></head><body><article><h1>Coral gate</h1><p>The fictional coral gate ${marker} opens after the tide bell rings twice, and the keeper logs each opening in the harbour journal before the ferries leave.</p></article></body></html>`;
    const urls = await import('../src/lib/server/url');
    const mock = vi.spyOn(urls, 'fetchUrl').mockImplementation(async (url) => ({
      bytes: Buffer.from(html(url.endsWith('-off') ? 'zq27off' : 'zq27marker')),
      mediaType: 'text/html',
      url,
    }));
    // Chunks, and stored text beyond the empty placeholder a URL version gets when it is queued.
    const stored = async (sourceId: string) =>
      (
        await pool.query(
          `SELECT (SELECT count(*) FROM chunk WHERE source_id=$1)::int AS chunks,
             (SELECT count(*) FROM source_content WHERE source_id=$1 AND pages<>'[]'::jsonb)::int AS contents`,
          [sourceId],
        )
      ).rows[0];
    const found = async (marker: string) =>
      (await call(a, 'search', { query: marker, mode: 'keyword', collections: ['public-docs'] }))
        .results.length;
    // Runs the job until it settles, through pg-boss's retry backoff.
    const settle = async (job: string) => {
      for (const until = Date.now() + 60_000; Date.now() < until;) {
        const status = await call(a, 'get_job', { job_id: job });
        if (['failed', 'succeeded'].includes(status.status)) return status;
        if (!(await runOneJob())) await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error('Job did not settle');
    };
    const ingest = (name: string) =>
      call(a, 'ingest_url', {
        collection: 'public-docs',
        url: `https://8.8.8.8/coral-${name}`,
        external_key: `firewall-${name}`,
      });
    try {
      // Not configured in test mode (neither URL nor token): no scan, indexed as before.
      const off = await ingest('off');
      expect((await drain(off.job_id)).status).toBe('succeeded');
      expect(scans).toHaveLength(0);
      expect(await found('zq27off')).toBe(1);

      // URL configured without token: fails closed and stores nothing.
      vi.stubEnv('LLM_FIREWALL_URL', firewallUrl);
      const missingToken = await ingest('missing-token');
      expect(await drain(missingToken.job_id)).toMatchObject({
        status: 'failed',
        error: { code: 'scan_unavailable', retryable: false },
      });
      expect(scans).toHaveLength(0);
      expect(await stored(missingToken.source_id)).toEqual({ chunks: 0, contents: 0 });

      // Configured and the firewall blocks the raw HTML: the job fails and nothing is stored.
      vi.stubEnv('LLM_FIREWALL_RETRIEVER_TOKEN', 'synthetic-integration-token');
      verdict = (body) => (body.html ? 'block' : 'pass');
      const blocked = await ingest('blocked');
      expect(await drain(blocked.job_id)).toMatchObject({
        status: 'failed',
        error: { code: 'content_blocked', retryable: false },
      });
      expect(scans.map((s) => Object.keys(s))).toEqual([['html']]);
      expect(await stored(blocked.source_id)).toEqual({ chunks: 0, contents: 0 });
      expect(await found('zq27marker')).toBe(0);
      expect(
        (await call(a, 'get_source', { source_id: blocked.source_id })).versions[0].status,
      ).toBe('failed');

      // A hold on the extracted text rejects a refresh; the version indexed earlier keeps serving.
      verdict = (body) => (body.text ? 'hold' : 'pass');
      const refresh = await call(a, 'refresh_source', { source_id: off.source_id });
      expect((await drain(refresh.job_id)).error).toMatchObject({ code: 'content_blocked' });
      expect(await found('zq27off')).toBe(1);
      expect((await call(a, 'get_source', { source_id: off.source_id })).current_version).toBe(1);

      // Configured but the firewall is down: every attempt fails closed and nothing is stored.
      await new Promise<void>((r) => {
        firewall.closeAllConnections();
        firewall.close(() => r());
      });
      const down = await ingest('down');
      expect(await settle(down.job_id)).toMatchObject({
        status: 'failed',
        attempts: 3,
        error: { code: 'scan_unavailable', retryable: true },
      });
      expect(await stored(down.source_id)).toEqual({ chunks: 0, contents: 0 });
      expect(await found('zq27marker')).toBe(0);
    } finally {
      mock.mockRestore();
      vi.unstubAllEnvs();
      if (firewall.listening) firewall.close();
    }
  });
  it('refresh rebases onto a preceding URL replacement and rejects a new non-URL kind', async () => {
    const urls = await import('../src/lib/server/url');
    const mock = vi.spyOn(urls, 'fetchUrl').mockImplementation(async (url) => ({
      bytes: Buffer.from('Fictional content at ' + url),
      mediaType: 'text/plain',
      url,
    }));
    try {
      const input = {
        collection: 'public-docs',
        url: 'https://8.8.8.8/old',
        external_key: 'refresh-rebase',
      };
      const first = await call(a, 'ingest_url', input);
      await drain(first.job_id);
      const replacement = await call(a, 'ingest_url', { ...input, url: 'https://8.8.8.8/new' });
      const refresh = await call(a, 'refresh_source', { source_id: first.source_id });
      await drain(replacement.job_id);
      expect((await drain(refresh.job_id)).deduplicated).toBe(true);
      expect(mock.mock.calls.at(-1)?.[0]).toBe('https://8.8.8.8/new');
      expect(await call(a, 'fetch', { citation_id: first.source_id + '@v2#c0' })).toMatchObject({
        origin: 'https://8.8.8.8/new',
        passage: 'Fictional content at https://8.8.8.8/new',
      });
      const text = await call(a, 'ingest_text', {
        collection: 'public-docs',
        title: 'Text now',
        external_key: input.external_key,
        format: 'text',
        text: 'A text document replaces the URL.',
      });
      const staleRefresh = await call(a, 'refresh_source', { source_id: first.source_id });
      await drain(text.job_id);
      expect((await drain(staleRefresh.job_id)).error).toMatchObject({
        code: 'invalid_input',
        retryable: false,
      });
    } finally {
      mock.mockRestore();
    }
  });
  it('restores deleted URL chunks even when upstream content is unchanged', async () => {
    const urls = await import('../src/lib/server/url');
    const mock = vi.spyOn(urls, 'fetchUrl').mockResolvedValue({
      bytes: Buffer.from('The restored lilac z99b beacon.'),
      mediaType: 'text/plain',
      url: 'https://8.8.8.8/restored',
    });
    try {
      const input = {
        collection: 'public-docs',
        url: 'https://8.8.8.8/restored',
        external_key: 'restored-url',
      };
      const first = await call(a, 'ingest_url', input);
      await drain(first.job_id);
      await call(a, 'delete_source', { source_id: first.source_id });
      const restored = await call(a, 'ingest_url', input);
      const job = await drain(restored.job_id);
      expect(job.deduplicated).toBe(false);
      const metadata = await call(a, 'get_source', { source_id: first.source_id });
      expect(metadata).toMatchObject({ deleted: false, current_version: 2 });
      expect(metadata.chunk_count).toBeGreaterThan(0);
      expect(
        (await call(a, 'search', { query: '"lilac z99b beacon"', mode: 'keyword' })).results.some(
          (r: any) => r.source_id === first.source_id,
        ),
      ).toBe(true);
      expect(
        (await call(a, 'fetch', { citation_id: first.source_id + '@v2#c0' })).passage,
      ).toContain('lilac z99b');
    } finally {
      mock.mockRestore();
    }
  });
  it('publishes metadata on identical content and re-chunks when the input format changes', async () => {
    const input = {
      collection: 'public-docs',
      title: 'Old title',
      origin: 'old.txt',
      external_key: 'metadata',
      format: 'text',
      text: '# Manual\n## Updated section\nFictional honey signal.',
    };
    const first = await call(a, 'ingest_text', input);
    await drain(first.job_id);
    const changed = await call(a, 'ingest_text', {
      ...input,
      title: 'New title',
      origin: 'new.txt',
    });
    expect(changed.deduplicated).toBe(true);
    expect(await call(a, 'get_source', { source_id: first.source_id })).toMatchObject({
      title: 'New title',
      origin: 'new.txt',
      current_version: 1,
    });
    const markdown = await call(a, 'ingest_text', {
      ...input,
      title: 'Markdown title',
      format: 'markdown',
    });
    expect(markdown.deduplicated).toBe(false);
    await drain(markdown.job_id);
    expect(
      (await call(a, 'fetch', { citation_id: first.source_id + '@v2#c0' })).locator.section,
    ).toEqual(['Manual', 'Updated section']);
    const urls = await import('../src/lib/server/url');
    const mock = vi.spyOn(urls, 'fetchUrl').mockResolvedValue({
      bytes: Buffer.from('Identical upstream contents.'),
      mediaType: 'text/plain',
      url: 'https://8.8.8.8/moved',
    });
    try {
      const before = await call(a, 'ingest_url', {
        collection: 'public-docs',
        url: 'https://8.8.8.8/before',
        external_key: 'moved',
      });
      await drain(before.job_id);
      const after = await call(a, 'ingest_url', {
        collection: 'public-docs',
        url: 'https://8.8.8.8/after',
        external_key: 'moved',
      });
      expect((await drain(after.job_id)).deduplicated).toBe(true);
      expect(await call(a, 'get_source', { source_id: before.source_id })).toMatchObject({
        title: 'https://8.8.8.8/after',
        origin: 'https://8.8.8.8/after',
        current_version: 1,
      });
    } finally {
      mock.mockRestore();
    }
  });
  it('ranks a keyword in the title above a heading above the text, and follows a renamed title', async () => {
    const docs = [
      {
        key: 'w-title',
        title: 'Quillfern operations',
        text: '# Overview\nGeneral notes on running services.',
      },
      {
        key: 'w-heading',
        title: 'Service notes',
        text: '# Overview\n## Quillfern\nGeneral notes on running services.',
      },
      {
        key: 'w-text',
        title: 'Other notes',
        text: '# Overview\nGeneral notes; the quillfern relay restarts nightly.',
      },
    ];
    const ids: Record<string, string> = {};
    type Hit = { source_id: string; low_confidence: boolean; scores: Record<string, number> };
    for (const d of docs) {
      const job = await call(a, 'ingest_text', {
        collection: 'public-docs',
        title: d.title,
        external_key: d.key,
        format: 'markdown',
        text: d.text,
      });
      await drain(job.job_id);
      ids[d.key] = job.source_id;
    }
    const order = async () =>
      (
        await call(a, 'search', {
          query: 'quillfern',
          mode: 'keyword',
          collections: ['public-docs'],
          top_k: 10,
          rerank: false,
        })
      ).results.map((r: Hit) => r.source_id);
    expect(await order()).toEqual([ids['w-title'], ids['w-heading'], ids['w-text']]);
    // Only a match in the chunk's own text (headings are part of it) lifts the low-confidence flag
    // and counts as its keyword score; a match in the page title alone does not.
    const { semanticFloor } = await import('../src/lib/server/config');
    const hybrid = await call(a, 'search', {
      query: 'quillfern',
      collections: ['public-docs'],
      top_k: 20,
      rerank: false,
    });
    const hits = hybrid.results.filter((r: Hit) => Object.values(ids).includes(r.source_id));
    expect(new Set(hits.map((r: Hit) => r.source_id))).toEqual(new Set(Object.values(ids)));
    for (const r of hits) {
      const titleOnly = r.source_id === ids['w-title'];
      expect(r.scores.keyword > 0).toBe(!titleOnly);
      expect(r.low_confidence).toBe(titleOnly && r.scores.semantic < semanticFloor());
    }
    // Renaming a source without new content re-indexes its chunks under the new title.
    const renamed = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Plain notes',
      external_key: 'w-title',
      format: 'markdown',
      text: docs[0].text,
    });
    expect(renamed.deduplicated).toBe(true);
    expect(await order()).toEqual([ids['w-heading'], ids['w-text']]);
  });
  it('filters search to one project and says when that project has no indexed page', async () => {
    const pages = [
      {
        key: 'p-gl',
        origin: 'https://gitlab.example.org/Example/Sub/Tarnwick/-/blob/main/docs/a.md',
      },
      { key: 'p-gh', origin: 'https://github.com/acme/tarnwick/blob/main/docs/a.md' },
      { key: 'p-other', origin: 'https://example.org/tarnwick.html' },
    ];
    const ids: Record<string, string> = {};
    for (const d of pages) {
      const job = await call(a, 'ingest_text', {
        collection: 'public-docs',
        title: `Tarnwick ${d.key}`,
        external_key: d.key,
        origin: d.origin,
        format: 'markdown',
        text: '# Tarnwick\nThe tarnwick gauge reads pressure.',
      });
      await drain(job.job_id);
      ids[d.key] = job.source_id;
    }
    const find = (project?: string) =>
      call(a, 'search', {
        query: 'tarnwick gauge',
        collections: ['public-docs'],
        top_k: 10,
        rerank: false,
        ...(project ? { project } : {}),
      });
    type Found = { results: { source_id: string }[] };
    const ofIds = (r: unknown) =>
      new Set(
        (r as Found).results
          .map((x) => x.source_id)
          .filter((id) => Object.values(ids).includes(id)),
      );
    const plain = await find();
    expect(ofIds(plain)).toEqual(new Set(Object.values(ids)));
    // Clients that cached the output schema from before the filter reject unknown fields,
    // so a call without the new inputs must answer with exactly the older field set.
    expect(Object.keys(plain).sort()).toEqual([
      'content_trust',
      'index',
      'low_confidence',
      'no_match',
      'note',
      'omitted_count',
      'results',
      'searched_collections',
    ]);
    // GitLab subgroups, any case, a full URL or slashes all name the same project.
    for (const p of ['example/sub/tarnwick', 'https://gitlab.example.org/EXAMPLE/sub/tarnwick/']) {
      const r = await find(p);
      expect(r.results.map((x: { source_id: string }) => x.source_id)).toEqual([ids['p-gl']]);
      expect(r.unindexed_project).toBeNull();
    }
    expect(ofIds(await find('acme/tarnwick'))).toEqual(new Set([ids['p-gh']]));
    const missing = await find('example/nowhere');
    expect(missing).toMatchObject({
      no_match: true,
      results: [],
      unindexed_project: 'example/nowhere',
    });
    expect(missing.note).toContain('indexed_projects');
    // Indexed but unanswered is a plain no_match, not an unindexed project.
    const unanswered = await call(a, 'search', {
      query: 'zzqv',
      mode: 'keyword',
      collections: ['public-docs'],
      project: 'acme/tarnwick',
    });
    expect(unanswered).toMatchObject({ no_match: true, unindexed_project: null });
    for (const c of (await call(a, 'list_collections', {})).collections)
      expect(Object.keys(c).sort()).toEqual([
        'collection',
        'description',
        'role',
        'source_count',
        'updated_at',
      ]);
    const listed = (await call(a, 'list_collections', { projects: true })).collections.find(
      (c: { collection: string }) => c.collection === 'public-docs',
    );
    expect(listed.indexed_projects).toEqual(
      expect.arrayContaining([
        { project: 'example/sub/tarnwick', source_count: 1 },
        { project: 'acme/tarnwick', source_count: 1 },
      ]),
    );
  });
  it('keeps a failed restoration tombstoned and rebuilds an identical later text restore', async () => {
    const input = {
      collection: 'public-docs',
      title: 'Failed restore',
      format: 'text',
      external_key: 'failed-restore',
      text: 'The restored lavender z66x marker.',
    };
    const first = await call(a, 'ingest_text', input);
    await drain(first.job_id);
    await call(a, 'delete_source', { source_id: first.source_id });
    const urls = await import('../src/lib/server/url');
    const { ServiceError } = await import('../src/lib/server/errors');
    const mock = vi
      .spyOn(urls, 'fetchUrl')
      .mockRejectedValue(new ServiceError('fetch_failed', 'Synthetic permanent fetch failure'));
    try {
      const failed = await call(a, 'ingest_url', {
        collection: 'public-docs',
        url: 'https://8.8.8.8/failed',
        external_key: input.external_key,
      });
      expect((await drain(failed.job_id)).status).toBe('failed');
      expect((await call(a, 'get_source', { source_id: first.source_id })).deleted).toBe(true);
      const restore = await call(a, 'ingest_text', input);
      expect(restore.deduplicated).toBe(false);
      expect((await call(a, 'get_source', { source_id: first.source_id })).deleted).toBe(true);
      await drain(restore.job_id);
      const source = await call(a, 'get_source', { source_id: first.source_id });
      expect(source).toMatchObject({ deleted: false, current_version: 3 });
      expect(source.chunk_count).toBeGreaterThan(0);
      expect(
        (
          await call(a, 'search', { query: '"lavender z66x marker"', mode: 'keyword' })
        ).results.some((r: any) => r.source_id === first.source_id),
      ).toBe(true);
      expect((await call(a, 'fetch', { citation_id: first.source_id + '@v3#c0' })).passage).toBe(
        input.text,
      );
    } finally {
      mock.mockRestore();
    }
  });
  it('reindex preserves upstream fetch time while a real refresh advances it', async () => {
    const urls = await import('../src/lib/server/url');
    const mock = vi.spyOn(urls, 'fetchUrl').mockResolvedValue({
      bytes: Buffer.from('Fictional freshness marker.'),
      mediaType: 'text/plain',
      url: 'https://8.8.8.8/freshness',
    });
    try {
      const first = await call(a, 'ingest_url', {
        collection: 'public-docs',
        url: 'https://8.8.8.8/freshness',
        external_key: 'freshness',
      });
      await drain(first.job_id);
      await pool.query(
        "UPDATE source_version SET fetched_at='2001-02-03T04:05:06Z' WHERE source_id=$1 AND version=1",
        [first.source_id],
      );
      const reindex = await call(a, 'reindex_source', { source_id: first.source_id });
      await drain(reindex.job_id);
      expect((await call(a, 'fetch', { citation_id: first.source_id + '@v2#c0' })).fetched_at).toBe(
        '2001-02-03T04:05:06.000Z',
      );
      const refresh = await call(a, 'refresh_source', { source_id: first.source_id });
      expect((await drain(refresh.job_id)).deduplicated).toBe(true);
      expect(
        Date.parse(
          (await call(a, 'fetch', { citation_id: first.source_id + '@v2#c0' })).fetched_at,
        ),
      ).toBeGreaterThan(Date.parse('2001-02-03T04:05:06Z'));
    } finally {
      mock.mockRestore();
    }
  });
  it('fences a stale worker after a replacement attempt has published', async () => {
    const emb = await import('../src/lib/server/embedder');
    const original = emb.embed;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => (release = r)),
      started = new Promise<void>((r) => (entered = r));
    const mock = vi.spyOn(emb, 'embed').mockImplementationOnce(async (text, query) => {
      entered();
      await gate;
      return original(text, query);
    });
    let stale: Promise<boolean> | undefined;
    try {
      const first = await call(a, 'ingest_text', {
        collection: 'public-docs',
        title: 'Fenced worker',
        external_key: 'fenced',
        format: 'text',
        text: 'Only the current lease may publish the bronze z122 marker.',
      });
      stale = runOneJob();
      await started;
      // The stale worker's heartbeat lapsed: pg-boss hands its job to another worker.
      await pool.query(
        "UPDATE pgboss.job SET state='retry',start_after=now() WHERE name=$1 AND state='active'",
        [QUEUE.ingest],
      );
      expect(await runOneJob()).toBe(true);
      expect(await call(a, 'get_job', { job_id: first.job_id })).toMatchObject({
        status: 'succeeded',
        attempts: 2,
      });
      release();
      await stale;
      expect(await call(a, 'get_job', { job_id: first.job_id })).toMatchObject({
        status: 'succeeded',
        attempts: 2,
        error: null,
      });
      expect(
        (await call(a, 'fetch', { citation_id: first.source_id + '@v1#c0' })).passage,
      ).toContain('bronze z122');
    } finally {
      release();
      await stale;
      mock.mockRestore();
    }
  });
  it('purges every stored version on delete while retaining non-content audit metadata', async () => {
    const input = {
      collection: 'public-docs',
      title: 'Purge all versions',
      external_key: 'purge',
      format: 'text',
      text: 'First synthetic retained marker.',
    };
    const first = await call(a, 'ingest_text', input);
    await drain(first.job_id);
    const changed = await call(a, 'ingest_text', {
      ...input,
      text: 'Second synthetic retained marker.',
    });
    await drain(changed.job_id);
    expect(
      (await pool.query('SELECT * FROM source_content WHERE source_id=$1', [first.source_id]))
        .rowCount,
    ).toBe(2);
    await call(a, 'delete_source', { source_id: first.source_id });
    expect(
      (await pool.query('SELECT * FROM source_content WHERE source_id=$1', [first.source_id]))
        .rowCount,
    ).toBe(0);
    expect(
      (await pool.query('SELECT * FROM source_version WHERE source_id=$1', [first.source_id]))
        .rowCount,
    ).toBe(2);
    expect(await call(a, 'get_source', { source_id: first.source_id })).toMatchObject({
      deleted: true,
      chunk_count: 0,
    });
  });
  it('excludes legacy mean vectors until reindex publishes the CLS embedding version', async () => {
    const first = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Embedding migration',
      external_key: 'cls-migration',
      format: 'text',
      text: 'The orange z441 migration marker uses a copper key.',
    });
    await drain(first.job_id);
    await pool.query(
      "UPDATE source_version SET embedding_version='ea104dac-q8-mean-normalized-v1' WHERE source_id=$1 AND version=1",
      [first.source_id],
    );
    for (const mode of ['keyword', 'semantic', 'hybrid'])
      expect(
        (
          await call(a, 'search', { query: '"orange z441 migration marker"', mode, top_k: 50 })
        ).results.some((r: any) => r.source_id === first.source_id),
      ).toBe(false);
    const reindex = await call(a, 'reindex_source', { source_id: first.source_id });
    await drain(reindex.job_id);
    expect(
      (
        await call(a, 'search', { query: '"orange z441 migration marker"', mode: 'keyword' })
      ).results.some((r: any) => r.source_id === first.source_id && r.version === 2),
    ).toBe(true);
    expect(
      (await call(a, 'get_source', { source_id: first.source_id })).versions[0].embedding_version,
    ).toBe('ea104dac-q8-cls-normalized-v2');
  });
  it('purges stored content when a text re-ingest of a tombstone fails', async () => {
    const input = {
      collection: 'public-docs',
      title: 'Failed text restoration',
      external_key: 'failed-text-restore',
      format: 'markdown',
      text: 'A synthetic valid original passage.',
    };
    const first = await call(a, 'ingest_text', input);
    await drain(first.job_id);
    await call(a, 'delete_source', { source_id: first.source_id });
    const failed = await call(a, 'ingest_text', { ...input, text: '# Heading only' });
    expect(
      (await pool.query('SELECT 1 FROM source_content WHERE source_id=$1', [first.source_id]))
        .rowCount,
    ).toBe(1);
    expect((await drain(failed.job_id)).status).toBe('failed');
    expect((await call(a, 'get_source', { source_id: first.source_id })).deleted).toBe(true);
    expect(
      (await pool.query('SELECT 1 FROM source_content WHERE source_id=$1', [first.source_id]))
        .rowCount,
    ).toBe(0);
    const expired = await call(a, 'ingest_text', { ...input, text: '# Another heading only' });
    await pool.query("UPDATE job SET status='running',attempts=3 WHERE id=$1", [expired.job_id]);
    expect((await drain(expired.job_id)).status).toBe('failed');
    expect(
      (await pool.query('SELECT 1 FROM source_content WHERE source_id=$1', [first.source_id]))
        .rowCount,
    ).toBe(0);
  });
  it('retries URL jobs after a real parser queue wait expires', async () => {
    const parsers = await import('../src/lib/server/parser');
    const urls = await import('../src/lib/server/url');
    const original = parsers.parseDocument;
    const html = Buffer.from(
      '<html><body><article><p>' +
        'A synthetic queue retry marker. '.repeat(40) +
        '</p></article></body></html>',
    );
    // parseDocument reserves a parser slot synchronously (no await before
    // active++), so two blocker calls made immediately before the job's own call
    // fill both slots at that instant. Each holds its slot through thread startup
    // plus a 3s spin, far beyond the job's 50ms queue deadline.
    const blockers: Promise<unknown>[] = [];
    const saturate = () => {
      for (let i = 0; i < 2; i++)
        blockers.push(
          original(html, 'text/html', { timeoutMs: 60_000, testBehavior: 'spin' }).catch(
            (error) => error,
          ),
        );
    };
    const fetchMock = vi
      .spyOn(urls, 'fetchUrl')
      .mockResolvedValue({ bytes: html, mediaType: 'text/html', url: 'https://8.8.8.8/queue' });
    let parses = 0;
    const parseMock = vi
      .spyOn(parsers, 'parseDocument')
      .mockImplementation(async (bytes, mediaType) => {
        // Only the first attempt gets a short queue deadline. The retry uses the
        // default wait, since slots free only after the blockers' threads exit.
        if (parses++ > 0) return original(bytes, mediaType);
        saturate();
        return original(bytes, mediaType, { queueTimeoutMs: 50 });
      });
    try {
      const receipt = await call(a, 'ingest_url', {
        collection: 'public-docs',
        url: 'https://8.8.8.8/queue',
        external_key: 'queue-retry',
      });
      await runOneJob();
      expect(await call(a, 'get_job', { job_id: receipt.job_id })).toMatchObject({
        status: 'queued',
        attempts: 1,
        error: {
          code: 'rate_limited',
          retryable: true,
          message: expect.stringContaining('queue wait exceeded'),
        },
      });
      // A blocker that failed early would have freed its slot; both must have run.
      for (const result of await Promise.all(blockers)) expect(result).not.toBeInstanceOf(Error);
      await pool.query("UPDATE pgboss.job SET start_after=now() WHERE name=$1 AND state='retry'", [
        QUEUE.ingest,
      ]);
      expect((await drain(receipt.job_id)).status).toBe('succeeded');
      expect(parses).toBe(2);
    } finally {
      await Promise.all(blockers);
      parseMock.mockRestore();
      fetchMock.mockRestore();
    }
  });
  it('migration client disables the request timeout and restores it before pool reuse', async () => {
    const db = await pool.connect();
    await db.query("SET statement_timeout='5ms'");
    const query = db.query.bind(db);
    const release = vi.spyOn(db, 'release').mockImplementation(() => {});
    const connect = vi.spyOn(pool, 'connect').mockResolvedValue(db as never);
    let migrationTimeout = '';
    const spy = vi.spyOn(db, 'query').mockImplementation((async (...args: any[]) => {
      if (
        typeof args[0] === 'string' &&
        args[0].startsWith('CREATE TABLE IF NOT EXISTS schema_migrations')
      )
        migrationTimeout = (
          await query("SELECT current_setting('statement_timeout') AS timeout, pg_sleep(0.04)")
        ).rows[0].timeout;
      return (query as any)(...args);
    }) as any);
    try {
      await migrate();
      expect(migrationTimeout).toBe('0');
      expect((await query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('5ms');
    } finally {
      spy.mockRestore();
      connect.mockRestore();
      release.mockRestore();
      await db.query('RESET statement_timeout');
      db.release();
    }
  });
  it('admin bulk reindexes only stale, live sources and avoids duplicate queued jobs', async () => {
    const inputs = ['bulk-old-a', 'bulk-old-b', 'bulk-current', 'bulk-deleted'];
    const receipts = [];
    for (const key of inputs) {
      const receipt = await call(a, 'ingest_text', {
        collection: 'public-docs',
        title: key,
        external_key: key,
        format: 'text',
        text: `Synthetic ${key} copper beacon.`,
      });
      await drain(receipt.job_id);
      receipts.push(receipt);
    }
    for (const i of [0, 1, 3])
      await pool.query(
        "UPDATE source_version SET embedding_version='legacy-v1' WHERE source_id=$1",
        [receipts[i].source_id],
      );
    await call(a, 'delete_source', { source_id: receipts[3].source_id });
    const run = () =>
      promisify(execFile)(
        process.execPath,
        ['--import', 'tsx', 'scripts/admin.ts', 'reindex', '--stale-embedding', 'public-docs'],
        { env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL } },
      );
    const first = JSON.parse((await run()).stdout);
    expect(first.queued).toBe(2);
    expect(first.jobs.map((j: any) => j.source_id).sort()).toEqual(
      receipts
        .slice(0, 2)
        .map((r) => r.source_id)
        .sort(),
    );
    expect(JSON.parse((await run()).stdout).queued).toBe(0);
    for (const job of first.jobs) expect((await drain(job.job_id)).status).toBe('succeeded');
    expect(JSON.parse((await run()).stdout).queued).toBe(0);
    for (const r of receipts.slice(0, 2))
      expect(
        (await call(a, 'get_source', { source_id: r.source_id })).versions[0].embedding_version,
      ).toBe('ea104dac-q8-cls-normalized-v2');
    expect(
      (
        await pool.query(
          "SELECT disabled_at FROM principal WHERE name='__retriever_admin_reindex__'",
        )
      ).rows[0].disabled_at,
    ).not.toBeNull();
  });
  it('disabled principals and rotated tokens cease authenticating immediately', async () => {
    expect((await authenticate(a.token))?.id).toBe(a.id);
    await pool.query('UPDATE principal SET disabled_at=now() WHERE id=$1', [a.id]);
    expect(await authenticate(a.token)).toBe(null);
    await pool.query('UPDATE principal SET disabled_at=NULL,token_sha256=$2 WHERE id=$1', [
      a.id,
      hashToken(newToken()),
    ]);
    expect(await authenticate(a.token)).toBe(null);
  });
  const OLD_CHUNKER = 'headings-pages-3000-450-v1';
  const adminReindex = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', 'scripts/admin.ts', 'reindex', '--stale-embedding', ...args],
      { env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL } },
    );
  /** Rewrites a source's rows as the previous release wrote them: bare-text vectors, v1 label. */
  async function seedPrePrefixRows(sourceId: string) {
    const { embed } = await import('../src/lib/server/embedder');
    const rows = (
      await pool.query('SELECT version,ordinal,text FROM chunk WHERE source_id=$1', [sourceId])
    ).rows;
    for (const row of rows)
      await pool.query(
        'UPDATE chunk SET embedding=$4::vector WHERE source_id=$1 AND version=$2 AND ordinal=$3',
        [sourceId, row.version, row.ordinal, JSON.stringify(await embed(row.text))],
      );
    await pool.query('UPDATE source_version SET chunker_version=$2 WHERE source_id=$1', [
      sourceId,
      OLD_CHUNKER,
    ]);
  }
  const cosine = (x: number[], y: number[]) => x.reduce((sum, v, i) => sum + v * y[i], 0);
  it('embeds the page title and headings, but returns and cites the original passage', async () => {
    const { embed } = await import('../src/lib/server/embedder');
    const text =
      '## Cold start\nClose the copper shutters before rain and write the humidity down every hour.';
    const receipt = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Quillfeather Observatory night log',
      external_key: 'title-context',
      format: 'markdown',
      text,
    });
    await drain(receipt.job_id);
    const query = 'Quillfeather Observatory night log';
    // The embedding's context is under test; rerank scores the chunk text alone.
    const result = await call(a, 'search', { query, mode: 'semantic', top_k: 50, rerank: false });
    const hit = result.results[0];
    expect(hit.source_id).toBe(receipt.source_id);
    // Only the title matches the query: the vector of the bare text scores clearly lower.
    const bareCosine = cosine(await embed(query, true), await embed(text));
    expect(hit.scores.semantic).toBeGreaterThan(bareCosine + 0.05);
    expect(hit.passage).toBe(text);
    expect(hit.locator.section).toEqual(['Cold start']);
    const fetched = await call(a, 'fetch', { citation_id: hit.citation_id, context_chars: 400 });
    expect(fetched.passage).toBe(text);
    expect(fetched.passage).not.toContain('Quillfeather');
    expect(result.index.chunker_version).toBe(CHUNKER_VERSION);
  });
  it('embeds a parent heading that the chunk text does not contain', async () => {
    const { embed } = await import('../src/lib/server/embedder');
    const receipt = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Field notes seven',
      external_key: 'heading-context',
      format: 'markdown',
      text: '# Brindlewick tide engine\nThe machine sits below the harbour wall.\n\n## Cold start\nPrime the pump twice and log the pressure reading on the slate board.',
    });
    await drain(receipt.job_id);
    const query = 'Brindlewick tide engine';
    const result = await call(a, 'search', { query, mode: 'semantic', top_k: 50 });
    const hit = result.results.find(
      (r: any) => r.source_id === receipt.source_id && r.locator.section.length === 2,
    );
    expect(hit.locator.section).toEqual(['Brindlewick tide engine', 'Cold start']);
    expect(hit.passage).not.toContain('Brindlewick');
    // Neither the title nor the passage matches; only the embedded parent heading does.
    const q = await embed(query, true);
    expect(hit.scores.semantic).toBeGreaterThan(cosine(q, await embed(hit.passage)) + 0.05);
    expect(hit.scores.semantic).toBeGreaterThan(
      cosine(q, await embed(`Field notes seven\n\n${hit.passage}`)) + 0.05,
    );
  });
  it('keeps the prefix within its token budget under the pinned tokenizer', async () => {
    const { tokenCounter } = await import('../src/lib/server/embedder');
    const { CONTEXT_PREFIX_TOKENS, contextPrefix, embeddingText } =
      await import('../src/lib/server/chunker');
    const count = await tokenCounter();
    expect(CONTEXT_PREFIX_TOKENS).toBeLessThanOrEqual(48);
    // Digits and symbols tokenize far denser than prose: 165 characters were 83 tokens.
    const numeric = Array.from({ length: 12 }, (_, i) => `${i}.${i * 7}.${i * 13}-${i}9`);
    const cases: [string, string[]][] = [
      ['1.2.3.4.5.6.7.8.9.0.'.repeat(8), []],
      ['Release 2026.11.27', numeric],
      ['Ω'.repeat(400), ['Ω'.repeat(400), 'Ω'.repeat(400)]],
      ['a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p-q-r-s-t-u-v-w-x-y-z-a-b-c-d-e-f-g-h-i-j-k', ['x/y/z']],
      [
        'Retriever operator handbook for synthetic fleets',
        Array.from({ length: 10 }, (_, i) => `Configuring the ${i}th maintenance window carefully`),
      ],
    ];
    for (const [title, headings] of cases) {
      const prefix = contextPrefix(title, headings, count);
      expect(prefix.length).toBeGreaterThan(0);
      expect(count(prefix)).toBeLessThanOrEqual(CONTEXT_PREFIX_TOKENS);
      const embedded = embeddingText(title, { text: 'Body.', heading_path: headings }, count);
      expect(count(embedded.slice(0, embedded.lastIndexOf('\n\n')))).toBeLessThanOrEqual(
        CONTEXT_PREFIX_TOKENS,
      );
    }
    // The numeric path keeps its title and nearest heading, eliding the middle.
    const elided = contextPrefix('Release 2026.11.27', numeric, count);
    expect(elided.startsWith('Release 2026.11.27 › … › ')).toBe(true);
    expect(elided.endsWith(numeric[11])).toBe(true);
  });
  it('serves only pre-prefix vectors until a stale reindex succeeds, also across a failure', async () => {
    const receipt = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title: 'Transition beacon',
      external_key: 'chunker-transition',
      format: 'text',
      text: 'The amber k77 transition marker rests beside the slate well.',
    });
    await drain(receipt.job_id);
    const sourceId = receipt.source_id;
    await seedPrePrefixRows(sourceId);
    const visible = async () => {
      const versions: Record<string, number[]> = {};
      for (const mode of ['keyword', 'semantic', 'hybrid'])
        versions[mode] = (
          await call(a, 'search', { query: '"amber k77 transition marker"', mode, top_k: 50 })
        ).results
          .filter((r: any) => r.source_id === sourceId)
          .map((r: any) => r.version);
      return versions;
    };
    const only = (version: number) => ({
      keyword: [version],
      semantic: [version],
      hybrid: [version],
    });
    expect(await visible()).toEqual(only(1));
    // The queued upgrade fails: the stored text it rebases on has become unusable.
    const original = (
      await pool.query('SELECT pages FROM source_content WHERE source_id=$1 AND version=1', [
        sourceId,
      ])
    ).rows[0].pages;
    const failing = JSON.parse((await adminReindex('public-docs')).stdout);
    expect(failing.jobs.map((j: any) => j.source_id)).toEqual([sourceId]);
    await pool.query(
      `UPDATE source_content SET pages='[{"text":"   ","page":null}]' WHERE source_id=$1 AND version=1`,
      [sourceId],
    );
    expect((await drain(failing.jobs[0].job_id)).status).toBe('failed');
    await pool.query('UPDATE source_content SET pages=$2 WHERE source_id=$1 AND version=1', [
      sourceId,
      JSON.stringify(original),
    ]);
    // The failed attempt published nothing: only the old version answers and cites.
    expect(await visible()).toEqual(only(1));
    expect((await call(a, 'fetch', { citation_id: `${sourceId}@v1#c0` })).passage).toContain(
      'amber k77',
    );
    // Retry: the new version replaces the old one atomically.
    const retry = JSON.parse((await adminReindex('public-docs')).stdout);
    expect(retry.jobs.map((j: any) => j.source_id)).toEqual([sourceId]);
    expect((await drain(retry.jobs[0].job_id)).status).toBe('succeeded');
    const metadata = await call(a, 'get_source', { source_id: sourceId });
    expect(metadata.current_version).toBe(3);
    expect(
      metadata.versions.find((v: any) => v.version === metadata.current_version).chunker_version,
    ).toBe(CHUNKER_VERSION);
    expect(await visible()).toEqual(only(3));
    // The swap invalidates citations of the replaced version: callers search again.
    const stale = await invoke('fetch', a, { citation_id: `${sourceId}@v1#c0` }, false);
    expect((stale.structuredContent as any).code).toBe('stale_citation');
    expect(JSON.parse((await adminReindex('public-docs')).stdout).queued).toBe(0);
  });
  it('a queued stale upgrade overtaken by a re-ingest finishes as a no-op', async () => {
    const input = {
      collection: 'public-docs',
      title: 'Overlap beacon',
      external_key: 'chunker-overlap',
      format: 'text',
      text: 'The teal q31 overlap marker hangs above the granite door.',
    };
    const first = await call(a, 'ingest_text', input);
    await drain(first.job_id);
    await seedPrePrefixRows(first.source_id);
    // Identical content under the old chunker is not deduplicated against.
    const again = await call(a, 'ingest_text', input);
    expect(again.deduplicated).toBe(false);
    const queued = JSON.parse((await adminReindex('public-docs')).stdout);
    expect(queued.jobs.map((j: any) => j.source_id)).toEqual([first.source_id]);
    expect(await drain(again.job_id)).toMatchObject({ status: 'succeeded', deduplicated: false });
    const fresh = (
      await call(a, 'search', { query: '"teal q31 overlap marker"', mode: 'keyword' })
    ).results.find((r: any) => r.source_id === first.source_id);
    expect(fresh.version).toBe(2);
    expect(await drain(queued.jobs[0].job_id)).toMatchObject({
      status: 'succeeded',
      deduplicated: true,
    });
    const metadata = await call(a, 'get_source', { source_id: first.source_id });
    expect(metadata.current_version).toBe(2);
    expect(metadata.versions.map((v: any) => v.version).sort()).toEqual([1, 2]);
    expect((await call(a, 'fetch', { citation_id: fresh.citation_id })).passage).toBe(input.text);
  });
  it('re-embeds an unchanged URL refresh of a pre-prefix version, then deduplicates it', async () => {
    const urls = await import('../src/lib/server/url');
    const mock = vi.spyOn(urls, 'fetchUrl').mockResolvedValue({
      bytes: Buffer.from('The fictional cobalt refresh marker never changes.'),
      mediaType: 'text/plain',
      url: 'https://8.8.8.8/stable',
    });
    try {
      const first = await call(a, 'ingest_url', {
        collection: 'public-docs',
        url: 'https://8.8.8.8/stable',
        external_key: 'chunker-refresh',
      });
      await drain(first.job_id);
      await seedPrePrefixRows(first.source_id);
      const upgrade = await call(a, 'refresh_source', { source_id: first.source_id });
      expect(await drain(upgrade.job_id)).toMatchObject({
        status: 'succeeded',
        deduplicated: false,
      });
      const metadata = await call(a, 'get_source', { source_id: first.source_id });
      expect(metadata.current_version).toBe(2);
      expect(metadata.versions.find((v: any) => v.version === 2).chunker_version).toBe(
        CHUNKER_VERSION,
      );
      const repeat = await call(a, 'refresh_source', { source_id: first.source_id });
      expect(await drain(repeat.job_id)).toMatchObject({
        status: 'succeeded',
        deduplicated: true,
      });
      expect((await call(a, 'get_source', { source_id: first.source_id })).current_version).toBe(2);
    } finally {
      mock.mockRestore();
    }
  });
  it('backfills in committed batches, reporting and skipping a source it cannot queue', async () => {
    await pool.query("INSERT INTO collection(name) VALUES('backfill')");
    await pool.query(
      `INSERT INTO "grant" SELECT $1,id,'write' FROM collection WHERE name='backfill'`,
      [a.id],
    );
    const ids: string[] = [];
    for (const key of ['backfill-a', 'backfill-b', 'backfill-c']) {
      const receipt = await call(a, 'ingest_text', {
        collection: 'backfill',
        title: key,
        external_key: key,
        format: 'text',
        text: `Synthetic ${key} pewter lantern.`,
      });
      await drain(receipt.job_id);
      await pool.query('UPDATE source_version SET chunker_version=$2 WHERE source_id=$1', [
        receipt.source_id,
        OLD_CHUNKER,
      ]);
      ids.push(receipt.source_id);
    }
    // The backfill walks sources in the database's id order.
    ids.splice(
      0,
      3,
      ...(await pool.query('SELECT id FROM source WHERE id=ANY($1) ORDER BY id', [ids])).rows.map(
        (r) => r.id,
      ),
    );
    await pool.query('DELETE FROM source_content WHERE source_id=$1', [ids[1]]);
    await expect(adminReindex('--batch', '0', 'backfill')).rejects.toMatchObject({ code: 1 });
    const failure = await adminReindex('--batch', '2', 'backfill').then(
      () => {
        throw new Error('expected a non-zero exit');
      },
      (e) => e,
    );
    expect(failure.code).toBe(1);
    expect(failure.stderr).toContain('1 source(s) could not be queued');
    const report = JSON.parse(failure.stdout);
    expect(report.batches).toBe(2);
    expect(report.failed).toEqual([{ source_id: ids[1], error: 'Stored content unavailable' }]);
    expect(report.jobs.map((j: any) => j.source_id)).toEqual([ids[0], ids[2]]);
    expect(report.queued).toBe(2);
    expect(
      (
        await pool.query(
          "SELECT source_id FROM job WHERE kind='reindex' AND status='queued' AND source_id=ANY($1) ORDER BY source_id",
          [ids],
        )
      ).rows.map((r) => r.source_id),
    ).toEqual([ids[0], ids[2]]);
    for (const job of report.jobs) expect((await drain(job.job_id)).status).toBe('succeeded');
    // Only the broken source is left; a rerun reports it again and queues nothing else.
    const rerun = await adminReindex('backfill').catch((e) => e);
    expect(rerun.code).toBe(1);
    expect(JSON.parse(rerun.stdout)).toMatchObject({ queued: 0, failed: [{ source_id: ids[1] }] });
    await call(a, 'delete_source', { source_id: ids[1] });
  });
  async function staleSources(collection: string, keys: string[]) {
    await pool.query('INSERT INTO collection(name) VALUES($1)', [collection]);
    await pool.query(`INSERT INTO "grant" SELECT $1,id,'write' FROM collection WHERE name=$2`, [
      a.id,
      collection,
    ]);
    const ids: string[] = [];
    for (const key of keys) {
      const receipt = await call(a, 'ingest_text', {
        collection,
        title: key,
        external_key: key,
        format: 'text',
        text: `Synthetic ${key} copper beacon.`,
      });
      await drain(receipt.job_id);
      await pool.query('UPDATE source_version SET chunker_version=$2 WHERE source_id=$1', [
        receipt.source_id,
        OLD_CHUNKER,
      ]);
      ids.push(receipt.source_id);
    }
    return (await pool.query('SELECT id FROM source WHERE id=ANY($1) ORDER BY id', [ids])).rows.map(
      (r) => r.id as string,
    );
  }
  const waitForLockWait = async () => {
    for (let i = 0; i < 200; i++) {
      const waiting = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database()",
      );
      if (waiting.rowCount) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('backfill never waited for the source lock');
  };
  it('does not queue a second reindex for a source another session queued while it waited', async () => {
    const { bulkReindexStale } = await import('../src/lib/server/admin');
    const [id] = await staleSources('backfill-race', ['race-a']);
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM source WHERE id=$1 FOR UPDATE', [id]);
      const run = bulkReindexStale('backfill-race');
      await waitForLockWait();
      const version = (await other.query('SELECT current_version FROM source WHERE id=$1', [id]))
        .rows[0].current_version;
      await other.query(
        `INSERT INTO job(id,source_id,kind,status,principal_id,payload,version)
         VALUES('job_race_other',$1,'reindex','queued',$2,'{}',$3)`,
        [id, a.id, version],
      );
      await other.query('COMMIT');
      const result = await run;
      expect(result).toMatchObject({ queued: 0, failed: [] });
      expect(result.aborted).toBeUndefined();
      expect(
        (
          await pool.query(
            "SELECT id FROM job WHERE source_id=$1 AND kind='reindex' AND status='queued'",
            [id],
          )
        ).rows.map((r) => r.id),
      ).toEqual(['job_race_other']);
    } finally {
      other.release();
      await pool.query("DELETE FROM job WHERE id='job_race_other'");
    }
  });
  it('retries a batch on a lock timeout, then stops with the committed progress reported', async () => {
    const { bulkReindexStale, BATCH_ATTEMPTS } = await import('../src/lib/server/admin');
    const ids = await staleSources('backfill-busy', ['busy-a', 'busy-b', 'busy-c']);
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM source WHERE id=$1 FOR UPDATE', [ids[1]]);
      const before = Date.now();
      const result = await bulkReindexStale('backfill-busy', { batch: 1, lockTimeoutMs: 150 });
      expect(Date.now() - before).toBeGreaterThanOrEqual(150 * BATCH_ATTEMPTS);
      expect(result.aborted).toMatch(/lock timeout/i);
      expect(result.jobs.map((j) => j.source_id)).toEqual([ids[0]]);
      expect(result.queued).toBe(1);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
    // The next run continues past the committed source.
    const rest = await bulkReindexStale('backfill-busy');
    expect(rest.jobs.map((j) => j.source_id)).toEqual([ids[1], ids[2]]);
  });

  it('batch-inserts multi-chunk documents with headings, embeddings and token vectors intact', async () => {
    const { chunkPages, embeddingText } = await import('../src/lib/server/chunker');
    const { embed, tokenCounter } = await import('../src/lib/server/embedder');
    const { encodeDocuments, tokenVersion } = await import('../src/lib/server/reranker');
    const preamble = 'Preamble without heading. '.repeat(35);
    const sections = Array.from(
      { length: 8 },
      (_, i) =>
        `\n\n# Section ${i}, "quoted" \\ path\n## Detail ${i}\n` +
        `Batch chunk body ${i} with unique marker bkbatch${i}. `.repeat(20),
    ).join('');
    const text = preamble + sections;
    const title = 'Batch Insert Verification';
    const receipt = await call(a, 'ingest_text', {
      collection: 'public-docs',
      title,
      format: 'markdown',
      external_key: 'batch-insert-verification',
      text,
    });
    expect((await drain(receipt.job_id)).status).toBe('succeeded');

    const expectedChunks = chunkPages([{ text, page: null }], 'markdown');
    expect(expectedChunks.length).toBeGreaterThanOrEqual(8);
    const countTokens = await tokenCounter();
    const expectedEmbeddings = await Promise.all(
      expectedChunks.map((c) => embed(embeddingText(title, c, countTokens))),
    );
    const expectedTokens = await encodeDocuments(expectedChunks.map((c) => c.text));

    const storedChunks = (
      await pool.query(
        `SELECT c.id, c.ordinal, c.text, c.heading_path, c.page, c.char_start, c.char_end,
                c.embedding::text AS embedding, t.version AS token_version, t.vectors
         FROM chunk c
         JOIN chunk_tokens t ON t.chunk_id = c.id
         WHERE c.source_id = $1 AND c.version = 1
         ORDER BY c.ordinal`,
        [receipt.source_id],
      )
    ).rows;
    expect(storedChunks).toHaveLength(expectedChunks.length);
    for (let i = 0; i < expectedChunks.length; i++) {
      const row = storedChunks[i];
      const expected = expectedChunks[i];
      expect(row.ordinal).toBe(expected.ordinal);
      expect(row.text).toBe(expected.text);
      expect(row.heading_path).toEqual(expected.heading_path);
      expect(row.page).toBe(expected.page);
      expect(row.char_start).toBe(expected.char_start);
      expect(row.char_end).toBe(expected.char_end);
      expect(row.token_version).toBe(tokenVersion());
      expect(Buffer.compare(row.vectors as Buffer, expectedTokens[i])).toBe(0);
      const parsedVec = JSON.parse(row.embedding as string) as number[];
      expect(parsedVec).toHaveLength(expectedEmbeddings[i].length);
      for (let k = 0; k < parsedVec.length; k++) {
        expect(parsedVec[k]).toBeCloseTo(expectedEmbeddings[i][k], 5);
      }
    }
    const found = await call(a, 'search', {
      query: 'bkbatch7',
      collections: ['public-docs'],
    });
    expect(found.results.some((r: { source_id: string }) => r.source_id === receipt.source_id)).toBe(
      true,
    );
  });
});
