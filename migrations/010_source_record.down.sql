-- Rolls back undefined83-org/retriever#34: drops the record metadata. Run it only from the 010 image before
-- deploying an older one; older releases never read these columns. Superseded records become
-- searchable again after the rollback.
-- squawk-ignore require-lock-timeout, require-statement-timeout, ban-drop-column -- the runner sets lock_timeout; only releases before 010 run after this
ALTER TABLE source
  DROP COLUMN IF EXISTS record_superseded_by,
  DROP COLUMN IF EXISTS record_status,
  DROP COLUMN IF EXISTS record_source_url,
  DROP COLUMN IF EXISTS record_effective_date,
  DROP COLUMN IF EXISTS record_scope;
