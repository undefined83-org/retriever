-- Record metadata for shared organizational knowledge (undefined83-org/retriever#34). A source written through
-- PUT /api/collections/{collection}/records/{key} carries its scope, effective date, link and status;
-- search leaves superseded records out by default. Other sources keep NULLs and status 'active'.
-- squawk-ignore require-lock-timeout, require-statement-timeout, prefer-robust-stmts, adding-not-nullable-field -- the runner sets lock_timeout; constant defaults are metadata-only; the runner records the version in the same transaction
ALTER TABLE source
  ADD COLUMN record_scope text,
  ADD COLUMN record_effective_date date,
  ADD COLUMN record_source_url text,
  ADD COLUMN record_status text NOT NULL DEFAULT 'active' CHECK (record_status IN ('active','superseded')),
  ADD COLUMN record_superseded_by text;
