-- Usage and quality data (retriever#10): one row per tool call or site search, so the
-- operator can see whether Retriever is used and whether its answers are any good.
-- Holds the query text and the top results' citations, never ingested content.
-- Rows older than USAGE_RETENTION_DAYS (default 180) are pruned by the worker.
CREATE TABLE usage_event (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 at timestamptz NOT NULL DEFAULT now(),
 principal text NOT NULL,
 surface text NOT NULL CHECK (surface IN ('mcp', 'site')),
 tool text NOT NULL,
 ok boolean NOT NULL,
 error_code text,
 latency_ms integer NOT NULL,
 collections text[],
 query text,
 params jsonb NOT NULL DEFAULT '{}',
 result_count integer,
 top_score double precision,
 top_semantic double precision,
 low_confidence boolean,
 no_match boolean,
 results jsonb
);
CREATE INDEX usage_event_at ON usage_event (at);
