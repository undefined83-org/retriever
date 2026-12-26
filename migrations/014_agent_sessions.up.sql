-- When an agent's short docs-site session ends (apps-gitops#816). NULL for people; older releases never read it.
-- the runner sets lock_timeout; a nullable column without a default is a metadata-only change;
-- the runner records the version in the same transaction.
-- squawk-ignore require-lock-timeout, require-statement-timeout, prefer-robust-stmts
ALTER TABLE auth_session ADD COLUMN expires_at timestamptz;
