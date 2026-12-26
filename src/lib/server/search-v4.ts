// Search on Voyage 4 vectors through OpenRouter (undefined83-org/retriever#35). search.ts asks v4Backend()
// per request; null keeps the local models. The SQL is the local SQL with the vector column and
// version swapped, so both paths filter and fuse identically.
import { config } from './config';
import {
  currentTier,
  openrouterConfigured,
  type Tier,
  V4_EMBEDDING_VERSION,
  V4_MODELS,
} from './openrouter';
import { v4Ready } from './v4-backfill';

/** The tier to search with on Voyage 4 vectors, or null to search the local vectors. */
export async function v4Backend(): Promise<Exclude<Tier, 'fallback'> | null> {
  if (config().SEARCH_BACKEND !== 'openrouter' || !openrouterConfigured()) return null;
  const tier = await currentTier();
  if (tier === 'fallback' || !(await v4Ready())) return null;
  return tier;
}

const swap = (sql: string, from: string, to: string) => {
  if (!sql.includes(from)) throw new Error(`v4Sql: pattern missing: ${from}`);
  return sql.split(from).join(to);
};
/**
 * The local search SQL rewritten for Voyage 4: cosine on embedding_v4, and only chunks embedded with the
 * current Voyage 4 version visible (as the local SQL shows only the active local model). `model` and
 * `version` are the placeholders of the model and version arguments; parameter numbers are unchanged.
 */
export function v4Sql(sql: string, model: string, version: string): string {
  let out = swap(
    sql,
    `v.embedding_model=${model} AND v.embedding_version=${version}`,
    `${model}::text IS NOT NULL AND ch.embedding_v4_version=${version}`,
  );
  for (const [from, to] of [
    ['1-(ch.embedding <=> $2::vector)', '1-(ch.embedding_v4 <=> $2::vector)'],
    ['ORDER BY embedding <=> $2::vector', 'ORDER BY embedding_v4 <=> $2::vector'],
  ])
    if (out.includes(from)) out = swap(out, from, to);
  return out;
}
export const v4Index = (tier: Exclude<Tier, 'fallback'>) => ({
  model: V4_MODELS[tier],
  version: V4_EMBEDDING_VERSION,
});
/** Confidence thresholds on Voyage 4: cosine-adjusted rerank relevance, or cosine without a rerank. */
export function v4Thresholds() {
  const { V4_SEMANTIC_FLOOR, V4_RERANK_FLOOR, V4_RERANK_COSINE_WEIGHT, KEYWORD_FLOOR } = config();
  return {
    SEMANTIC_FLOOR: V4_SEMANTIC_FLOOR,
    KEYWORD_FLOOR,
    RERANK_CONFIDENCE_FLOOR: V4_RERANK_FLOOR,
    RERANK_CONFIDENCE_COSINE_WEIGHT: V4_RERANK_COSINE_WEIGHT,
    RERANK_COSINE_REFERENCE: V4_SEMANTIC_FLOOR,
  };
}
