-- Search details for usage_event (retriever#32): the project filter, whether a reranker ordered the
-- results, how many chunks were left out, and whether the project filter named an unindexed
-- repository. Nullable: only searches set them, and rows from before this migration keep NULL.
-- squawk-ignore require-lock-timeout, require-statement-timeout, prefer-robust-stmts -- the runner sets lock_timeout; nullable columns without a default are a metadata-only change; the runner records the version in the same transaction
ALTER TABLE usage_event
  ADD COLUMN project text,
  ADD COLUMN rerank boolean,
  ADD COLUMN omitted_count integer,
  ADD COLUMN unindexed_project boolean;
