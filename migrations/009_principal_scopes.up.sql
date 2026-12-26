-- Service scopes for a principal (ao-next#1251). `provision` lets NextAO's provisioner create and
-- rotate per-agent reader principals through PUT /api/admin/readers/{agent}; it grants no collection.
-- squawk-ignore require-lock-timeout, require-statement-timeout, prefer-robust-stmts -- the runner sets lock_timeout; a constant default is a metadata-only change; the runner records the version in the same transaction
ALTER TABLE principal ADD COLUMN scopes text[] NOT NULL DEFAULT '{}'
  CHECK (scopes <@ ARRAY['provision']::text[]);
