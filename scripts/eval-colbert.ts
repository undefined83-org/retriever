// Late-interaction rerank on the golden set (retriever#10), scored with the production code
// (src/lib/server/reranker.ts): the same encoder, one chunk per model run, int8 vectors, MaxSim.
// Needs the model assets (npm run models) and ONNX_THREADS=1 for pod-like timings.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import {
  encodeDocuments,
  lateScore,
  queryVectors,
  RERANK,
  RERANK_MODEL,
  TOKEN_VERSION,
} from '../src/lib/server/reranker';
import { rrf } from '../src/lib/server/search';
import { ADAPTIVE, adaptiveCut } from '../src/lib/server/adaptive';
import { config } from '../src/lib/server/config';
import { isLowConfidence } from '../src/lib/server/confidence';
import { rerankHead } from '../src/lib/server/rerank-head';

type Ranked = { id: number; semantic?: number; keyword?: number };
export type LateInteractionRun = {
  /** Row label, e.g. "answerai-colbert-small-v1 late interaction 10 fused". */
  label: string;
  /** Per question: chunk ids, the reranked head then the rest of the hybrid order, top 20. */
  reranked: number[][];
  /** Per question: MaxSim by chunk id, for the scored head only. */
  scores: Map<number, number>[];
  /** Per question, sorted: query encoding (first run only) plus MaxSim over the candidates, ms. */
  times: number[];
};

/** Stored token vectors per chunk, cached in `cacheFile` (base64 int8) per corpus and TOKEN_VERSION. */
async function documentVectors(texts: string[], cacheFile: string): Promise<Buffer[]> {
  if (existsSync(cacheFile))
    return (JSON.parse(await readFile(cacheFile, 'utf8')) as string[]).map((b) => Buffer.from(b, 'base64'));
  const out: Buffer[] = [];
  for (let i = 0; i < texts.length; i += 100) {
    out.push(...(await encodeDocuments(texts.slice(i, i + 100))));
    console.error(`  ${RERANK_MODEL} ${out.length}/${texts.length}`);
  }
  await writeFile(cacheFile, JSON.stringify(out.map((b) => b.toString('base64'))));
  return out;
}

/**
 * Reranks each question's hybrid head (`ranked`, chunk ids index `texts`) by MaxSim alone and fused
 * with the hybrid order by RRF (production), for each candidate count.
 */
export async function lateInteractionRuns(o: {
  texts: string[];
  questions: string[];
  ranked: Ranked[][];
  candidates: number[];
  cacheDir: string;
  corpusDigest: string;
  /** With a page key per chunk id, each count is also run on the per-page-deduplicated head (search.ts). */
  pageOf?: (id: number) => string;
}): Promise<{ runs: LateInteractionRun[]; tokensPerChunk: number }> {
  const name = RERANK_MODEL.split('/')[1];
  const docs = await documentVectors(
    o.texts,
    `${o.cacheDir}/${name}-${createHash('sha256').update(TOKEN_VERSION).digest('hex').slice(0, 12)}-docs-${o.corpusDigest}.json`,
  );
  const tokensPerChunk = docs.reduce((s, b) => s + b.length / RERANK.dim, 0) / docs.length;
  await queryVectors('warm up');
  const queries: Float32Array[][] = [];
  const encodeMs: number[] = [];
  for (const q of o.questions) {
    const t = performance.now();
    queries.push(await queryVectors(q));
    encodeMs.push(performance.now() - t);
  }
  const runs: LateInteractionRun[] = [];
  for (const fuse of [false, true])
    for (const dedup of o.pageOf && fuse ? [false, true] : [false])
    for (const cand of o.candidates) {
      const times: number[] = [];
      const perQuery: Map<number, number>[] = [];
      const reranked = o.ranked.map((list, qi) => {
        const top = dedup ? rerankHead(list, (x) => o.pageOf!(x.id), cand) : list.slice(0, cand);
        const inTop = new Set(top.map((x) => x.id));
        const t = performance.now();
        const scores = top.map((x) => lateScore(queries[qi], docs[x.id]));
        times.push(encodeMs[qi] + performance.now() - t);
        perQuery.push(new Map(top.map((x, i) => [x.id, scores[i]])));
        // Ties keep the hybrid order, as in search.ts.
        const byMaxSim = top
          .map((x, i) => ({ id: x.id, s: scores[i], i }))
          .sort((a, b) => b.s - a.s || a.i - b.i)
          .map((x) => x.id);
        let head = byMaxSim;
        if (fuse) {
          const f = rrf([top.map((x) => String(x.id)), byMaxSim.map(String)]);
          head = top
            .map((x, i) => ({ id: x.id, f: f.get(String(x.id))!, i }))
            .sort((a, b) => b.f - a.f || a.i - b.i)
            .map((x) => x.id);
        }
        return head.concat(list.filter((x) => !inTop.has(x.id)).map((x) => x.id)).slice(0, 20);
      });
      times.sort((a, b) => a - b);
      const label = `${name} late interaction ${cand}${fuse ? ' fused' : ''}${dedup ? ' per-page head' : ''}`;
      runs.push({ label, reranked, scores: perQuery, times });
    }
  return { runs, tokensPerChunk };
}

/**
 * The rank-10 cliff (#32 P1.5): in the default response, the share of kept chunks that carry a rerank
 * score, and the share of questions whose answer chunk is shown and confident under production's rule.
 */
export function rerankConfidence(
  run: LateInteractionRun,
  ranked: Required<Ranked>[][],
  pageOf: (id: number) => string,
  need: Set<number>[],
) {
  let kept = 0,
    scored = 0,
    cited = 0;
  ranked.forEach((list, qi) => {
    const shown = adaptiveCut(list.map((x) => ({ key: pageOf(x.id), score: x.semantic, item: x }))).kept.map((x) => x.item);
    const scores = run.scores[qi];
    kept += shown.length;
    scored += shown.filter((x) => scores.has(x.id)).length;
    const confident = (x: Required<Ranked>) =>
      !isLowConfidence({ semantic: x.semantic, keyword: x.keyword, rerank: scores.get(x.id) ?? null }, true, config());
    if (shown.some((x) => need[qi].has(x.id) && confident(x))) cited++;
  });
  return { scoredShare: scored / (kept || 1), citable: cited / (ranked.length || 1), adaptiveMax: ADAPTIVE.max };
}
