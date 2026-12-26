-- Keep the collection row because source tombstones still reference it.
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '2s';
ALTER TABLE collection ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

-- Existing values already satisfy the widened constraint. Enforce it for new writes without scanning.
-- squawk-ignore ban-drop-constraint -- the replacement preserves the allowed values and takes effect atomically
ALTER TABLE principal DROP CONSTRAINT IF EXISTS principal_scopes_check,
  ADD CONSTRAINT principal_scopes_check CHECK (scopes <@ ARRAY['provision','admin']::text[]) NOT VALID;
