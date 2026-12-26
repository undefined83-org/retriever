-- migrate:no-transaction
-- Drops the due-refresh index concurrently (upstream-tracker#40).
-- squawk-ignore ban-concurrent-index-creation-in-transaction, require-lock-timeout, require-statement-timeout -- no-transaction file; the runner sets lock_timeout
DROP INDEX CONCURRENTLY IF EXISTS source_due_refresh_idx;
