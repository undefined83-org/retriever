// Which chunks late-interaction rerank scores (retriever#32 P1.5). The default response keeps at
// most ADAPTIVE.perPage chunks of a page from the best ADAPTIVE.candidates, so the scored head is
// taken from that same per-page pool: every chunk the response can keep is then scored, instead of
// a head of near-duplicate chunks from one page that left kept chunks unscored (the rank-10 cliff).
import { ADAPTIVE } from './adaptive';

/** The first `n` of the best ADAPTIVE.candidates of `ranked`, at most ADAPTIVE.perPage per page. */
export function rerankHead<T>(ranked: T[], pageOf: (x: T) => string, n: number): T[] {
  const perPage = new Map<string, number>();
  const head: T[] = [];
  for (const x of ranked.slice(0, ADAPTIVE.candidates)) {
    if (head.length === n) break;
    const k = pageOf(x);
    const seen = perPage.get(k) ?? 0;
    perPage.set(k, seen + 1);
    if (seen < ADAPTIVE.perPage) head.push(x);
  }
  return head;
}
