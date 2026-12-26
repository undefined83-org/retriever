---
title: Search, chunking, and ranking
description: How Retriever chunks Markdown, embeds with Voyage 4 or local BGE, runs filtered pgvector HNSW + FTS search, and reranks hits.
sidebar:
  order: 1
---

Retriever combines dense semantic vectors, weighted Postgres full-text search, and reranking to return high-precision evidence chunks without exposing private corpora across principals.

## Retriever Markdown chunking and heading context

Retriever's chunker (`headings-pages-1500-225-ctx-fences-snap-v4`) parses Markdown with `marked`'s CommonMark lexer so `#` lines inside fenced code, indented code, list items, or block quotes never split sections. Each section is windowed up to 1,500 UTF-16 units with 225-unit overlap, snapping cuts to blank lines, line ends, sentence ends, or spaces in the last 30% of the window.

Before embedding, Retriever prepends `contextPrefix(title, heading_path)` (capped at 48 model tokens) to each chunk's embedder input while keeping `chunk.text` and citation offsets untouched. Keyword search matches `chunk_lexeme` (weighted title A, heading path B, text C) and reports exact body hits from plain `chunk.tsv`.

## Local BGE and OpenRouter Voyage 4 backends

Retriever supports two embedding and rerank backends reported in `index.embedding_model` and `index.reranker`:

- **Local ONNX backend (default and automatic fallback):** Uses baked-in `Xenova/bge-small-en-v1.5` (384-d, q8, CLS-normalized) with late-interaction reranking via `answerdotai/answerai-colbert-small-v1` (int8 token vectors in `chunk_tokens`, scored over the top 20 per-page candidates). When `RETRIEVER_WORKER=off` and OpenRouter is serving searches, web pods avoid loading the ~300 MiB local models until a fallback needs them.
- **OpenRouter Voyage 4 backend (`SEARCH_BACKEND=openrouter` with `OPENROUTER_API_KEY`):** Embeds into `chunk.embedding_v4` (1,024-d HNSW cosine) and reranks via `mongodb/rerank-2.5` (stepping down to `voyage-4-lite` and `mongodb/rerank-2.5-lite` above `OPENROUTER_TIER1_USD`, default `$7.50`, and pausing OpenRouter at `OPENROUTER_CAP_USD`, default `$10`). Every OpenRouter call sends `provider: { data_collection: "deny" }`, and failed calls fall back immediately to local vectors for 60 seconds.

## Filtered HNSW search, adaptive cuts, and confidence floors

Filtered pgvector HNSW scans use transaction-local `strict_order`, `ef_search=200`, `max_scan_tuples=200000`, and `scan_mem_multiplier=4`, falling back to a `MATERIALIZED` pre-filtered exact scan when fewer than 50 candidates survive.

Without `top_k`, Retriever returns an adaptive slice (`src/lib/server/adaptive.ts`): from the 20 best-ranked chunks, at most 2 per page, keeping 3 to 12 hits and stopping when cosine drops more than 0.07 below the top hit. Confidence floors default to `SEMANTIC_FLOOR=0.71` / `RERANK_CONFIDENCE_FLOOR=0.945` (local) and `V4_SEMANTIC_FLOOR=0.42` / `V4_RERANK_FLOOR=0.68` with `V4_RERANK_COSINE_WEIGHT=0.4` (Voyage 4), plus `KEYWORD_FLOOR=0.01` for body keyword hits.
