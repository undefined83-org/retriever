-- migrate:no-transaction
-- Partial index for due scheduled URL refreshes (upstream-tracker#40).
-- squawk-ignore ban-concurrent-index-creation-in-transaction, require-lock-timeout, require-statement-timeout -- no-transaction file; the runner sets lock_timeout and builds have no statement deadline
CREATE INDEX CONCURRENTLY IF NOT EXISTS source_due_refresh_idx
  ON source (next_refresh_at)
  WHERE deleted_at IS NULL AND kind = 'url' AND refresh_interval_seconds IS NOT NULL;
