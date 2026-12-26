---
title: Local development and evaluation
description: Local Postgres setup, model downloads, test suites, rag-lint, golden evaluations, and Starlight docs builds for Retriever.
sidebar:
  order: 1
---

Retriever targets Node 22 (`>=22.17 <23`) and Postgres 17 with `pgvector`. Integration, E2E, and evaluation tests require a dedicated database whose name ends in `_test`.

## Setting up a local Retriever database and models

Start a local `pgvector` test container, install dependencies, download the local ONNX models (~34 MB into `.models`), migrate, and start the dev server:

```sh
docker run -d --rm --name retriever-pg-test \
  -e POSTGRES_PASSWORD=test -e POSTGRES_DB=retriever_test \
  -p 127.0.0.1:55433:5432 pgvector/pgvector:0.8.1-pg17
export DATABASE_URL=postgres://postgres:test@127.0.0.1:55433/retriever_test
export TEST_DATABASE_URL="$DATABASE_URL"
export ORIGIN=http://localhost:5173
npm ci
npm run models
npm run migrate
npm run dev
```

## Running checks, tests, and evaluations

Run the full verification loop before opening or merging a change:

```sh
npm run check
npm run settings-docs -- --check
npm test
npm run build
npm run e2e
npm run eval
npm run rag-lint -- CLAUDE.md README.md RAG-CONTENT.md docs eval src/lib/docs
```

`npm run settings-docs -- --check` verifies `README.md`'s generated settings table matches `src/lib/server/config.ts`. `npm run eval` runs both synthetic regressions and the frozen 150-query public SciFact held-out benchmark. Live golden evaluations (`eval/golden/<collection>/questions.jsonl`) run via the `golden-eval` CI job against `https://retriever.example/mcp`.

## Building and updating Retriever Starlight docs

Retriever's Starlight documentation site lives under `docs/`, publishes to GitLab Pages on `main`, and syncs to Retriever's own `product-docs` collection via `retriever-docs`:

```sh
cd docs
npm ci
npm run dev      # preview at http://localhost:4321
npm run build    # checks internal links and Mermaid diagrams
```

Every Markdown page under `docs/` is also checked by CI's `rag-lint` job (`RAG-CONTENT.md`): give each section a unique subject-named heading, open with the subject's name rather than a pronoun, and keep sections concise (400 to 1,500 characters).
