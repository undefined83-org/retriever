---
title: Settings reference
description: Environment variables validated by src/lib/server/config.ts for Retriever web server, worker, URL scanning, and OpenRouter.
sidebar:
  order: 1
---

Retriever validates every environment variable at startup in `src/lib/server/config.ts`; no other source file reads `process.env`. Blank values count as unset, and invalid or missing required settings fail startup without printing secret values.

## Core runtime and docs-site settings

| Setting | Default | Purpose |
|---|---|---|
| `NODE_ENV` | `development` | `production` uses built workers, forbids model downloads, and requires `DATABASE_URL` and `ORIGIN` |
| `DATABASE_URL` | none | Postgres 17 + `pgvector` connection string (required in production) |
| `ORIGIN` | `http://localhost:5173` (dev) | Public HTTPS origin for OAuth callbacks, MCP origin checks, and docs links |
| `RETRIEVER_WORKER` | `on` | Set `off` on web pods when a dedicated `retriever-worker` Deployment runs ingest jobs |
| `MODELS_DIR` | `.models` (`/app/models` in image) | Directory holding baked-in ONNX embedding and reranker model files |
| `ONNX_THREADS` | `os.availableParallelism()` | ONNX Runtime threads per model invocation (honours container CPU limits) |
| `METRICS_PORT` | none | Private port serving Prometheus `/metrics` (`9464` in production); unset disables metrics |
| `OBSERVATORY_ENDPOINT` | none | Optional HTTPS collector endpoint for browser telemetry; empty sends zero telemetry |
| `OBSERVATORY_APP_KEY` | none | Optional browser collector app key (set together with `OBSERVATORY_ENDPOINT`) |
| `DOCS_SITE_COLLECTIONS` | `product-docs,infra-runbooks,org-skills,org-knowledge` | Comma-separated collections shown on the `/` human knowledge and docs site |
| `USAGE_RETENTION_DAYS` | `180` | Days `usage_event` rows are kept before hourly `usage-prune` removal |
| `LOG_LEVEL` | `info` | Pino JSON log level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`) |
| `BUILD_SHA` | `development` | Commit SHA displayed in `/docs` |
| `GITLAB_CLIENT_ID` / `GITLAB_CLIENT_SECRET` / `SESSION_SECRET` | none | GitLab OAuth and 32+ char cookie signing secret for `/` operator sign-in |
| `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | none | Generic OIDC issuer (HTTPS) and client credentials for self-hosted SSO |
| `OIDC_AUTHORIZATION_URL` / `OIDC_TOKEN_URL` / `OIDC_JWKS_URL` | none | Explicit HTTPS endpoints for generic OIDC (no runtime discovery) |
| `OIDC_ALLOWED_SUBJECTS` | none | Comma-separated OIDC `sub` allowlist, or `*` for any verified user (empty denies all) |

## Retrieval confidence floor settings

| Setting | Default | Purpose |
|---|---|---|
| `SEMANTIC_FLOOR` | `0.71` | Local BGE cosine floor when rerank did not run (`-1` to `1`) |
| `KEYWORD_FLOOR` | `0.01` | Minimum body `tsv` keyword score conferring confidence in hybrid/semantic modes |
| `RERANK_CONFIDENCE_FLOOR` | `0.945` | Local ColBERT cosine-adjusted MaxSim confidence floor (`-1` to `1`) |
| `RERANK_CONFIDENCE_COSINE_WEIGHT` | `0.4` | Weight of cosine margin when adjusting ColBERT MaxSim (`0` to `1`) |
| `V4_SEMANTIC_FLOOR` | `0.42` | Voyage 4 cosine confidence floor when OpenRouter rerank did not run |
| `V4_RERANK_FLOOR` | `0.68` | Cosine-adjusted OpenRouter rerank confidence floor without a keyword match |
| `V4_RERANK_COSINE_WEIGHT` | `0.4` | Weight of the Voyage 4 cosine margin around `V4_SEMANTIC_FLOOR` when adjusting OpenRouter rerank relevance |

## Rate limit settings

| Setting | Default | Purpose |
|---|---|---|
| `RATE_LIMIT_READS_PER_MIN` | `60` | Per-principal read requests allowed per minute for standard principals |
| `RATE_LIMIT_WRITES_PER_MIN` | `20` | Per-principal mutation requests allowed per minute for standard principals |
| `RATE_LIMIT_SYNC_PRINCIPALS` | none | Comma-separated principal names using the batch CI sync rate-limit tier (for example `infra-docs-sync,docs-ingest-ci`) |
| `RATE_LIMIT_SYNC_READS_PER_MIN` | `600` | Per-principal read requests allowed per minute for sync principals |
| `RATE_LIMIT_SYNC_WRITES_PER_MIN` | `300` | Per-principal mutation requests allowed per minute for sync principals |

## URL scanning, Firecrawl, and OpenRouter settings

| Setting | Default | Purpose |
|---|---|---|
| `LLM_FIREWALL_URL` | `http://llm-firewall.llm-firewall.internal.example:8080` | Base URL for `POST /v1/scan` |
| `LLM_FIREWALL_RETRIEVER_TOKEN` | none | Bearer token for `llm-firewall` (required in production; fails closed when missing) |
| `LLM_FIREWALL_REJECT_WARN` | `off` | Set `on` to reject `warn` verdicts alongside `hold` and `block` |
| `LLM_FIREWALL_MAX_CHARS` | `90000` | Chunk size per firewall scan request (below firewall's 100,000 limit) |
| `FIRECRAWL_URL` / `FIRECRAWL_API_KEY` | none | Optional self-hosted Firecrawl fallback (`POST /v1/scrape`) for script-rendered HTML |
| `OPENROUTER_API_KEY` / `OPENROUTER_URL` | none / `https://openrouter.ai/api/v1` | Shared OpenRouter API credentials for Voyage 4 embeddings and rerank |
| `SEARCH_BACKEND` | `local` | Set `openrouter` to search Voyage 4 vectors once <=1% of current chunks lack them |
| `OPENROUTER_TIER1_USD` / `OPENROUTER_CAP_USD` | `7.5` / `10` | Monthly spend thresholds for lite downgrade and fallback to local models |
| `OPENROUTER_RERANK_MODEL` / `OPENROUTER_RERANK_LITE_MODEL` | `mongodb/rerank-2.5` / `mongodb/rerank-2.5-lite` | Rerankers below and above `OPENROUTER_TIER1_USD` |
| `OPENROUTER_ZDR` | `off` | Require zero-data-retention endpoints (stops Voyage 4 path while no Voyage 4 ZDR exists) |
