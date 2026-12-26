-- Rolls back scheduled URL refresh columns and scheduler principal (upstream-tracker#40).
-- Run only from the 015+ image before deploying an older one.
-- squawk-ignore require-lock-timeout, require-statement-timeout, ban-drop-column -- the runner sets lock_timeout; only releases before 015 run after this
DELETE FROM job
  WHERE principal_id = (SELECT id FROM principal WHERE name = '__retriever_url_scheduler__');
DELETE FROM principal WHERE name = '__retriever_url_scheduler__';
ALTER TABLE source
  DROP COLUMN IF EXISTS consecutive_refresh_failures,
  DROP COLUMN IF EXISTS last_refresh_error,
  DROP COLUMN IF EXISTS last_refresh_at,
  DROP COLUMN IF EXISTS http_last_modified,
  DROP COLUMN IF EXISTS http_etag,
  DROP COLUMN IF EXISTS next_refresh_at,
  DROP COLUMN IF EXISTS refresh_interval_seconds;
