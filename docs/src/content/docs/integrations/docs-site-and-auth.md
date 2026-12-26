---
title: Docs site, sign-in, and provisioning
description: Retriever's built-in human docs portal at /, Zitadel or GitLab sign-in, reader provisioning API, and Observatory telemetry.
sidebar:
  order: 1
---

Alongside `/mcp`, Retriever serves a human documentation browser at `/` and administrative HTTP endpoints for automated agent reader provisioning and collection deletion.

## Retriever built-in human knowledge and docs site

`/` renders the unified **Search-First Knowledge Rail** behind Zitadel or GitLab sign-in: a collapsible left sidebar (slide-over drawer on phone) covering **Search**, all configured `DOCS_SITE_COLLECTIONS` (default `product-docs,infra-runbooks,org-skills,org-knowledge`), and **Operations** (**Search Quality** at `/quality` and **Sources & Jobs** at `/jobs`).

- `/` lands directly on cross-collection search (`auto` hybrid, `keyword`, `semantic` with `confident_only` filtering), collection filter pills, recently updated matches, and compact cards for recent standing decisions and 7-day search health.
- `/c/<collection>` browses `product-docs`, `infra-runbooks`, `org-skills`, or any other configured collection; `/p/<project>/<path>/` renders GitLab/GitHub product docs pages and `/s/<id>/` renders any indexed source or standing decision.
- `/decisions` lists keyed `org-knowledge` records with scope (`org`, `product:*`, `agent:*`) and `Include superseded` filters.
- `/quality` shows 7-day search confidence, p95 latency, and recent `no_match` / `low_confidence` queries; `/jobs` shows scheduled URL refresh status (with a manual Refresh trigger) and recent ingest jobs. Legacy `/console` remains available for bearer-token access.

Reads execute through the disabled `__retriever_docs_site__` principal (no token, read grants refreshed idempotently). Rendered pages support interactive pan/zoom Mermaid and Excalidraw diagrams (sanitized against external links and non-local SVG references) and Starlight MDX components (`LinkCard`, `CardGrid`, `Card`, `Steps`, `Tabs`/`TabItem`, `Aside`).

## Sign-in and Observatory telemetry

Human docs-site sign-in uses GitLab OAuth via `@retriever/auth` (`GITLAB_CLIENT_ID`, `GITLAB_CLIENT_SECRET`, and 32+ character `SESSION_SECRET`), admitting only the operator (`issuer: https://gitlab.example`, `subject: 34`) with sessions persisted in `auth_session` and `auth_login_state`. If those variables are unset, `/auth/login` returns HTTP 503 while `/console`, `/mcp`, and `/docs` keep working.

With `ZITADEL_ISSUER`, `ZITADEL_CLIENT_ID` and `ZITADEL_CLIENT_SECRET` also set, the same button signs in through Zitadel instead. Remove them to go back to GitLab. Only the operator is admitted either way.

Agents can open the docs site in a browser as themselves. List their Zitadel machine users in `ZITADEL_AGENTS` and set `ZITADEL_PROJECT_ID`. An agent then sends `POST /auth/agent-session` with `Authorization: Bearer <Zitadel JWT access token>` and gets a 204 with the session cookie. The session ends after 15 minutes, and each one is logged as `zitadel_agent_signed_in`. The token needs the project role `user`.

The browser sends page views, request metadata, errors, and fixed screen-name view events (with screen recording off) to Observatory via `static/observatory/collector.iife.js` (`0.2.0`).

## Automated reader provisioning API

`PUT /api/admin/readers/{agent}` (requires a principal with the `provision` scope) creates `product-docs-reader-{agent}` with `read` grants on `product-docs`, `infra-runbooks`, `org-skills`, and `org-knowledge` and returns its plaintext token once (HTTP 201). Repeating the call returns HTTP 200 `{ exists: true }` without a token and ensures all four reader grants exist; `?rotate=true` issues a new token immediately and re-enables a disabled reader.

`{agent}` must be 2 to 48 characters (`a-z`, `0-9`, inner `-`). Callers without `provision` receive HTTP 403, targets with scopes or `write` grants receive HTTP 403, and missing collections return HTTP 404.
