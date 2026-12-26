---
title: Retriever overview
description: Stack, data model, access rules, and ingestion architecture of Retriever at retriever.example.
sidebar:
  order: 1
---

Retriever is Undefined83's self-hosted retrieval service for agents over Model Context Protocol (MCP), deployed at `https://retriever.example`. Retriever ingests Markdown, plain text, HTML, URLs, and PDFs into per-principal scoped collections, runs hybrid vector and full-text search over Postgres 17 with `pgvector`, and returns verifiable passages with stable citation locators.

## Retriever system topology

```mermaid
flowchart LR
  Agent["Agent / MCP Client"] -->|"POST /mcp (Bearer token)"| Server["Retriever Web (SvelteKit / Node 22)"]
  Human["Operator Browser"] -->|"GitLab OAuth (/)"| Server
  Server -->|"Hybrid pgvector + FTS"| PG["Postgres 17 + pgvector"]
  Server -->|"Enqueue pg-boss ingest"| PG
  PG -->|"KEDA-scaled worker"| Worker["retriever-worker"]
  Worker -->|"Optional SSRF-checked fetch"| FC["Firecrawl / Public URL"]
  Worker -->|"Fail-closed scan"| FW["llm-firewall"]
  Worker -->|"Voyage 4 / local ONNX"| PG
```

Retriever runs on SvelteKit 3 / Svelte 5, TypeScript, `@sveltejs/adapter-node`, Node 22, and Postgres 17 with `pgvector`. Background ingestion, URL refreshes, and backfill jobs run on `pg-boss` inside a KEDA-scaled `retriever-worker` deployment when `RETRIEVER_WORKER=off` on the web pods.

## Retriever data model and atomic publishing

Retriever stores corpus state in five core tables managed by versioned SQL migrations under `migrations/`:

- **`principal` and `grant`:** Each principal holds a name, SHA-256 token hash (raw token shown once), optional CLI-assigned scopes (`provision` or `admin`), and per-collection `read` or `write` grants (`write` implies `read`).
- **`collection`:** Named document corpora with soft deletion (`DELETE /api/admin/collections/{collection}?confirm={collection}`).
- **`source` and `source_version`:** Each source carries a stable `src_...` ID, `external_key` for idempotent replacement, `current_version`, parser/embedder/chunker versions, and optional record metadata (`record_scope`, `record_effective_date`, `record_status`, `record_superseded_by`).
- **`job`:** Tracks `queued`, `running`, `succeeded`, and `failed` ingestion, refresh, and reindex runs with attempt counts and readable error codes.
- **`chunk` and `chunk_tokens`:** Stores section windows (up to 1,500 UTF-16 units with 225-unit overlap), exact character/page/heading locators, full-text `tsv` and weighted `chunk_lexeme` vectors, BGE (`embedding`) and Voyage 4 (`embedding_v4`) vectors, and ColBERT token vectors.

Search reads only chunks belonging to a live source's `current_version` with status `ready`. Swapping `current_version` and deleting obsolete chunks runs inside a single transaction, and deleting a source purges all stored extracted content versions while keeping audit metadata.

## Retriever access control and trust boundary

Every `/mcp` and `/api` call requires `Authorization: Bearer <token>`; missing, disabled, or unknown tokens return HTTP 401 with no detail. Collections a principal cannot read are indistinguishable from nonexistent collections on search, fetch, status, and metadata (`not_found`).

All retrieved passages are returned with `content_trust: "untrusted_evidence"`. Retriever never executes LLM answer generation; callers treat passages strictly as evidence and cite returned citation IDs directly.
