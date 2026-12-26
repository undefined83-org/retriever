import { describe, it, expect, vi } from 'vitest';

const created: unknown[] = [];
const ortSessions: unknown[] = [];
vi.mock('node:os', async (orig) => ({
  ...(await orig<typeof import('node:os')>()),
  availableParallelism: () => 1,
}));
vi.mock('@huggingface/transformers', () => ({
  env: {},
  AutoTokenizer: {
    from_pretrained: vi.fn(async () => ({
      convert_tokens_to_ids: () => [1],
      encode: () => [2, 3],
    })),
  },
  pipeline: vi.fn(async (_task: string, _model: string, options: unknown) => {
    created.push(options);
    return async () => ({ data: new Float32Array(384) });
  }),
}));
vi.mock('onnxruntime-node', () => ({
  Tensor: class {
    constructor(
      public type: string,
      public data: BigInt64Array,
      public dims: number[],
    ) {}
  },
  InferenceSession: {
    create: vi.fn(async (_file: string, options: unknown) => {
      ortSessions.push(options);
      return {
        outputNames: ['out'],
        run: async () => ({
          out: { dims: [1, 5, 96], data: new Float32Array(5 * 96).fill(0.1) },
        }),
      };
    }),
  },
}));

describe('embedder and reranker ONNX session options (retriever#10)', () => {
  const expectedSpinning = {
    session: {
      intra_op: { allow_spinning: '0' },
      inter_op: { allow_spinning: '0' },
    },
  };

  it('sizes ONNX threads from the container CPU limit and disables thread spinning', async () => {
    const { embed, sessionOptions } = await import('../src/lib/server/embedder');
    const { encodeDocumentsHere } = await import('../src/lib/server/reranker');
    expect(sessionOptions()).toEqual({
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      extra: expectedSpinning,
    });
    const prev = process.env.EMBEDDER;
    delete process.env.EMBEDDER;
    try {
      await embed('a passage');
      await encodeDocumentsHere(['a passage']);
    } finally {
      if (prev !== undefined) process.env.EMBEDDER = prev;
    }
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      session_options: {
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
        extra: expectedSpinning,
      },
    });
    expect(ortSessions).toHaveLength(1);
    expect(ortSessions[0]).toMatchObject({
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      executionMode: 'sequential',
      extra: expectedSpinning,
    });
  });
});
