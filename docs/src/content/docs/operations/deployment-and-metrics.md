---
title: Deployment, probes, and metrics
description: Production web and KEDA worker pods, health/readiness probes, Prometheus metrics, and Alertmanager rules for Retriever.
sidebar:
  order: 1
---

Retriever deploys to the `retriever` Kubernetes namespace from `deployment` (`retriever/release.yaml`) using a distroless Node 22 image (Debian 13, uid `1000`, read-only root filesystem, writable `/tmp`, baked-in ONNX models under `/app/models`).

## Web server, KEDA worker, and graceful shutdown

Production separates request serving from background ingestion:

- **Web deployment (`retriever`):** Runs `node build/scripts/start.js` with `RETRIEVER_WORKER=off` and `KEEP_ALIVE_TIMEOUT=120` (strictly above Cilium Gateway's 60-second idle pool to prevent 503s on reused sockets). Runs `pg-boss` supervision and hourly `usage-prune` (at `:17`).
- **Worker deployment (`retriever-worker`):** Runs `node build/scripts/worker.js` with no HTTP port. KEDA scales it from 0 to 2 replicas while `job` contains `queued` or `running` rows; on `SIGTERM`, the worker drains its active job for up to 30 seconds before exiting.
- **Migrations init container:** Runs `node build/scripts/migrate.js up` once per rollout under a Postgres advisory lock.

## Health checks and rollout compatibility

Retriever exposes two unauthenticated probe endpoints:

- **`/healthz`:** Process liveness probe.
- **`/readyz`:** Verifies Postgres connectivity and checks that every migration shipped in the running build is applied (`readiness_failed` logs `stage: "database"` or `"migrations"`). `/readyz` stays ready when the schema is ahead of the image so old replicas keep serving cleanly during rolling updates.

## Prometheus metrics and alerts

When `METRICS_PORT` is set (production: port `9464`, scraped by `retriever/pod-monitor.yaml`), Retriever serves Prometheus metrics at `/metrics` on that private port only so principal labels stay off the public ingress:

| Metric | Labels | Purpose |
|---|---|---|
| `retriever_requests_total` | `principal`, `surface`, `tool`, `collection`, `status` | All MCP and site calls (`status` is `ok` or error code) |
| `retriever_search_no_match_total` | `principal`, `surface`, `collection` | Successful searches returning zero hits |
| `retriever_search_low_confidence_total` | `principal`, `surface`, `collection` | Successful searches where every hit is flagged low-confidence |
| `retriever_request_duration_seconds` | `surface`, `tool` | Request latency histogram |
| `retriever_url_refreshes_total` | `outcome` | Completed URL refresh jobs (`updated`, `unchanged`, `not_modified`, `failed`) |
| `retriever_scheduled_url_sources` | `collection` | Active URL sources with a configured refresh interval |
| `retriever_stale_url_sources` | `collection` | Scheduled URL sources overdue past 2x their refresh interval (minimum 2 h) |
| `retriever_failing_url_sources` | `collection` | Scheduled URL sources with 3 or more consecutive refresh failures |

Alert rules live in `deployment` (`retriever/monitoring.yaml`): `RetrieverNotRunning`, `RetrieverHighErrorRate`, `RetrieverSearchHighLatency`, `RetrieverFailingUrlSources`, and `RetrieverStaleUrlSources`.
