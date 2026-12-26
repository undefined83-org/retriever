// OpenRouter embeddings and rerank (undefined83-org/retriever#35). Voyage 4 models share one 1024-dimension
// vector space, so the large and lite embedders write and read the same column: spend picks the tier,
// and a tier change needs no reindex. One key and one monthly cap are shared with NextAO; spend is
// read from GET /key (cached), and at the cap or during an outage Retriever stops calling OpenRouter.
// Every request asks for zero-data-retention providers only.
import pRetry, { AbortError } from 'p-retry';
import { z } from 'zod';
import { config } from './config';
import { log } from './log';
import { TrustedError } from './safe-err';

export const V4_DIMENSIONS = 1024;
export const V4_MODELS = {
  tier1: 'mongodb/voyage-4-large',
  tier2: 'mongodb/voyage-4-lite',
} as const;
/** Stored with every Voyage 4 vector; bump it with any change to the embedded text or dimensions. */
export const V4_EMBEDDING_VERSION = 'voyage-4-1024-v1';
export type Tier = 'tier1' | 'tier2' | 'fallback';

/** OpenRouter failed or answered something unusable. The message is a constant code only. */
export class OpenRouterError extends TrustedError {
  constructor(
    code: string,
    readonly transient: boolean,
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}
/** Per call: query-time calls fail fast, backfill calls wait longer and retry more. */
export const CALL = {
  query: { attemptMs: 4_000, deadlineMs: 6_000, retries: 1 },
  batch: { attemptMs: 30_000, deadlineMs: 90_000, retries: 3 },
} as const;
type Call = (typeof CALL)[keyof typeof CALL];
const SPEND_TTL_MS = 5 * 60_000;
const OUTAGE_MS = 60_000;
// data_collection: only providers that do not store or train on our text. zdr (no retention at all)
// is opt-in: OpenRouter has no ZDR endpoint for Voyage 4 and answers 404 (retriever#35, 19 Dec 2026).
const privacy = () =>
  config().OPENROUTER_ZDR === 'on'
    ? ({ zdr: true, data_collection: 'deny' } as const)
    : ({ data_collection: 'deny' } as const);

let spend: { at: number; usd: number } | undefined;
let outageUntil = 0;
let lastTier: Tier | undefined;

export const openrouterConfigured = () => config().OPENROUTER_API_KEY !== undefined;

/** One OpenRouter call with jittered retries of transient failures. A final failure of a model call
 *  (not of the spend lookup) pauses OpenRouter use for a minute, so search falls back at once. */
async function request(path: string, body: unknown, call: Call, method = 'POST'): Promise<unknown> {
  const { OPENROUTER_API_KEY: key, OPENROUTER_URL: base } = config();
  if (!key) throw new OpenRouterError('openrouter_not_configured', false);
  const deadline = AbortSignal.timeout(call.deadlineMs);
  return pRetry(
    async () => {
      let res: Response;
      try {
        res = await fetch(`${base}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${key}`,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          redirect: 'error',
          signal: AbortSignal.any([deadline, AbortSignal.timeout(call.attemptMs)]),
        });
      } catch (error) {
        throw new OpenRouterError('openrouter_unreachable', true, { cause: error });
      }
      if (!res.ok) {
        await res.body?.cancel();
        // 402: out of credit or over the key's limit; 401/403: bad key. Neither improves with a retry.
        const transient = res.status === 408 || res.status === 429 || res.status >= 500;
        const error = new OpenRouterError(`openrouter_http_${res.status}`, transient);
        throw transient ? error : new AbortError(error);
      }
      try {
        return await res.json();
      } catch (error) {
        throw new AbortError(new OpenRouterError('openrouter_not_json', false, { cause: error }));
      }
    },
    {
      retries: call.retries,
      factor: 2,
      minTimeout: 300,
      maxTimeout: 3_000,
      randomize: true,
      signal: deadline,
      shouldRetry: ({ error }) => error instanceof OpenRouterError && error.transient,
    },
  ).catch((error: unknown) => {
    if (path !== '/key') outageUntil = Date.now() + OUTAGE_MS;
    throw error;
  });
}

const KeyInfo = z.object({ data: z.object({ usage_monthly: z.number().nonnegative() }) });
/** This month's spend on the shared key in US dollars, cached for 5 minutes; null when unknown. */
export async function monthlySpend(): Promise<number | null> {
  if (spend && Date.now() - spend.at < SPEND_TTL_MS) return spend.usd;
  try {
    const parsed = KeyInfo.safeParse(await request('/key', undefined, CALL.query, 'GET'));
    if (!parsed.success) throw new OpenRouterError('openrouter_key_shape', false);
    spend = { at: Date.now(), usd: parsed.data.data.usage_monthly };
    return spend.usd;
  } catch (err) {
    log.warn({ err }, 'openrouter_spend_unknown');
    return spend?.usd ?? null;
  }
}

/** The tier to use now: by this month's spend, or `fallback` without a key, at the cap or in an outage. */
export async function currentTier(): Promise<Tier> {
  if (!openrouterConfigured()) return 'fallback';
  const { OPENROUTER_TIER1_USD: tier1, OPENROUTER_CAP_USD: cap } = config();
  let tier: Tier;
  if (Date.now() < outageUntil) tier = 'fallback';
  else {
    const usd = await monthlySpend();
    // Unknown spend: use the cheap tier rather than stop or risk the flagship price.
    tier = usd === null ? 'tier2' : usd >= cap ? 'fallback' : usd >= tier1 ? 'tier2' : 'tier1';
  }
  if (tier !== lastTier) {
    // A Loki alert can watch this line: level warn once spend leaves tier 1.
    const fields = {
      tier,
      previous: lastTier ?? null,
      // Cents as an integer: a log field, never used for arithmetic.
      spend_cents: spend ? Math.round(spend.usd * 100) : null,
    };
    if (tier === 'tier1') log.info(fields, 'openrouter_tier');
    else log.warn(fields, 'openrouter_tier');
    lastTier = tier;
  }
  return tier;
}

const Embeddings = z.object({
  data: z.array(
    z.object({ index: z.number().int().nonnegative(), embedding: z.array(z.number()) }),
  ),
});
/** Voyage 4 vectors for `texts` (unit length), in order. Throws OpenRouterError. */
export async function embedV4(
  texts: string[],
  kind: 'query' | 'document',
  tier: Exclude<Tier, 'fallback'>,
  call: Call = kind === 'query' ? CALL.query : CALL.batch,
): Promise<number[][]> {
  if (!texts.length) return [];
  const parsed = Embeddings.safeParse(
    await request(
      '/embeddings',
      {
        model: V4_MODELS[tier],
        input: texts,
        input_type: kind === 'query' ? 'search_query' : 'search_document',
        dimensions: V4_DIMENSIONS,
        encoding_format: 'float',
        provider: privacy(),
      },
      call,
    ),
  );
  if (!parsed.success || parsed.data.data.length !== texts.length)
    throw new OpenRouterError('openrouter_embeddings_shape', false);
  const out = new Array<number[]>(texts.length);
  for (const { index, embedding } of parsed.data.data) {
    if (index >= texts.length || embedding.length !== V4_DIMENSIONS || out[index])
      throw new OpenRouterError('openrouter_embeddings_shape', false);
    const norm = Math.hypot(...embedding) || 1;
    out[index] = embedding.map((x) => x / norm);
  }
  return out;
}

const Reranked = z.object({
  results: z.array(
    z.object({ index: z.number().int().nonnegative(), relevance_score: z.number() }),
  ),
});
/** The rerank model a tier calls. */
export const rerankModel = (tier: Exclude<Tier, 'fallback'>) =>
  tier === 'tier1' ? config().OPENROUTER_RERANK_MODEL : config().OPENROUTER_RERANK_LITE_MODEL;
/** Relevance of each document to `query` (higher is better), in document order. Throws OpenRouterError. */
export async function rerankV4(
  query: string,
  documents: string[],
  tier: Exclude<Tier, 'fallback'>,
): Promise<number[]> {
  if (!documents.length) return [];
  const parsed = Reranked.safeParse(
    await request(
      '/rerank',
      { model: rerankModel(tier), query, documents, provider: privacy() },
      CALL.query,
    ),
  );
  if (!parsed.success) throw new OpenRouterError('openrouter_rerank_shape', false);
  const scores = new Array<number>(documents.length).fill(Number.NaN);
  for (const { index, relevance_score } of parsed.data.results)
    if (index < documents.length) scores[index] = relevance_score;
  if (scores.some(Number.isNaN)) throw new OpenRouterError('openrouter_rerank_shape', false);
  return scores;
}

/** Test seam: forget the cached spend, outage and last logged tier. */
export function resetOpenRouterState() {
  spend = undefined;
  outageUntil = 0;
  lastTier = undefined;
}
