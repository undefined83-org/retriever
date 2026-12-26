import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { it, expect, afterAll } from 'vitest';
import { requireTestDatabase } from './database';
const database = requireTestDatabase();
const { pool } = await import('../src/lib/server/db');
const { migrate } = await import('../src/lib/server/migrations');
const { embed, modelName } = await import('../src/lib/server/embedder');
const { EMBEDDING_VERSION, CHUNKER_VERSION } = await import('../src/lib/server/config');
const { search } = await import('../src/lib/server/search');
const { hashToken, newToken } = await import('../src/lib/server/auth');
afterAll(() => pool.end());
(database ? it : it.skip)(
  'HNSW returns 50 granted candidates at 1% share in a 60k mixed-tenant index',
  async () => {
    await migrate();
    await pool.query('TRUNCATE principal,collection CASCADE');
    const token = newToken(),
      p = (
        await pool.query(
          "INSERT INTO principal(name,token_sha256) VALUES('hnsw-small-share',$1) RETURNING id",
          [hashToken(token)],
        )
      ).rows[0];
    const own = (await pool.query("INSERT INTO collection(name) VALUES('hnsw-own') RETURNING id"))
      .rows[0];
    const foreign = (
      await pool.query("INSERT INTO collection(name) VALUES('hnsw-foreign') RETURNING id")
    ).rows[0];
    await pool.query('INSERT INTO "grant" VALUES($1,$2,\'read\')', [p.id, own.id]);
    for (const [source, collection] of [
      ['src_hnsw_own', own.id],
      ['src_hnsw_foreign', foreign.id],
    ]) {
      await pool.query(
        "INSERT INTO source(id,collection_id,kind,title,origin,current_version) VALUES($1,$2,'text',$1,$1,1)",
        [source, collection],
      );
      await pool.query(
        "INSERT INTO source_version(source_id,version,content_sha256,bytes,parser,parser_version,chunker_version,embedding_model,embedding_version,status) VALUES($1,1,'synthetic',10,'test','1',$2,$3,$4,'ready')",
        [source, CHUNKER_VERSION, modelName(), EMBEDDING_VERSION],
      );
    }
    // Distinct deterministic perturbations of a real model vector isolate the ANN
    // candidate/filter interaction from semantic quality and duplicate-vector ties.
    const vector = await embed('The fictional neutron relay waits for its copper beacon.', true);
    const db = await pool.connect();
    const previous = process.env.SEMANTIC_FLOOR;
    try {
      await db.query('SET statement_timeout=240000');
      await db.query('SET maintenance_work_mem=256000');
      await db.query('SET max_parallel_maintenance_workers=0');
      await db.query('DROP INDEX IF EXISTS chunk_embedding');
      await db.query(
        `INSERT INTO chunk(source_id,version,ordinal,text,char_start,char_end,embedding)
   SELECT CASE WHEN i%100=0 THEN 'src_hnsw_own' ELSE 'src_hnsw_foreign' END,1,i,'Synthetic neutron relay passage.',0,31,
   $1::vector + ARRAY(SELECT (sin(i*0.83+d*0.37)*0.02)::real FROM generate_series(1,384) AS d)::vector FROM generate_series(1,60000) AS i`,
        [JSON.stringify(vector)],
      );
      await db.query(
        'CREATE INDEX chunk_embedding ON chunk USING hnsw(embedding vector_cosine_ops)',
      );
      await db.query('ANALYZE chunk');
      await db.query('ANALYZE source');
      await db.query('ANALYZE source_version');
      await db.query('ANALYZE collection');
      await db.query('ANALYZE "grant"');
      process.env.SEMANTIC_FLOOR = '-1';
      const principal = { id: p.id, name: 'hnsw-small-share', token };
      const input = {
        query: 'The fictional neutron relay waits for its copper beacon.',
        mode: 'semantic' as const,
        collections: ['hnsw-own'],
        top_k: 50,
      };
      const scans: { path: string; candidates: number }[] = [];
      let plan: unknown;
      const result = await search(principal, input, {
        // Only pin the planner, never set HNSW scan parameters here. This is
        // transaction-local and restricted to this diagnostic call, not production.
        beforeScan: async (connection) => {
          await connection.query('SET LOCAL enable_seqscan=off');
        },
        afterScan: async (event, connection) => {
          scans.push({ path: event.path, candidates: event.candidates });
          if (event.path === 'iterative') {
            plan = (
              await connection.query('EXPLAIN (ANALYZE,FORMAT JSON) ' + event.sql, event.args)
            ).rows[0]['QUERY PLAN'];
            expect(JSON.stringify(plan)).toContain('chunk_embedding');
          }
        },
      });
      // Assert the SERVICE leg itself supplies 50, without fallback rescue.
      expect(scans, 'service iterative leg alone must supply all 50 candidates').toEqual([
        { path: 'iterative', candidates: 50 },
      ]);
      expect(result.results).toHaveLength(50);
      expect(result.results.every((r) => r.source_id === 'src_hnsw_own')).toBe(true);

      // Independently exhaust ANN's finite budget. The exact fallback must repair
      // the actual service result even when its normal iterative settings exist.
      const exhausted: { path: string; candidates: number }[] = [];
      const repaired = await search(principal, input, {
        beforeScan: async (connection) => {
          await connection.query('SET LOCAL enable_seqscan=off');
          await connection.query('SET LOCAL hnsw.max_scan_tuples=1');
          expect(
            (
              await connection.query(
                "SELECT current_setting('hnsw.iterative_scan') AS scan, current_setting('hnsw.ef_search') AS ef",
              )
            ).rows[0],
          ).toEqual({ scan: 'strict_order', ef: '200' });
        },
        afterScan: async (event) => {
          exhausted.push({ path: event.path, candidates: event.candidates });
        },
      });
      expect(exhausted[0].path).toBe('iterative');
      expect(exhausted[0].candidates).toBeLessThan(50);
      expect(exhausted[1], 'finite-budget service fallback must execute').toEqual({
        path: 'exact',
        candidates: 50,
      });
      expect(repaired.results).toHaveLength(50);

      // Measure the small-visible-set case against the same 60k foreign fixture.
      await db.query("INSERT INTO collection(name) VALUES('hnsw-tiny')");
      await db.query(`INSERT INTO source(id,collection_id,kind,title,origin,current_version)
        SELECT 'src_hnsw_tiny',id,'text','tiny','tiny',1 FROM collection WHERE name='hnsw-tiny'`);
      await db.query(`INSERT INTO source_version SELECT 'src_hnsw_tiny',version,content_sha256,bytes,fetched_at,parser,parser_version,chunker_version,embedding_model,embedding_version,status,error
        FROM source_version WHERE source_id='src_hnsw_own'`);
      await db.query(`INSERT INTO chunk(source_id,version,ordinal,text,char_start,char_end,embedding)
        SELECT 'src_hnsw_tiny',1,ordinal,text,char_start,char_end,embedding FROM chunk WHERE source_id='src_hnsw_own' LIMIT 24`);
      await db.query(
        `INSERT INTO "grant" SELECT $1,id,'read' FROM collection WHERE name='hnsw-tiny'`,
        [p.id],
      );
      await db.query('ANALYZE source');
      await db.query('ANALYZE source_version');
      const timings: number[] = [];
      let tinyPath = '';
      for (let i = 0; i < 52; i++) {
        const start = performance.now();
        const tiny = await search(
          principal,
          { ...input, collections: ['hnsw-tiny'] },
          {
            afterScan: async (event) => {
              tinyPath = event.path;
            },
          },
        );
        expect(tiny.results).toHaveLength(24);
        if (i >= 2) timings.push(performance.now() - start);
      }
      expect(tinyPath).toBe('small-exact');
      timings.sort((a, b) => a - b);
      const latency = {
        runs: timings.length,
        visible_chunks: 24,
        path: tinyPath,
        p50_ms: timings[24],
        p95_ms: timings[47],
      };
      const evidence = {
        rows: 60000,
        readable_share: 0.01,
        service_scans: scans,
        exhausted_scans: exhausted,
        small_set_latency: latency,
        plan,
      };
      if (process.env.RETRIEVER_TEST_ARTIFACTS)
        await writeFile(
          path.join(process.env.RETRIEVER_TEST_ARTIFACTS, 'hnsw-plan.json'),
          JSON.stringify(evidence, null, 2),
        );
      console.log(
        'HNSW service evidence: ' +
          JSON.stringify({
            ...evidence,
            plan: 'chunk_embedding exercised (full plan in artifact)',
          }),
      );
    } finally {
      await db.query('ROLLBACK');
      await db.query('RESET statement_timeout');
      await db.query('RESET maintenance_work_mem');
      await db.query('RESET max_parallel_maintenance_workers');
      db.release();
      if (previous === undefined) delete process.env.SEMANTIC_FLOOR;
      else process.env.SEMANTIC_FLOOR = previous;
      await pool.query('TRUNCATE principal,collection CASCADE');
      await pool.query(
        'CREATE INDEX IF NOT EXISTS chunk_embedding ON chunk USING hnsw(embedding vector_cosine_ops)',
      );
    }
  },
  240000,
);
