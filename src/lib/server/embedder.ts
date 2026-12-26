import { createHash } from 'node:crypto';
import { AutoTokenizer, env, pipeline } from '@huggingface/transformers';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { MODEL, MODEL_REVISION, config } from './config';
let extractor: ReturnType<typeof pipeline<'feature-extraction'>> | undefined;
let tokenizer: ReturnType<typeof AutoTokenizer.from_pretrained> | undefined;
export function configureModels() {
  env.localModelPath = path.resolve(config().MODELS_DIR);
  env.cacheDir = '/tmp/retriever-transformers-cache';
  env.allowRemoteModels = config().NODE_ENV !== 'production';
  env.allowLocalModels = true;
}
/**
 * ONNX Runtime sizes its thread pool from the host's cores, not the container's CPU limit. On a
 * 6-core node with a 1-CPU limit the ctx-v2 backfill got the pod throttled in 84% of CFS periods,
 * so /healthz and pool connects timed out mid-reindex (retriever#10). availableParallelism()
 * honours the cgroup limit. ONNX_THREADS overrides it (offline evals: 1 = the pod's CPU limit).
 * Spinning is off so idle worker threads do not burn CPU between requests (infra/llm-firewall).
 */
export function sessionOptions() {
  const threads = config().ONNX_THREADS ?? availableParallelism();
  return {
    intraOpNumThreads: Math.max(1, threads),
    interOpNumThreads: 1,
    extra: {
      session: {
        intra_op: { allow_spinning: '0' },
        inter_op: { allow_spinning: '0' },
      },
    },
  };
}
export function modelName() {
  return config().EMBEDDER === 'hash' ? 'test-only/hash-384' : MODEL;
}
function hashEmbedding(text: string) {
  const vector = new Array<number>(384).fill(0);
  for (const word of text.toLowerCase().match(/\w+/g) ?? []) {
    const hash = createHash('sha256').update(word).digest();
    vector[hash.readUInt16BE() % 384] += hash[2] % 2 ? 1 : -1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((x) => x / norm);
}
export async function embed(text: string, query = false): Promise<number[]> {
  if (config().EMBEDDER === 'hash') {
    if (config().NODE_ENV !== 'test')
      throw new Error('Hash embedder is allowed only in unit tests');
    return hashEmbedding(text);
  }
  configureModels();
  extractor ??= pipeline('feature-extraction', MODEL, {
    dtype: 'q8',
    device: 'cpu',
    revision: MODEL_REVISION,
    session_options: sessionOptions(),
  }).catch((e) => {
    extractor = undefined;
    throw e;
  });
  const model = await extractor;
  const output = await model(
    query ? 'Represent this sentence for searching relevant passages: ' + text : text,
    { pooling: 'cls', normalize: true },
  );
  return Array.from(output.data as Float32Array);
}
export async function warmEmbedder() {
  await embed('Retriever readiness');
}
/**
 * Counts tokens the way the embedder sees them: the pinned model's own tokenizer, without the
 * [CLS]/[SEP] specials. The hash test embedder has no tokenizer and counts words and symbols.
 */
export async function tokenCounter(): Promise<(text: string) => number> {
  if (config().EMBEDDER === 'hash') {
    if (config().NODE_ENV !== 'test')
      throw new Error('Hash embedder is allowed only in unit tests');
    return (text) => text.match(/\w+|[^\w\s]/gu)?.length ?? 0;
  }
  configureModels();
  tokenizer ??= AutoTokenizer.from_pretrained(MODEL, { revision: MODEL_REVISION }).catch((e) => {
    tokenizer = undefined;
    throw e;
  });
  const loaded = await tokenizer;
  return (text) => loaded.encode(text, { add_special_tokens: false }).length;
}
