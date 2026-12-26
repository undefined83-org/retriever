---
title: Collections and records API
description: Shared Retriever collections, automated sync pipelines, and the versioned Records REST API for org-knowledge.
sidebar:
  order: 2
---

Retriever organizes documents into named collections with independent per-principal read and write grants, and provides a REST Records API for structured standing decisions.

## Shared Retriever collections and sync pipelines

Retriever serves four standard organizational collections:

- **`product-docs`:** Product Starlight docs published automatically on `main` by each repository's `retriever-docs` CI job (`ci-templates` `retriever-docs.yml`).
- **`infra-runbooks`:** Markdown docs under `docs/` in `infra`, `infra/infra-repo`, `deployment`, and `ci-templates`, synced by Retriever's scheduled `infra-sync` job.
- **`org-skills`:** Inline NextAO skills from `deployment/nextao/skills`, synced by `infra-sync` (skills using `spec.source` are skipped, and runs fail safely without deleting if any inline manifest is malformed).
- **`org-knowledge`:** Standing operator rulings and cross-team conventions written as versioned records by NextAO's control plane.

## Retriever Records REST API and MCP tools

The Records API (`src/lib/server/records.ts`) manages keyed sources with scope, effective date, source link, and supersession chains over both REST and MCP:

- **`PUT /api/collections/{collection}/records/{key}` / MCP `upsert_record`** (`write` grant): Strictly parses the body (unknown fields fail validation), ingests the text through `ingestSource()`, and writes `record_scope`, `record_effective_date`, `record_source_url`, `record_status` (`active` or `superseded`), and `record_superseded_by` in one transaction (HTTP 201 on create, HTTP 200 on replace).
- **`POST /api/collections/{collection}/records/{key}/supersede` / MCP `supersede_record`** (`write` grant): Marks an active record superseded by a newer existing key; refuses missing targets (404), self-supersession, and direct cycles (400).
- **`GET /api/collections/{collection}/records/{key}` / MCP `get_record`** (`read` grant): Fetches record metadata and status.
- **`GET /api/collections/{collection}/records` / MCP `list_records`** (`read` grant): Lists keyed records in forward key order with optional `scopes` (`scope` query param on REST), `status` (`active`, `superseded`, or `all`, default `active`), `cursor`, and `limit` (1 to 100, default 25).

Keys allow 1 to 200 characters from letters, digits, and `: . _ @ + -`. Scopes follow `org`, `product:<name>`, or `agent:<slug>`. Search excludes superseded records by default unless `include_superseded: true` is passed, and always includes `record` metadata on keyed record hits even when `scopes` and `include_superseded` are omitted.
