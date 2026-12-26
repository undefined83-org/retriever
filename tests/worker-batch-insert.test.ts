import type { PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import type { Chunk } from '../src/lib/server/chunker';
import { insertChunks } from '../src/lib/server/worker';

type Recorded = { sql: string; params: unknown[] };

function makeChunk(ordinal: number): Chunk {
  return {
    ordinal,
    text: `Chunk body ${ordinal}`,
    heading_path: ordinal === 0 ? [] : ['Top, "quoted" \\ section', `Part ${ordinal}`],
    page: ordinal % 2 === 0 ? ordinal + 1 : null,
    char_start: ordinal * 100,
    char_end: ordinal * 100 + 50,
  };
}

function fakeClient(reverseReturning = false) {
  const queries: Recorded[] = [];
  let nextId = 1000n;
  const db = {
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (sql.includes('INSERT INTO chunk(')) {
        const ordinals = params[2] as number[];
        const rows = ordinals.map((ordinal) => ({ id: String(nextId++), ordinal }));
        return { rows: reverseReturning ? [...rows].reverse() : rows };
      }
      return { rows: [] };
    },
  } as unknown as PoolClient;
  return { db, queries };
}

describe('worker batch chunk inserts', () => {
  it('inserts 200 chunks and token rows in 2 UNNEST queries instead of 400 per-chunk inserts', async () => {
    const chunks = Array.from({ length: 200 }, (_, i) => makeChunk(i));
    const embeddings = chunks.map((_, i) => [i / 200, 1 - i / 200]);
    const tokens = chunks.map((_, i) => Buffer.from([i & 0xff, (i + 1) & 0xff]));
    const { db, queries } = fakeClient();

    await insertChunks(db, 'src_batch', 3, chunks, embeddings, tokens);

    expect(queries).toHaveLength(2);
    expect(queries[0].sql).toContain('unnest(');
    expect(queries[0].sql).toContain('jsonb_array_elements_text');
    expect(queries[0].params[0]).toBe('src_batch');
    expect(queries[0].params[1]).toBe(3);
    expect((queries[0].params[2] as number[]).length).toBe(200);
    expect(queries[0].params[4]).toEqual(chunks.map((c) => JSON.stringify(c.heading_path)));
    expect(queries[0].params[5]).toEqual(chunks.map((c) => c.page));
    expect(queries[0].params[8]).toEqual(embeddings.map((e) => JSON.stringify(e)));

    expect(queries[1].sql).toContain('INSERT INTO chunk_tokens');
    expect(queries[1].sql).toContain('unnest(');
    expect((queries[1].params[1] as string[]).length).toBe(200);
    expect(queries[1].params[2]).toEqual(tokens);
  });

  it('aligns chunk_tokens to chunk_id by ordinal even if RETURNING order differs and respects batchSize', async () => {
    const chunks = Array.from({ length: 5 }, (_, i) => makeChunk(i));
    const embeddings = chunks.map((_, i) => [i, i + 1]);
    const tokens = chunks.map((_, i) => Buffer.from([10 + i, 20 + i]));
    const { db, queries } = fakeClient(true);

    await insertChunks(db, 'src_split', 1, chunks, embeddings, tokens, 2);

    expect(queries).toHaveLength(6); // 3 batches (2, 2, 1) x 2 inserts
    // Batch 0 returned ordinals [1, 0] with ids ['1001', '1000']
    expect(queries[1].params[1]).toEqual(['1001', '1000']);
    expect(queries[1].params[2]).toEqual([tokens[1], tokens[0]]);
    // Batch 1 returned ordinals [3, 2] with ids ['1003', '1002']
    expect(queries[3].params[1]).toEqual(['1003', '1002']);
    expect(queries[3].params[2]).toEqual([tokens[3], tokens[2]]);
    // Batch 2 returned ordinal [4] with id ['1004']
    expect(queries[5].params[1]).toEqual(['1004']);
    expect(queries[5].params[2]).toEqual([tokens[4]]);
  });
});
