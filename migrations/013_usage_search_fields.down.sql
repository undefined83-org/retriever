-- Rolls back migration 013: drops the search details and the values recorded in them. Run it only
-- from the 013 image before deploying an older one; older releases never read these columns.
-- squawk-ignore require-lock-timeout, require-statement-timeout, ban-drop-column -- the runner sets lock_timeout; only releases before 013 run after this
ALTER TABLE usage_event
  DROP COLUMN IF EXISTS project,
  DROP COLUMN IF EXISTS rerank,
  DROP COLUMN IF EXISTS omitted_count,
  DROP COLUMN IF EXISTS unindexed_project;
