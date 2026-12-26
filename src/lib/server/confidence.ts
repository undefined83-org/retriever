import type { Config } from './config';
import { RERANK_COSINE_REFERENCE } from './config';

// partial: a keyword-mode hit from the any-word fallback, which holds only some of the query words (#32).
type Scores = { semantic: number | null; keyword: number; rerank: number | null; partial?: boolean };
type Thresholds = Pick<
  Config,
  'SEMANTIC_FLOOR' | 'KEYWORD_FLOOR' | 'RERANK_CONFIDENCE_FLOOR' | 'RERANK_CONFIDENCE_COSINE_WEIGHT'
> & {
  RERANK_COSINE_REFERENCE?: number;
};

export function isLowConfidence({ semantic, keyword, rerank, partial }: Scores, reranked: boolean, thresholds: Thresholds): boolean {
  // Keyword mode (null cosine): an all-words hit is confident, an any-word fallback hit is not.
  if (semantic === null) return partial === true;
  // Other modes use the chunk's own text.
  if (keyword > thresholds.KEYWORD_FLOOR) return false;
  if (!reranked) return semantic < thresholds.SEMANTIC_FLOOR;
  // After a successful rerank, a chunk outside its scored head (top_k beyond the per-page pool) falls
  // back to its cosine, as without rerank (#32 P1.5), instead of always being low confidence.
  if (rerank === null) return semantic < thresholds.SEMANTIC_FLOOR;
  const ref = thresholds.RERANK_COSINE_REFERENCE ?? RERANK_COSINE_REFERENCE;
  const adjusted = rerank + thresholds.RERANK_CONFIDENCE_COSINE_WEIGHT * (semantic - ref);
  return adjusted < thresholds.RERANK_CONFIDENCE_FLOOR;
}
