-- migrate:no-transaction
-- Rolls back undefined83-org/retriever#35: drops the Voyage 4 vectors. Run it only from the 011 image before
-- deploying an older one, with SEARCH_BACKEND=local; older releases never read these columns and
-- search on the local vectors, which this migration left in place.
DROP INDEX CONCURRENTLY IF EXISTS chunk_embedding_v4;
-- squawk-ignore require-lock-timeout, require-statement-timeout, ban-drop-column -- only releases before 011 run after this
ALTER TABLE chunk DROP COLUMN IF EXISTS embedding_v4_version;
-- squawk-ignore require-lock-timeout, require-statement-timeout, ban-drop-column -- as above
ALTER TABLE chunk DROP COLUMN IF EXISTS embedding_v4;
