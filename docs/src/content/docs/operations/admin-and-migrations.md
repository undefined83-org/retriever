---
title: Admin CLI and migrations
description: Managing principals, tokens, grants, bulk reindexing, collection deletion, and reversible SQL migrations in Retriever.
sidebar:
  order: 2
---

Administrative identity and grant operations run exclusively inside the pod through `node build/scripts/admin.js` (never over MCP), because the runtime image is distroless with no shell.

## Managing principals, grants, and usage via admin CLI

Run `kubectl exec -n retriever deploy/retriever -c retriever -- node build/scripts/admin.js <subcommand>`:

```sh
node build/scripts/admin.js principal create agent-example
node build/scripts/admin.js principal create nextao-provisioner --scope provision
node build/scripts/admin.js principal create collection-admin --scope admin
node build/scripts/admin.js principal list
node build/scripts/admin.js principal disable agent-example
node build/scripts/admin.js token rotate agent-example
node build/scripts/admin.js collection create product-docs 'Product documentation'
node build/scripts/admin.js grant agent-example product-docs read
node build/scripts/admin.js revoke agent-example product-docs
node build/scripts/admin.js usage 7
node build/scripts/admin.js usage queries 7
```

`create` and `rotate` print the raw bearer token once and store only its SHA-256 hash. `principal disable` revokes MCP and console access immediately.

## Bulk stale-embedding reindex and collection deletion

After upgrading chunker or embedding versions, queue stale sources with the admin CLI:

```sh
node build/scripts/admin.js reindex --stale-embedding --batch 100 product-docs
```

Each source keeps serving its previous version until the worker swaps its new `current_version` atomically. Bulk reindex invalidates pre-swap `citation_id` values (`stale_citation`); agents recover by searching again.

To retire a collection, send `DELETE /api/admin/collections/{collection}?confirm={collection}` with `Content-Type: application/json` and an `admin`-scoped bearer token. Deletion tombstones sources, cancels pending jobs, purges chunks and stored content versions, revokes grants in one transaction, and reserves the collection name.

## Running and rolling back SQL migrations

Migrations live in `migrations/` with paired `up` and `down` steps; files starting with `-- migrate:no-transaction` execute outside a transaction for `CREATE INDEX CONCURRENTLY`. Every foreign key must have an index (`tests/foreign-keys.ts` and CI `migrations:lint` enforce this).

```sh
node build/scripts/migrate.js up
node build/scripts/migrate.js down                 # reversible single step
node build/scripts/migrate.js down --drop-all-data # required to roll back 001
```

Before rolling the application image back past a migration, run `migrate.js down` from the newer image first so `/readyz` on the older image succeeds immediately.
