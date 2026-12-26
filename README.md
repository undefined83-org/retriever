# Retriever

**Self-hosted, decision-aware RAG and MCP server for teams — NextAO's optional drop-in org-RAG companion.**

Bring your own docs, Postgres (`pgvector`), and OIDC. **Zero internal datasets, embeddings, or database contents are included.** Zero telemetry by default.

## Why Retriever?

- **Decision-aware Knowledge Records (`supersede_record`):** store standing rules, policies, and ADRs with scopes and effective dates. When a newer decision replaces an older one, the old record is automatically marked superseded and hidden from default search while keeping audit history.
- **Prompt-injection & evidence hygiene:** responses carry `content_trust: "untrusted_evidence"`, plus explicit `no_match`, `low_confidence`, and `stale_citation` flags.
- **Zero per-query API cost by default:** `SEARCH_BACKEND=local` uses baked ONNX embeddings (`bge-small-en-v1.5`) and a local ColBERT reranker (`answerai-colbert-small-v1`). Optional `SEARCH_BACKEND=openrouter` supports paid Voyage 4 + `rerank-2.5`.
- **Reusable CI sync:** incremental Markdown syncing with ETag checks via `.github/actions/sync-docs/action.yml`.

## 60-second Docker quickstart

```sh
curl -fsSLO https://raw.githubusercontent.com/undefined83-org/retriever/main/docker-compose.yml
curl -fsSLO https://raw.githubusercontent.com/undefined83-org/retriever/main/.env.example
cp .env.example .env
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" .env
docker compose up -d
# http://localhost:3000/mcp
```

## Connect AI coding agents over MCP

```json
{
  "mcpServers": {
    "retriever": {
      "type": "http",
      "url": "https://retriever.example/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_RETRIEVER_TOKEN"
      }
    }
  }
}
```

- **Claude Code:** `claude mcp add --transport http retriever https://retriever.example/mcp --header "Authorization: Bearer YOUR_RETRIEVER_TOKEN"`
- **Cursor / Codex:** add the JSON snippet above to `.cursor/mcp.json` or your Codex MCP settings.

## Sync docs from GitHub Actions

```yaml
- uses: undefined83-org/retriever/.github/actions/sync-docs@main
  with:
    retriever-url: https://retriever.example/mcp
    token: ${{ secrets.RETRIEVER_TOKEN }}
    collection: docs
    docs-dir: docs/src/content/docs
```

## Try it with synthetic sample docs

This repo ships a synthetic example under `sample-docs/` so you can test `ingest_text`, `search`, `upsert_record`, and `supersede_record` immediately after startup.

## Security

Report security issues privately via GitHub **Private Vulnerability Reporting** on this repository.

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0`).
