import { afterAll, expect, it, vi } from 'vitest';
import { requireTestDatabase } from './database';

const database = requireTestDatabase();
const { pool } = await import('../src/lib/server/db');
const { migrate } = await import('../src/lib/server/migrations');
const { embed, modelName } = await import('../src/lib/server/embedder');
const { CHUNKER_VERSION, EMBEDDING_VERSION } = await import('../src/lib/server/config');
const { search } = await import('../src/lib/server/search');
const { hashToken, newToken } = await import('../src/lib/server/auth');
afterAll(() => pool.end());

(database ? it : it.skip)('limits weak search responses for default and explicit result counts', async () => {
  vi.stubEnv('EMBEDDER', 'hash');
  vi.stubEnv('SEMANTIC_FLOOR', '0.71');
  vi.stubEnv('KEYWORD_FLOOR', undefined);
  try {
    await migrate();
    await pool.query('TRUNCATE principal,collection CASCADE');
    const token = newToken();
    const name = 'search-abstention';
    const { rows: [principal] } = await pool.query<{ id: string }>(
      'INSERT INTO principal(name,token_sha256) VALUES($1,$2) RETURNING id', [name, hashToken(token)],
    );
    const { rows: [collection] } = await pool.query<{ id: string }>(
      'INSERT INTO collection(name) VALUES($1) RETURNING id', [name],
    );
    await pool.query(`INSERT INTO "grant" VALUES($1,$2,'read')`, [principal.id, collection.id]);
    await pool.query(
      "INSERT INTO source(id,collection_id,kind,title,origin,current_version) VALUES('src_abstention',$1,'text','Relay','test',1)",
      [collection.id],
    );
    await pool.query(
      `INSERT INTO source_version
         (source_id,version,content_sha256,bytes,parser,parser_version,chunker_version,embedding_model,embedding_version,status)
       VALUES('src_abstention',1,'synthetic',10,'test','1',$1,$2,$3,'ready')`,
      [CHUNKER_VERSION, modelName(), EMBEDDING_VERSION],
    );

    const query = 'violet latch';
    const queryVector = await embed(query, true);
    const orthogonal = queryVector.map((_, i) => i === queryVector.indexOf(0) ? 1 : 0);
    const passage = 'Violet ' + 'copper '.repeat(20) + 'latch';
    await pool.query(
      `INSERT INTO chunk(source_id,version,ordinal,page,text,char_start,char_end,embedding)
       SELECT 'src_abstention',1,i,i,$1,0,length($1),$2::vector FROM generate_series(1,6) AS i`,
      [passage, JSON.stringify(orthogonal)],
    );

    const reader = { id: principal.id, name, token };
    const input = { query, collections: [name], rerank: false };
    const defaults = await search(reader, input);
    const explicit = await search(reader, { ...input, top_k: 20 });
    for (const result of [defaults, explicit]) {
      expect(result).toMatchObject({ no_match: false, low_confidence: true, omitted_count: 3 });
      expect(result.results).toHaveLength(3);
      expect(result.results.every((hit) =>
        hit.low_confidence && hit.scores.keyword > 0 && hit.scores.keyword <= 0.01,
      )).toBe(true);
    }
    expect(explicit.results.map((r) => r.citation_id)).toEqual(defaults.results.map((r) => r.citation_id));
    expect(await search(reader, { ...input, top_k: 1 })).toMatchObject({ results: [explicit.results[0]] });
    expect(await search(reader, { ...input, confident_only: true })).toMatchObject({ no_match: true, results: [] });

    await pool.query("UPDATE chunk SET text='Violet latch' WHERE source_id='src_abstention'");
    const lexical = await search(reader, { ...input, top_k: 20 });
    expect(lexical.results).toHaveLength(3);
    expect(lexical.results.every((hit) => !hit.low_confidence)).toBe(true);

    await pool.query("UPDATE chunk SET embedding=$1::vector WHERE source_id='src_abstention'", [JSON.stringify(queryVector)]);
    const confident = await search(reader, { ...input, top_k: 20 });
    expect(confident.results).toHaveLength(6);
    expect(confident.low_confidence).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});
