// Late-interaction rerank (retriever#10), on by default. Ingest stores every chunk's token vectors
// (ColBERT: one 96-dim vector per token, int8); a search encodes the question once and scores its
// best RERANK.candidates chunks by MaxSim, then fuses that order with the hybrid order by RRF. On
// the 213-question golden set (CLAUDE.md, Rerank) this raised R@1 from 70.9% to 73.7% and MRR from
// 0.818 to 0.835 at the same R@5 (97.2%), for 12 ms per search on one M3 Pro thread. The
// cross-encoder it replaced (jina-reranker-v1-turbo-en) took 916 ms there and 4.7 s on the pod.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { AutoTokenizer, env } from '@huggingface/transformers';
import { LRUCache } from 'lru-cache';
import * as ort from 'onnxruntime-node';
import { config } from './config';
import { configureModels, sessionOptions } from './embedder';

export const RERANK_MODEL = 'answerdotai/answerai-colbert-small-v1';
export const RERANK_MODEL_REVISION = '934fa8bb4ce2284f4c2baa232d81aca4d076fa5e';
/** The repo-root ONNX file includes the 384→96 projection; the onnx/ exports stop before it. */
const ONNX_FILE = 'model_int8.onnx';
export const RERANK_FILES = [
  'config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'special_tokens_map.json',
  ONNX_FILE,
];
/**
 * Chunks scored per search (10 kept R@5; fusing 20 lost 2 points of it), vector size, the query
 * length (padded with [MASK], ColBERT query augmentation) and document length the model was trained
 * with, and the query encodings kept, so an adaptive search followed by one with top_k encodes once.
 */
export const RERANK = { candidates: 20, dim: 96, queryLength: 32, docLength: 300, cached: 64 };
/** What stored token vectors were made with; rows of any other version are recomputed. */
export const TOKEN_VERSION = `${RERANK_MODEL}@934fa8bb-int8-q32-d300-v1`;
export function tokenVersion() {
  return config().EMBEDDER === 'hash' ? 'test-only/hash-tokens-v1' : TOKEN_VERSION;
}

const PUNCTUATION = [...'!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'];
type Loaded = {
  session: ort.InferenceSession;
  encode: (text: string) => number[];
  ids: { cls: number; sep: number; mask: number; query: number; doc: number };
  skip: Set<number>;
};
let loading: Promise<Loaded> | undefined;
function load() {
  configureModels();
  loading ??= (async () => {
    const tokenizer = await AutoTokenizer.from_pretrained(RERANK_MODEL, {
      revision: RERANK_MODEL_REVISION,
    });
    const file = path.join(env.localModelPath, RERANK_MODEL, ONNX_FILE);
    const session = await ort.InferenceSession.create(file, {
      ...sessionOptions(),
      executionMode: 'sequential',
    });
    // [unused0]/[unused1] are plain vocabulary entries that encode() would split.
    const vocab = (t: string) => {
      const id = tokenizer.convert_tokens_to_ids([t])[0];
      if (typeof id !== 'number') throw new Error(`${t} is not in the rerank vocabulary`);
      return id;
    };
    const encode = (text: string) => tokenizer.encode(text, { add_special_tokens: false });
    const skip = new Set(
      PUNCTUATION.map((c) => encode(c))
        .filter((x) => x.length === 1)
        .map((x) => x[0]),
    );
    return {
      session,
      encode,
      skip,
      ids: {
        cls: vocab('[CLS]'),
        sep: vocab('[SEP]'),
        mask: vocab('[MASK]'),
        query: vocab('[unused0]'),
        doc: vocab('[unused1]'),
      },
    };
  })().catch((e) => {
    loading = undefined;
    throw e;
  });
  return loading;
}

/** L2-normalised token vectors of each row; `attend` masks attention, `keep` picks positions. */
async function run(
  m: Loaded,
  rows: number[][],
  attend: (row: number[], i: number) => boolean,
  keep: (row: number[], i: number) => boolean,
): Promise<Float32Array[][]> {
  const len = Math.max(...rows.map((r) => r.length));
  const ids = new BigInt64Array(rows.length * len);
  const mask = new BigInt64Array(rows.length * len);
  rows.forEach((r, ri) =>
    r.forEach((t, i) => {
      ids[ri * len + i] = BigInt(t);
      mask[ri * len + i] = attend(r, i) ? 1n : 0n;
    }),
  );
  const dims = [rows.length, len];
  const out = await m.session.run({
    input_ids: new ort.Tensor('int64', ids, dims),
    attention_mask: new ort.Tensor('int64', mask, dims),
    token_type_ids: new ort.Tensor('int64', new BigInt64Array(ids.length), dims),
  });
  const t = out[m.session.outputNames[0]];
  const d = Number(t.dims[2]);
  if (d !== RERANK.dim) throw new Error(`Rerank model returned ${d} dims, expected ${RERANK.dim}`);
  const data = t.data as Float32Array;
  return rows.map((r, ri) => {
    const vs: Float32Array[] = [];
    for (let i = 0; i < r.length; i++) {
      if (!keep(r, i)) continue;
      const v = data.slice((ri * len + i) * d, (ri * len + i + 1) * d);
      let n = 0;
      for (const x of v) n += x * x;
      n = Math.sqrt(n) || 1;
      for (let k = 0; k < d; k++) v[k] /= n;
      if (!v.every(Number.isFinite)) throw new Error('Rerank model returned a non-finite vector');
      vs.push(v);
    }
    return vs;
  });
}

/** Unit tests under EMBEDDER=hash only: one deterministic vector per word, model-free. */
function hashVectors(text: string, limit: number) {
  return (text.toLowerCase().match(/\w+/g) ?? []).slice(0, limit).map((w) => {
    const h = createHash('sha256').update(w).digest();
    const v = new Float32Array(RERANK.dim);
    for (let k = 0; k < RERANK.dim; k++) v[k] = h[k % h.length] - 127.5 + (k >= h.length ? 1 : 0);
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  });
}
function hashOnly() {
  if (config().NODE_ENV !== 'test') throw new Error('Hash reranker is allowed only in unit tests');
}

/** int8 storage: each component × 127, rounded (golden set: one question's rank moved, R@5 kept). */
function pack(vs: Float32Array[]) {
  const b = Buffer.alloc(vs.length * RERANK.dim);
  vs.forEach((v, i) =>
    v.forEach((x, k) =>
      b.writeInt8(Math.max(-127, Math.min(127, Math.round(x * 127))), i * RERANK.dim + k),
    ),
  );
  return b;
}

/**
 * Token vectors to store for each chunk text: [CLS] [unused1] text [SEP], cut to the document
 * length, punctuation dropped. One chunk per model run, so the stored bytes do not depend on which
 * chunks were encoded together (batch shapes change the float rounding). Runs in token-worker.ts.
 */
export async function encodeDocumentsHere(texts: string[]): Promise<Buffer[]> {
  const m = await load();
  const out: Buffer[] = [];
  for (const t of texts) {
    const row = [m.ids.cls, m.ids.doc, ...m.encode(t).slice(0, RERANK.docLength - 3), m.ids.sep];
    const [vs] = await run(
      m,
      [row],
      () => true,
      (r, j) => !m.skip.has(r[j]),
    );
    out.push(pack(vs));
  }
  return out;
}

let thread: Worker | undefined;
let nextId = 0;
const pending = new Map<number, { resolve: (v: Buffer[]) => void; reject: (e: Error) => void }>();
function tokenThread() {
  if (thread) return thread;
  // ONNX runs block their thread for up to a second on the pod, so ingest and backfill encode in
  // their own thread and HTTP requests keep the event loop (the parser-worker.ts arrangement).
  const production = config().NODE_ENV === 'production';
  const entry = path.resolve(
    production ? 'build/scripts/token-worker.js' : 'src/lib/server/token-worker.ts',
  );
  const t = production
    ? new Worker(pathToFileURL(entry))
    : new Worker(
        `import('tsx/esm/api').then(({tsImport})=>tsImport(${JSON.stringify(pathToFileURL(entry).href)},${JSON.stringify(import.meta.url)}))`,
        { eval: true },
      );
  t.unref();
  const fail = (error: Error) => {
    if (thread === t) thread = undefined;
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };
  t.on('message', (msg: { id: number; vectors?: Uint8Array[]; error?: string }) => {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (!pending.size) t.unref();
    if (msg.error !== undefined) p.reject(new Error(msg.error));
    else p.resolve(msg.vectors!.map((v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength)));
  });
  t.on('error', fail);
  t.on('exit', (code) => fail(new Error(`Rerank token thread exited (${code})`)));
  return (thread = t);
}

/** Stored token vectors for each chunk text (encodeDocumentsHere), computed in the token thread. */
export async function encodeDocuments(texts: string[]): Promise<Buffer[]> {
  if (config().EMBEDDER === 'hash') {
    hashOnly();
    return texts.map((t) => pack(hashVectors(t, RERANK.docLength - 3)));
  }
  if (!texts.length) return [];
  const t = tokenThread();
  const id = nextId++;
  const result = new Promise<Buffer[]>((resolve, reject) => pending.set(id, { resolve, reject }));
  t.ref();
  t.postMessage({ id, texts });
  return result;
}

let encodings = 0;
/** Query encodings run since start, cache hits and shared in-flight results excluded (tests). */
export function queryEncodings() {
  return encodings;
}
async function encodeQuery(query: string): Promise<Float32Array[]> {
  if (config().EMBEDDER === 'hash') {
    hashOnly();
    encodings++;
    return hashVectors(query, RERANK.queryLength);
  }
  const m = await load();
  const row = [
    m.ids.cls,
    m.ids.query,
    ...m.encode(query).slice(0, RERANK.queryLength - 3),
    m.ids.sep,
  ];
  const real = row.length;
  while (row.length < RERANK.queryLength) row.push(m.ids.mask);
  const [vs] = await run(
    m,
    [row],
    (_, i) => i < real,
    () => true,
  );
  encodings++;
  return vs;
}
// The last RERANK.cached queries. fetch() shares one encoding between concurrent identical misses,
// and a failed encoding is not kept, so the next call tries again.
const cache = new LRUCache<string, Float32Array[]>({
  max: RERANK.cached,
  ignoreFetchAbort: true,
  fetchMethod: (query) => encodeQuery(query),
});
/** [CLS] [unused0] question [SEP], padded with unattended [MASK]s whose vectors still score. */
export async function queryVectors(query: string): Promise<Float32Array[]> {
  return (await cache.fetch(query))!;
}

/** MaxSim: for each query vector its best dot product with the stored vectors, averaged (about 1 at most; int8 rounding). */
export function lateScore(query: Float32Array[], stored: Buffer): number {
  const n = stored.length / RERANK.dim;
  if (!Number.isInteger(n) || n === 0 || query.length === 0) return 0;
  const doc = new Int8Array(stored.buffer, stored.byteOffset, stored.length);
  let total = 0;
  for (const q of query) {
    let best = -Infinity;
    for (let t = 0; t < n; t++) {
      let s = 0;
      const o = t * RERANK.dim;
      for (let k = 0; k < RERANK.dim; k++) s += q[k] * doc[o + k];
      if (s > best) best = s;
    }
    total += best / 127;
  }
  return total / query.length;
}

export async function warmReranker() {
  lateScore(
    await queryVectors('Retriever readiness'),
    (await encodeDocuments(['Retriever readiness check']))[0],
  );
}
