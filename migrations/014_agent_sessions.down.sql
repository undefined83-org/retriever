-- Rolls back migration 014. Agent sessions are deleted first: without the column they would last like a person's.
-- squawk-ignore require-lock-timeout, require-statement-timeout, ban-drop-column -- the runner sets lock_timeout; only releases before 014 run after this
DELETE FROM auth_session WHERE expires_at IS NOT NULL;
ALTER TABLE auth_session DROP COLUMN IF EXISTS expires_at;
