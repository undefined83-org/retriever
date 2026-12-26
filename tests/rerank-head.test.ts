import { describe, expect, it } from 'vitest';
import { ADAPTIVE } from '../src/lib/server/adaptive';
import { rerankHead } from '../src/lib/server/rerank-head';

// retriever#32 P1.5: the rerank head is the adaptive cut's per-page pool, not the raw top 10.
describe('rerankHead', () => {
  const page = (x: string) => x.split('#')[0];

  it('keeps at most ADAPTIVE.perPage chunks of a page, in ranking order', () => {
    const ranked = ['a#1', 'a#2', 'a#3', 'b#1', 'a#4', 'c#1', 'b#2', 'b#3'];
    expect(rerankHead(ranked, page, 20)).toEqual(['a#1', 'a#2', 'b#1', 'c#1', 'b#2']);
  });

  it('stops at n and only looks at the best ADAPTIVE.candidates', () => {
    const ranked = Array.from({ length: 30 }, (_, i) => `p${i}#1`);
    expect(rerankHead(ranked, page, 3)).toEqual(['p0#1', 'p1#1', 'p2#1']);
    expect(rerankHead(ranked, page, 50)).toHaveLength(ADAPTIVE.candidates);
  });

  it('holds every chunk the adaptive cut can keep', () => {
    const ranked = Array.from({ length: 40 }, (_, i) => `p${i % 7}#${i}`);
    const pool = ranked.slice(0, ADAPTIVE.candidates).filter((x, i, all) => all.slice(0, i).filter((y) => page(y) === page(x)).length < ADAPTIVE.perPage);
    expect(rerankHead(ranked, page, 20)).toEqual(pool);
  });
});
