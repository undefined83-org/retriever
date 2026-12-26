-- migrate:no-transaction
-- Index the foreign keys that had none (retriever#30, safe-migrations rule 14), so deleting a
-- collection or a principal no longer scans "grant" or job once per deleted row. The runner runs
-- this file outside its transaction, statement by statement, with lock_timeout set.
-- squawk-ignore ban-concurrent-index-creation-in-transaction, require-lock-timeout, require-statement-timeout -- no-transaction file; the runner sets lock_timeout and builds have no statement deadline
CREATE INDEX CONCURRENTLY IF NOT EXISTS grant_collection_id ON "grant"(collection_id);
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file, run outside the runner's transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS job_principal_id ON job(principal_id);
