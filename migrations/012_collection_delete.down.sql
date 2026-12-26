-- Drop the deletion marker. Purged source content and revoked grants cannot be recovered by rollback.
-- Block concurrent scope writers while stripping admin. Bound the work while the write lock is held.
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '2s';
LOCK TABLE principal IN SHARE ROW EXCLUSIVE MODE;
UPDATE principal SET scopes=array_remove(scopes,'admin') WHERE 'admin'=ANY(scopes);
-- squawk-ignore ban-drop-constraint -- restore the previous check atomically after stripping admin
ALTER TABLE principal DROP CONSTRAINT IF EXISTS principal_scopes_check,
  ADD CONSTRAINT principal_scopes_check CHECK (scopes <@ ARRAY['provision']::text[]) NOT VALID;
-- squawk-ignore ban-drop-column -- run before deploying an older release; it never reads the column
ALTER TABLE collection DROP COLUMN IF EXISTS deleted_at;
