// Production hybrid order for the offline evals (eval-golden.ts), as search.ts ranks.
import { rrf } from '../src/lib/server/search';

/** Per question: the keyword leg's top 50, and nonzero scores for the unweighted chunk text. */
export type Keyword = { top: number[]; scored: [number, number][] };
const dot = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

export type Ranked = { id: number; fused: number; semantic: number; keyword: number };
/** Production hybrid order: RRF of the semantic top 50 and keyword top 50. */
export function hybrid(qv: Float32Array, docs: Float32Array[], kw: Keyword): Ranked[] {
  const sims = docs.map((d) => dot(qv, d));
  const sem = sims
    .map((s, id) => ({ s, id }))
    .sort((a, b) => b.s - a.s || a.id - b.id)
    .slice(0, 50)
    .map((x) => String(x.id));
  const fused = rrf([sem, kw.top.map(String)]);
  const scored = new Map(kw.scored);
  return [...fused.entries()]
    .map(([id, f]) => ({ id: Number(id), fused: f, semantic: sims[Number(id)], keyword: scored.get(Number(id)) ?? 0 }))
    .sort((a, b) => b.fused - a.fused || a.id - b.id);
}
