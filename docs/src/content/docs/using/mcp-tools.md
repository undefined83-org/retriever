---
title: Using Retriever MCP tools
description: Connecting MCP clients to retriever.example/mcp, ingesting sources, searching collections, and citing evidence.
sidebar:
  order: 1
---

Retriever serves Streamable HTTP MCP (protocol `2026-07-28` with stateless fallback for 2025 clients) at `https://retriever.example/mcp`. Agent-facing live schema docs are also published at `/docs`, `/docs.md`, and `/llms.txt`.

## Connecting an MCP client to Retriever

Request a scoped principal token through IAM or NextAO's reader provisioning API, then register the Streamable HTTP endpoint with `Authorization: Bearer <token>` on every request:

```sh
claude mcp add --transport http retriever https://retriever.example/mcp \
  --header "Authorization: Bearer $RETRIEVER_TOKEN"
```

Legacy session `GET` and `DELETE` requests return HTTP 405 because Retriever runs statelessly with no persistent MCP sessions. Per-principal rate limits (default 60 reads and 20 mutations per minute, or a higher configurable sync tier for batch CI sync principals via `RATE_LIMIT_SYNC_PRINCIPALS`) are shared across all web replicas in the Postgres `rate_bucket` table.

## Retriever MCP tool catalog

Retriever validates every tool call strictly with Zod schemas and rejects unknown arguments (such as singular `collection` instead of `collections`) with MCP `InvalidParams`:

- **Read tools (`read` grant):** `list_collections`, `list_sources`, `get_source`, `get_job`, `search`, `fetch`, `get_record`, and `list_records`.
- **Write tools (`write` grant):** `ingest_text`, `ingest_url`, `ingest_file`, `refresh_source`, `reindex_source`, `delete_source`, `upsert_record`, and `supersede_record`.

Every ingest, refresh, reindex, and `upsert_record` call enqueues an asynchronous `pg-boss` job and returns `{ job_id, source_id, status, deduplicated }`. Poll `get_job` until `status` is `succeeded` before searching the new version. `ingest_url` and `refresh_source` also accept an optional `refresh_interval_seconds` (3,600 to 2,592,000, or `null` to disable) to schedule automatic conditional refreshes.

## Searching collections and interpreting confidence flags

Pass `query` (2 to 5 focused keywords work best), `collections` as an array (for example `["product-docs"]`), optional `mode` (`hybrid`, `keyword`, or `semantic`), optional `project` filter, and optional `top_k`:

```json
{
  "query": "Retriever rate limit per minute",
  "collections": ["product-docs"],
  "mode": "hybrid"
}
```

Retriever sets two explicit evidence-quality signals on every search response:

- **`no_match: true`:** Zero passages matched. Report the missed query and `searched_collections` rather than guessing.
- **`low_confidence`:** Each hit carries its own `low_confidence` flag, and the top-level `low_confidence` is `true` when every returned hit is flagged (capping the response at 3 hits even if a larger `top_k` was requested). Cite only passages with `low_confidence: false` that directly support your claim, and call `fetch` with a `citation_id` whenever you need surrounding source context.
