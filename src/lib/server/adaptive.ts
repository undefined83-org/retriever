// Adaptive result count (retriever#10), after the operator's original Retriever:
// take the top `candidates` in ranking order, keep at most `perPage` chunks of one
// page, then keep at least `min` and at most `max`, stopping at the first chunk
// whose score is more than `margin` below the best kept score. The caller reports
// how many lower-ranked candidates were left out.
export type AdaptiveOptions = {
  candidates: number;
  perPage: number;
  min: number;
  max: number;
  margin: number;
};
/** The original's values; the margin is recalibrated for our scores on the golden set. */
export const ADAPTIVE: AdaptiveOptions = { candidates: 20, perPage: 2, min: 3, max: 12, margin: 0.07 };

export function adaptiveCut<T>(
  ranked: { key: string; score: number; item: T }[],
  o: AdaptiveOptions = ADAPTIVE,
) {
  const perKey = new Map<string, number>();
  const pool = ranked.slice(0, o.candidates).filter((r) => {
    const n = perKey.get(r.key) ?? 0;
    perKey.set(r.key, n + 1);
    return n < o.perPage;
  });
  const best = Math.max(...pool.map((r) => r.score));
  let end = Math.min(pool.length, o.max);
  for (let i = o.min; i < end; i++)
    if (pool[i].score < best - o.margin) {
      end = i;
      break;
    }
  // Omitted: the candidates looked at but not kept, including extra chunks of one page.
  return { kept: pool.slice(0, end), omitted: Math.min(ranked.length, o.candidates) - end };
}
