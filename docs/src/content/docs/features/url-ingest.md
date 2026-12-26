---
title: URL ingest, Firecrawl, and llm-firewall
description: SSRF-guarded URL fetching, Firecrawl script-shell rendering, and fail-closed llm-firewall scanning in Retriever.
sidebar:
  order: 2
---

Retriever's `ingest_url` and `refresh_source` jobs run inside `retriever-worker` through `fetchPage` (`src/lib/server/page-fetch.ts`), validating outbound addresses, extracting or rendering text, and scanning content before anything is stored or indexed.

## Retriever SSRF guard and URL fetch pipeline

Retriever validates every URL with `resolvePublic` (`src/lib/server/url.ts`), accepting only public global-unicast HTTP(S) addresses and rejecting private ranges, loopback, link-local, mixed public/private DNS answers, embedded private IPv6, credentials, and redirects to private hosts. Fetches pin the validated IP while preserving TLS SNI and `Host`, enforcing a 5-redirect cap, a 10-second deadline, and a 20 MiB response limit.

A failure at any step fails the job, stores nothing from that fetch, and leaves any earlier version of the source serving untouched.

## Firecrawl fallback for script-rendered pages

When `FIRECRAWL_URL` is configured (in-cluster: `http://firecrawl-api.hermes.internal.example:3002`) and static HTML extraction finds no readable text—or fewer than 200 characters while the HTML contains a `<script>` element—Retriever falls back to self-hosted Firecrawl (`POST {FIRECRAWL_URL}/v1/scrape` with `formats: ["markdown", "html"]`, `onlyMainContent: true`, `timeout: 30000`).

Retriever re-validates the input URL before calling Firecrawl and checks reported final URLs (`metadata.url`, `metadata.sourceURL`) against `resolvePublic` afterward. Each Firecrawl attempt has a 60-second timeout (150 seconds total with retries), logging `firecrawl_fallback` on render and failing with `fetch_failed` or `blocked_url` on errors.

## Fail-closed llm-firewall scanning

Retriever scans every fetched URL through `POST {LLM_FIREWALL_URL}/v1/scan` using `Authorization: Bearer {LLM_FIREWALL_RETRIEVER_TOKEN}` before storing chunks:

- **HTML pages:** Scanned twice—raw HTML first (catching hidden comments and CSS-hidden text) and extracted text second. Firecrawl renders scan rendered HTML and Markdown.
- **Plain text, Markdown, and PDFs:** Scanned once as extracted text. Content longer than `LLM_FIREWALL_MAX_CHARS` (default `90000`) is split sequentially so every piece stays under the firewall's 100,000-character ceiling.
- **Verdicts:** `hold` and `block` (and `warn` when `LLM_FIREWALL_REJECT_WARN=on`) fail permanently with `content_blocked` and log `llm_firewall_rejected` without logging page text. Any firewall error, timeout, 401/413, or missing production token fails closed with `scan_unavailable` (retried on network/timeout/408/429/5xx up to 3 job attempts, 60 s per request, 600 s per page).

`ingest_text` and `ingest_file` are trusted caller inputs and bypass `llm-firewall`.

## Scheduled URL refreshes and conditional checks

Callers may pass `refresh_interval_seconds` (between `3600` seconds and `2592000` seconds, or `null` to disable) on `ingest_url` or `refresh_source`. Every 5 minutes, the `pg-boss` `url-refresh` schedule on the always-on web pod queues refresh jobs for due URL sources that have no in-flight job, waking the KEDA-scaled worker Deployment.

During refreshes, Retriever sends stored `If-None-Match` (`ETag`) and `If-Modified-Since` validators when the source's current version already uses the active chunker and embedding model. An HTTP `304 Not Modified` response updates `fetched_at` and advances `next_refresh_at` while skipping Firecrawl rendering, `llm-firewall` scanning, and re-embedding. Consecutive permanent failures increment `consecutive_refresh_failures`, expose the failure code on `get_source`, and advance `next_refresh_at` by the configured interval so broken URLs never hot-loop.
