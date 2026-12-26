// Bulk-inserts chunks and their late-interaction token vectors inside a publish transaction.
// Uses multi-row UNNEST statements (2 queries per batch instead of 2N sequential inserts).
import type { PoolClient } from 'pg';
import type { Chunk } from './chunker';
import { ServiceError } from './errors';
import { tokenVersion } from './reranker';

/** Maximum chunks written per bulk UNNEST statement inside the publish transaction. */
export const CHUNK_INSERT_BATCH = 500;

/**
 * Bulk-inserts chunks and their ColBERT token vectors inside an active publish transaction.
 * Uses multi-row UNNEST statements (2 queries per batch instead of 2N sequential inserts).
 */
export async function insertChunks(
  db: PoolClient,
  sourceId: string,
  version: number,
  chunks: Chunk[],
  embeddings: number[][],
  tokens: Buffer[],
  batchSize = CHUNK_INSERT_BATCH,
  v4: { vectors: number[][]; version: string } | null = null,
) {
  if (chunks.length !== embeddings.length || chunks.length !== tokens.length)
    throw new ServiceError('internal', 'Chunk, embedding and token counts do not match', true);
  if (v4 && v4.vectors.length !== chunks.length)
    throw new ServiceError('internal', 'Chunk, embedding and token counts do not match', true);
  const versionTag = tokenVersion();
  for (let start = 0; start < chunks.length; start += batchSize) {
    const end = Math.min(chunks.length, start + batchSize);
    const slice = chunks.slice(start, end);
    const inserted = (
      await db.query(
        `INSERT INTO chunk(source_id,version,ordinal,text,heading_path,page,char_start,char_end,embedding,
           embedding_v4,embedding_v4_version)
         SELECT $1,$2,u.ordinal,u.text,
           ARRAY(SELECT jsonb_array_elements_text(u.heading_path)),
           u.page,u.char_start,u.char_end,u.embedding::vector,u.embedding_v4::vector,$11
         FROM unnest($3::int[],$4::text[],$5::jsonb[],$6::int[],$7::int[],$8::int[],$9::text[],$10::text[])
           AS u(ordinal,text,heading_path,page,char_start,char_end,embedding,embedding_v4)
         RETURNING id,ordinal`,
        [
          sourceId,
          version,
          slice.map((c) => c.ordinal),
          slice.map((c) => c.text),
          slice.map((c) => JSON.stringify(c.heading_path)),
          slice.map((c) => c.page),
          slice.map((c) => c.char_start),
          slice.map((c) => c.char_end),
          embeddings.slice(start, end).map((e) => JSON.stringify(e)),
          slice.map((_, i) => (v4 ? JSON.stringify(v4.vectors[start + i]) : null)),
          v4?.version ?? null,
        ],
      )
    ).rows as { id: string; ordinal: number }[];
    if (inserted.length !== slice.length)
      throw new ServiceError('internal', 'Inserted chunk row count mismatch', true);
    const byOrdinal = new Map<number, number>();
    for (let i = 0; i < slice.length; i++) byOrdinal.set(slice[i].ordinal, start + i);
    const chunkIds: string[] = [];
    const chunkVectors: Buffer[] = [];
    for (const row of inserted) {
      const idx = byOrdinal.get(row.ordinal);
      if (idx === undefined)
        throw new ServiceError('internal', 'Inserted chunk ordinal mismatch', true);
      chunkIds.push(row.id);
      chunkVectors.push(tokens[idx]);
    }
    await db.query(
      `INSERT INTO chunk_tokens(chunk_id,version,vectors)
       SELECT u.chunk_id,$1,u.vectors
       FROM unnest($2::bigint[],$3::bytea[]) AS u(chunk_id,vectors)`,
      [versionTag, chunkIds, chunkVectors],
    );
  }
}
