-- Per-principal request budget shared by every API pod (retriever#6), so a rollout with two pods
-- running at once still admits one budget per principal. One row per principal and kind; the
-- state is disposable, so the table is unlogged (no WAL, emptied after a crash or failover).
CREATE UNLOGGED TABLE rate_bucket (
 key text PRIMARY KEY,
 tokens double precision NOT NULL,
 at_ms bigint NOT NULL,
 allowed boolean NOT NULL
);
