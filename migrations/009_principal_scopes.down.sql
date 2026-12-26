-- Rolls back ao-next#1251: drops the principal service scopes. Run it only from the 009 image before
-- deploying an older one; older releases never read the column.
-- squawk-ignore require-lock-timeout, require-statement-timeout, ban-drop-column -- the runner sets lock_timeout; only releases before 009 run after this
ALTER TABLE principal DROP COLUMN IF EXISTS scopes;
