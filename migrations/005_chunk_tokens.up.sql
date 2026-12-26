-- Late-interaction rerank (retriever#10): each chunk's token vectors (ColBERT, int8, 96 bytes per
-- token), written at ingest and backfilled by the worker. `version` names the model and format
-- (reranker.ts TOKEN_VERSION); search reranks only when every candidate has the current version.
-- A new, empty table: its foreign key locks chunk only for the catalog update.
CREATE TABLE chunk_tokens (
 chunk_id bigint PRIMARY KEY REFERENCES chunk(id) ON DELETE CASCADE,
 version text NOT NULL,
 vectors bytea NOT NULL
);
