import { setImmediate } from 'node:timers/promises';
import { AutoTokenizer, pipeline } from '@huggingface/transformers';
import { InferenceSession } from 'onnxruntime-node';
import { afterEach, expect, it, vi } from 'vitest';
import { MODEL } from '../src/lib/server/config';
import { RERANK_MODEL } from '../src/lib/server/reranker';
import { search } from '../src/lib/server/search';

vi.mock('@huggingface/transformers', () => ({
  env: {},
  AutoTokenizer: {
    from_pretrained: vi.fn(async () => ({
      convert_tokens_to_ids: () => [1],
      encode: () => [2, 3],
    })),
  },
  pipeline: vi.fn(async () => {
    await setImmediate();
    return async () => ({ data: new Float32Array(384) });
  }),
}));

vi.mock('onnxruntime-node', () => ({
  Tensor: class {},
  InferenceSession: {
    create: vi.fn(async () => {
      await setImmediate();
      return {
        outputNames: ['out'],
        run: async () => ({
          out: { dims: [1, 32, 96], data: new Float32Array(32 * 96).fill(0.1) },
        }),
      };
    }),
  },
}));

vi.mock('../src/lib/server/db', () => ({
  pool: {
    query: vi.fn(async (sql: string) => ({
      rows: sql.includes('FROM chunk_tokens')
        ? [{ id: '1', vectors: Buffer.alloc(96, 13) }]
        : [{ id: 'collection', name: 'notes' }],
    })),
  },
  transaction: async (
    fn: (db: { query: (sql: string) => Promise<{ rows: unknown[] }> }) => Promise<unknown>,
  ) =>
    fn({
      async query(sql) {
        if (sql.startsWith('SET')) return { rows: [] };
        if (sql.startsWith('SELECT count')) return { rows: [{ n: 1 }] };
        return {
          rows: [
            {
              id: '1',
              leg: 'semantic',
              source_id: 'source',
              version: 1,
              ordinal: 0,
              text: 'Copper gate notes',
              semantic: 0.9,
              keyword: 0,
              fetched_at: new Date(0),
              source_updated_at: new Date(0),
            },
          ],
        };
      },
    }),
}));

afterEach(() => vi.unstubAllEnvs());

it('shares one load of each local model across concurrent fallback searches', async () => {
  vi.stubEnv('SEARCH_BACKEND', 'openrouter');
  vi.stubEnv('OPENROUTER_API_KEY', undefined);
  vi.stubEnv('EMBEDDER', undefined);
  expect(pipeline).not.toHaveBeenCalled();
  expect(AutoTokenizer.from_pretrained).not.toHaveBeenCalled();
  expect(InferenceSession.create).not.toHaveBeenCalled();

  const principal = { id: 'principal', name: 'reader', token: 'test-token' };
  // Distinct queries cannot share the reranker's cached query encoding.
  const results = await Promise.all([
    search(principal, { query: 'copper gate' }),
    search(principal, { query: 'brass latch' }),
  ]);

  for (const result of results) {
    expect(result.index).toMatchObject({ embedding_model: MODEL, reranker: RERANK_MODEL });
    expect(result.results).toHaveLength(1);
  }
  expect(pipeline).toHaveBeenCalledOnce();
  expect(AutoTokenizer.from_pretrained).toHaveBeenCalledOnce();
  expect(InferenceSession.create).toHaveBeenCalledOnce();
});
