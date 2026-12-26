-- migrate:no-transaction
-- Voyage 4 vectors through OpenRouter (undefined83-org/retriever#35), beside the local 384-dimension ones until
-- every current chunk has one; the worker fills them and search switches only then. The runner runs
-- this file outside its transaction, statement by statement, with lock_timeout set. The index is
-- dropped first, so a build interrupted on an earlier attempt (left INVALID) is rebuilt, not skipped.
-- squawk-ignore require-lock-timeout, require-statement-timeout, prefer-robust-stmts -- the runner sets lock_timeout; a nullable column is a metadata-only change
ALTER TABLE chunk ADD COLUMN IF NOT EXISTS embedding_v4 vector(1024);
-- squawk-ignore require-lock-timeout, require-statement-timeout -- as above
ALTER TABLE chunk ADD COLUMN IF NOT EXISTS embedding_v4_version text;
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file
DROP INDEX CONCURRENTLY IF EXISTS chunk_embedding_v4;
-- squawk-ignore ban-concurrent-index-creation-in-transaction, require-statement-timeout -- no-transaction file; builds have no statement deadline
CREATE INDEX CONCURRENTLY chunk_embedding_v4 ON chunk USING hnsw (embedding_v4 vector_cosine_ops);
