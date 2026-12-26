// Late-interaction token vectors for chunks stored without them or with another TOKEN_VERSION. The
// worker's `token-backfill` job (worker.ts backfillJob) calls this in small batches.
import { pool } from './db';
import { encodeDocuments, tokenVersion } from './reranker';

/** Where the next backfill pass starts: an id cursor, so a pass reads only rows after the last one. */
let backfillCursor = '0';
/** Chunk ids a backfill query looks at, so its index work stays bounded however large the table is. */
const BACKFILL_WINDOW = 512;
/**
 * Token vectors for chunks stored without them (ingested before late-interaction rerank) or with
 * another TOKEN_VERSION, at most `limit` per call. It walks chunk ids from a cursor in windows of
 * BACKFILL_WINDOW and wraps to the start once, so each query reads a bounded id range. Returns how
 * many it wrote. A chunk whose deletion is pending is skipped (row locked), never recreated or waited
 * on; if it survives, a later sweep fills it.
 */
export async function backfillTokens(limit = 16): Promise<number> {
  for (let wrapped = false; ;) {
    const rows = (
      await pool.query(
        // Lateral and scalar lookups keep every step on a primary-key index (a plain join planned a
        // full scan of chunk_tokens per batch on 50,000 rows).
        `WITH w AS (SELECT id FROM chunk WHERE id>$3 ORDER BY id LIMIT ${BACKFILL_WINDOW})
         SELECT w.id::text AS id, (SELECT c.text FROM chunk c WHERE c.id=w.id) AS text,
           (SELECT max(id) FROM w)::text AS window_end
         FROM w LEFT JOIN LATERAL (SELECT t.version FROM chunk_tokens t WHERE t.chunk_id=w.id LIMIT 1) t ON true
         WHERE t.version IS DISTINCT FROM $1 ORDER BY w.id LIMIT $2`,
        [tokenVersion(), limit, backfillCursor],
      )
    ).rows as { id: string; text: string | null; window_end: string }[];
    if (rows.length) {
      backfillCursor = rows.length === limit ? rows[rows.length - 1].id : rows[0].window_end;
      // A chunk deleted since the window was read has no text left; skip it.
      const live = rows.filter((r): r is typeof r & { text: string } => r.text !== null);
      if (!live.length) continue;
      const vectors = await encodeDocuments(live.map((r) => r.text));
      return (
        (
          await pool.query(
            `INSERT INTO chunk_tokens(chunk_id,version,vectors)
           SELECT t.id, $3, t.v FROM unnest($1::bigint[], $2::bytea[]) AS t(id, v) JOIN chunk ch ON ch.id=t.id
           FOR KEY SHARE OF ch SKIP LOCKED
           ON CONFLICT (chunk_id) DO UPDATE SET version=EXCLUDED.version, vectors=EXCLUDED.vectors`,
            [live.map((r) => r.id), vectors, tokenVersion()],
          )
        ).rowCount ?? 0
      );
    }
    const end = (
      await pool.query(
        `SELECT max(id)::text AS e FROM (SELECT id FROM chunk WHERE id>$1 ORDER BY id LIMIT ${BACKFILL_WINDOW}) w`,
        [backfillCursor],
      )
    ).rows[0].e as string | null;
    if (end) backfillCursor = end;
    else if (wrapped || backfillCursor === '0') return 0;
    else [backfillCursor, wrapped] = ['0', true];
  }
}
