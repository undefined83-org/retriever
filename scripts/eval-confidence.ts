// Writes per-hit confidence scores for eval/golden/CONFIDENCE.md (`eval-golden.ts --confidence-scores`).
import { writeFile } from 'node:fs/promises';
import { lateInteractionRuns } from './eval-colbert';
import { RERANK } from '../src/lib/server/reranker';

type Hit = { id: number; semantic: number; keyword: number };
type Question = { id: string; q: string; answers?: string[] };

export async function writeConfidenceScores<R extends Hit>(o: {
  out: string;
  golden: Question[];
  unanswerable: Question[];
  ranked: R[][];
  negativeRanked: R[][];
  chunks: { text: string; page: string }[];
  need: Set<number>[];
  cut: (r: R[]) => R[];
  isHeldOut: (id: string) => boolean;
  cacheDir: string;
  corpusDigest: string;
}): Promise<void> {
  const questions = [...o.golden, ...o.unanswerable];
  const lists = [...o.ranked, ...o.negativeRanked];
  const { runs } = await lateInteractionRuns({
    texts: o.chunks.map((c) => c.text),
    questions: questions.map((g) => g.q),
    ranked: lists,
    candidates: [RERANK.candidates],
    cacheDir: o.cacheDir,
    corpusDigest: o.corpusDigest,
  });
  // With one candidate count, the second run is the production RRF fusion.
  const { reranked, scores } = runs[1];
  const rows = questions.map((g, qi) => {
    const list = lists[qi];
    const byId = new Map(list.map((x) => [x.id, x]));
    const adaptive = new Set(o.cut(list).map((x) => x.id));
    const gold = o.golden[qi];
    return {
      id: g.id,
      positive: Boolean(gold),
      heldOut: o.isHeldOut(g.id),
      hits: reranked[qi].map((id) => {
        const { semantic, keyword } = byId.get(id)!;
        const page = o.chunks[id].page;
        return {
          page,
          semantic,
          keyword,
          rerank: scores[qi].get(id) ?? null,
          adaptive: adaptive.has(id),
          answer: (gold?.answers?.includes(page) ?? false) && o.need[qi].has(id),
        };
      }),
    };
  });
  await writeFile(o.out, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}
