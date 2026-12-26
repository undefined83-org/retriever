# Welcome to Retriever (Synthetic Example)

This is a synthetic sample document bundled with Retriever's public snapshot. Replace it with your own team docs, runbooks, and architecture decisions.

## Example decision workflow

1. Store an active decision with `upsert_record` (`scope: "org"`, `key: "cache-backend"`, `"Redis"`).
2. Later replace it with `supersede_record` (`"Postgres"`).
3. Default `search` returns only the current active decision (`Postgres`), hiding the superseded `Redis` record unless `include_superseded: true` is passed.
