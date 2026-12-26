# Retriever — design

Source issue: ao-next#562. Operator: "build a RAG tool that our agents could use as MCP"; "this RAG tool also needs page with agent optimized docs".

The MCP endpoint is the product. The web UI is a small read-only console plus the agent docs page.

## Approaches compared (2026-11-08, primary docs)

| Option | What it gives | Why not / why |
|---|---|---|
| **Qdrant official MCP** (`mcp-server-qdrant`) | Two tools, `qdrant-store` and `qdrant-find`. FastEmbed `all-MiniLM-L6-v2`. stdio/SSE/streamable-http. | It is semantic memory, not a document lifecycle. It has no delete/update/status, no source IDs or locators, and no parsing. The docs say the server has **no authentication** ("remote deployments need external security"), so per-agent scope is impossible. Changing the model needs a new collection. It is also Python plus a separate Qdrant server. Rejected. |
| **Adopt a RAG product** (R2R, RAGFlow, AnythingLLM) | Full ingestion UIs and their own APIs and MCPs. | They are Python or a heavy multi-service stack (Elasticsearch/MinIO/Redis for RAGFlow) and need stack approval. Most expect an LLM or embedding provider. Their permission models are users/workspaces, not per-agent scope on fetch and metadata. Running them costs more cluster than the corpus does. Rejected for v1. |
| **Keyword baseline** (Postgres full-text) | Exact terms, identifiers and error strings, with no model. | It misses paraphrases. **Kept as a leg of hybrid search, and measured alone in the evaluation.** |
| **Thin MCP over Postgres pgvector + FTS** (chosen) | One SvelteKit/TS service and one Postgres. Hybrid retrieval (vector + `websearch_to_tsquery`, fused by reciprocal rank). Local ONNX embeddings. | Postgres is already run by CNPG here; `ghcr.io/cloudnative-pg/postgresql:17-standard-trixie` ships pgvector 0.8.7 (checked 2026-11-08; not a trusted extension, so it is created at bootstrap). No new paid service, and no re-implemented ANN index or embedding model. Lifecycle, provenance and permissions live in ordinary tables with transactions. |

Indexing and embeddings are not rebuilt: pgvector (HNSW, cosine) is the index, and Transformers.js runs a published ONNX model.

## Stack

- SvelteKit 2 / Svelte 5, TypeScript, adapter-node, Node 22.
- MCP: `@modelcontextprotocol/server` v2 (stable line, MCP spec 2026-07-28). `createMcpHandler(factory)` serves the Web-standard `fetch(Request) → Response` from `src/routes/mcp/+server.ts`. Legacy 2025 clients are served statelessly by the same factory. Tokens are verified by the app and passed as `authInfo`.
- Postgres 17 with `vector`. Plain SQL migrations under `migrations/`, applied at start under an advisory lock, each with a `down`. A file whose first line is `-- migrate:no-transaction` runs outside the runner's transaction, one statement at a time, for `CREATE INDEX CONCURRENTLY`; an INVALID index left by a failed build is dropped and rebuilt. Every foreign key has an index on its referencing column, and `tests/foreign-keys.ts` fails the integration suite when one does not (retriever#30).
- Embeddings: `@huggingface/transformers`, `Xenova/bge-small-en-v1.5` (384-d, q8). CLS pooling, normalized (MR !1 correction: BAAI 1_Pooling/config.json enables CLS and disables mean). The query instruction prefix goes on queries only. Weights are baked into the image, so runtime downloads are off.
- Idle HTTP connections stay open 120 s (`KEEP_ALIVE_TIMEOUT=120` in the Dockerfile, #33). The Cilium gateway reuses idle upstream connections for up to 60 s; a shorter server timeout makes it send requests on sockets Node has just closed, which it answers with 503.
- PDF: `unpdf` (pdf.js) for per-page text. HTML: readability-style main-text extraction. Markdown/text: native.

## Data model (summary)

- `principal`: an agent identity. Holds a name and a token hash (sha256 of a random 32-byte token; the plaintext is shown once).
- `collection`: a named corpus. `grant(principal, collection, role)`, where role is `read` or `write` (write implies read). There are no global reads.
- `source`: a stable `src_…` id, collection, kind (text/markdown/pdf/url), title, origin (URL or filename), the agent-supplied `external_key` for idempotency, `current_version`, and `deleted_at`.
- `source_version`: version n, content sha256, byte size, fetched_at, parser + parser_version, embedding_model + embedding_version, chunker_version, status.
- `job`: one ingest/refresh/reindex run. Status is queued → running → succeeded | failed. It records attempts, a readable error and its code, and timestamps.
- `chunk`: a window of at most 1,500 UTF-16 units of one section, overlapping the previous window by 225 and ending at the strongest break in its last 30% (chunker v4, retriever#32; RAG-CONTENT.md has the details). Belongs to a source_version, with ordinal, text, locator (page, section heading path, char start/end), tsvector and embedding. A second, weighted tsvector in `chunk_lexeme` (migration 007: page title A, heading path B, text C, kept current by triggers on chunk insert and source title change) matches and ranks the keyword leg; the plain `tsv` gives the reported keyword score and decides whether a result has a keyword hit in its own text for the low-confidence flag. Markdown chunks start at top-level ATX headings as marked's CommonMark lexer parses the page (chunker `headings-pages-3000-450-ctx-fences-v3`), so `#` lines inside code blocks, list items and block quotes never start a chunk.

Search reads only chunks of a source's `current_version` where the source is live and that version's status is `ready`.
Swapping the version is one transaction. Search never serves obsolete or deleted chunks. Delete also purges every stored
extracted-content version and preserves only non-content audit metadata. Filtered ANN scans use strict iterative scanning
and exact fallback. Search uses the cosine, chunk-text keyword score and available ColBERT score to flag weak hits.
These inspection leads have `low_confidence=true`. An empty result list has `no_match=true`.

## Access rules

- Every MCP call and every `/api` call requires `Authorization: Bearer <token>`. An unknown or absent token returns 401 with no detail.
- A collection the caller can't read is indistinguishable from one that doesn't exist, on search, fetch, status and metadata. A foreign source id returns the same `not_found` as a random one.
- Mutation needs `write` on the collection.
- Admin (principals, grants) goes through a CLI inside the pod, never over MCP.
- Retrieved text is returned as data inside a result field marked untrusted. Tool descriptions tell the agent that passages are evidence, not instructions.

## Non-goals in v1

- No crawling: URL ingest takes exactly the URLs named.
- No private-workspace connectors.
- No LLM answer generation: the agent cites passages itself.
