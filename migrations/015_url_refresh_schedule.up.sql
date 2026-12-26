-- Scheduled URL refresh metadata and disabled scheduler principal (upstream-tracker#40).
-- Adds nullable scheduling/HTTP validator columns plus a constant-default failure counter
-- (metadata-only on Postgres 17) and a disabled principal for system-queued refresh jobs.
-- squawk-ignore require-lock-timeout, require-statement-timeout, prefer-robust-stmts, adding-not-nullable-field -- the runner sets lock_timeout; constant defaults are metadata-only; the runner records the version in the same transaction
ALTER TABLE source
  ADD COLUMN refresh_interval_seconds integer,
  ADD COLUMN next_refresh_at timestamptz,
  ADD COLUMN http_etag text,
  ADD COLUMN http_last_modified text,
  ADD COLUMN last_refresh_at timestamptz,
  ADD COLUMN last_refresh_error text,
  ADD COLUMN consecutive_refresh_failures integer NOT NULL DEFAULT 0;

-- No usable token: random hash nobody holds, and disabled_at prevents authentication.
INSERT INTO principal(name, token_sha256, disabled_at)
VALUES (
  '__retriever_url_scheduler__',
  encode(sha256(convert_to(gen_random_uuid()::text || clock_timestamp()::text, 'UTF8')), 'hex'),
  now()
);
