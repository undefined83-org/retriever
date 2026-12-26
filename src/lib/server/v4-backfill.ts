// Voyage 4 vectors for current chunks that lack one (undefined83-org/retriever#35). The worker's backfill job
// calls backfillV4 in batches while OpenRouter is configured and under the cap; search uses the
// vectors only once v4Ready() says every current chunk has one.
import { LRUCache } from 'lru-cache';
import { pool } from './db';
import { embeddingText } from './chunker';
import { tokenCounter } from './embedder';
import { log } from './log';
import { currentTier, embedV4, openrouterConfigured, V4_EMBEDDING_VERSION } from './openrouter';

/** Chunks per embeddings request: about 16,000 tokens at the average chunk size. */
export const V4_BATCH = 64;
const READY_TTL_MS = 60_000;
const READY_KEY = 'v4_ready';
// Single-flight readiness check (skill server-cache): concurrent searches on cold start or TTL
// expiry share one count query instead of scanning chunk JOIN source in parallel.
const readyCache = new LRUCache<string, boolean>({
  max: 1,
  ttl: READY_TTL_MS,
  ignoreFetchAbort: true,
  fetchMethod: async () => {
    const { missing, total } = (
      await pool.query<{ missing: number; total: number }>(
        `SELECT count(*) FILTER (WHERE ch.embedding_v4_version IS DISTINCT FROM $1)::int AS missing, count(*)::int AS total
         FROM chunk ch JOIN source s ON s.id=ch.source_id AND s.current_version=ch.version AND s.deleted_at IS NULL`,
        [V4_EMBEDDING_VERSION],
      )
    ).rows[0];
    return total > 0 && missing <= Math.floor(total / 100);
  },
});

/** Fills one batch; returns how many vectors it wrote (0 when none are missing or OpenRouter is off). */
export async function backfillV4(limit = V4_BATCH): Promise<number> {
  if (!openrouterConfigured()) return 0;
  const tier = await currentTier();
  if (tier === 'fallback') return 0;
  const rows = (
    await pool.query<{ id: string; text: string; heading_path: string[]; title: string }>(
      `SELECT ch.id::text AS id, ch.text, ch.heading_path, s.title FROM chunk ch
       JOIN source s ON s.id=ch.source_id AND s.current_version=ch.version AND s.deleted_at IS NULL
       WHERE ch.embedding_v4_version IS DISTINCT FROM $1 ORDER BY ch.id LIMIT $2`,
      [V4_EMBEDDING_VERSION, limit],
    )
  ).rows;
  if (!rows.length) return 0;
  const countTokens = await tokenCounter();
  // The same title and heading prefix the local embedder reads (chunker.ts embeddingText).
  const vectors = await embedV4(
    rows.map((r) => embeddingText(r.title, r, countTokens)),
    'document',
    tier,
  );
  const written =
    (
      await pool.query(
        `UPDATE chunk ch SET embedding_v4=t.v::vector, embedding_v4_version=$3
         FROM unnest($1::bigint[], $2::text[]) AS t(id, v) WHERE ch.id=t.id`,
        [rows.map((r) => r.id), vectors.map((v) => JSON.stringify(v)), V4_EMBEDDING_VERSION],
      )
    ).rowCount ?? 0;
  if (written > 0) readyCache.clear();
  log.info({ written, tier }, 'v4_backfill');
  return written;
}

/**
 * True when nearly every current chunk has a Voyage 4 vector of this version (checked at most once a
 * minute): at most 1% of them may lack one. Ingest embeds new chunks at once,
 * so only chunks written while OpenRouter was failing or over the cap wait for the backfill (scheduled
 * every minute). Until it reaches them they are left out of Voyage 4 search, as chunks of an inactive
 * local model are left out of local search; search does not flip back to the local vectors for them.
 */
export async function v4Ready(): Promise<boolean> {
  return (await readyCache.fetch(READY_KEY)) ?? false;
}

/** Test seam: forget the cached readiness. */
export function resetV4Ready() {
  readyCache.clear();
}

/**
 * Voyage 4 vectors for chunks being ingested, or null when OpenRouter is off, at the cap or failing:
 * the chunks are then stored without one and the backfill adds it later.
 */
export async function embedIngestV4(texts: string[]): Promise<number[][] | null> {
  if (!openrouterConfigured() || !texts.length) return null;
  const tier = await currentTier();
  if (tier === 'fallback') return null;
  const out: number[][] = [];
  try {
    for (let i = 0; i < texts.length; i += V4_BATCH)
      out.push(...(await embedV4(texts.slice(i, i + V4_BATCH), 'document', tier)));
    return out;
  } catch (err) {
    log.warn({ err, chunks: texts.length }, 'v4_ingest_deferred');
    return null;
  }
}
