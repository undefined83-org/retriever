import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pRetry from 'p-retry';
import type { PoolClient } from 'pg';
import { pool, rollback } from './db';
import { logInternal } from './errors';
export async function migrationFiles() {
  return (await readdir(path.resolve('migrations')))
    .filter((f) => /^\d+_.+\.up\.sql$/.test(f))
    .sort();
}
/**
 * A migration waits at most LOCK_TIMEOUT for a table lock, so the live writes queued behind it wait
 * less than their own deadline (retriever#10), and is retried with growing pauses when a lock was
 * busy (SQLSTATE 55P03).
 */
const LOCK_TIMEOUT = '300ms';
const LOCK_RETRIES = 10;
/** First line of a migration whose statements must run outside a transaction (CONCURRENTLY). */
export const NO_TRANSACTION = '-- migrate:no-transaction';
/** Statements of a no-transaction file: split at a semicolon ending a line, comments dropped. */
export function statements(sql: string) {
  return sql
    .split(/;\s*$/m)
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);
}
async function invalidIndex(db: PoolClient, name: string) {
  const { rows } = await db.query(
    `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = $1 AND c.relnamespace = current_schema()::regnamespace AND NOT i.indisvalid`,
    [name.replaceAll('"', '')],
  );
  return rows.length > 0;
}
export async function migrate(
  direction: 'up' | 'down' = 'up',
  options: { dropAllData?: boolean } = {},
) {
  return pRetry(() => migrateOnce(direction, options), {
    retries: LOCK_RETRIES - 1,
    minTimeout: 500,
    maxTimeout: 5000,
    randomize: true,
    shouldRetry: ({ error }) => (error as { code?: string }).code === '55P03',
  });
}
async function migrateOnce(direction: 'up' | 'down', options: { dropAllData?: boolean }) {
  const db = await pool.connect();
  let broken: Error | undefined;
  let previousTimeout = '60s';
  try {
    previousTimeout = (await db.query('SHOW statement_timeout')).rows[0].statement_timeout;
    // DDL/index builds and advisory-lock waits must not inherit request deadlines.
    await db.query('SET statement_timeout=0');
    await db.query('SELECT pg_advisory_lock(562001)');
    await db.query('BEGIN');
    await db.query(`SET LOCAL lock_timeout='${LOCK_TIMEOUT}'`);
    await db.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const applied = new Set(
      (await db.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name),
    );
    const files = await migrationFiles();
    for (const name of direction === 'up' ? files : [...files].reverse()) {
      if (direction === 'up' ? applied.has(name) : !applied.has(name)) continue;
      if (direction === 'down' && name === '001_core.up.sql' && !options.dropAllData)
        throw new Error('Core rollback deletes all data; pass --drop-all-data explicitly');
      if (direction === 'down' && name === '001_core.up.sql')
        await db.query("SET LOCAL retriever.drop_all_data = 'on'");
      const sql = await readFile(
        path.resolve('migrations', direction === 'up' ? name : name.replace('.up.sql', '.down.sql')),
        'utf8',
      );
      if (sql.startsWith(NO_TRANSACTION)) {
        // CREATE/DROP INDEX CONCURRENTLY cannot run in a transaction: commit what came before,
        // run each statement on its own, then record the file in a new transaction.
        await db.query('COMMIT');
        await db.query(`SET lock_timeout='${LOCK_TIMEOUT}'`);
        try {
          for (const statement of statements(sql)) {
            const built = /^CREATE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+("?\w+"?)/i.exec(statement);
            // A failed concurrent build leaves an INVALID index that IF NOT EXISTS would keep.
            if (built && (await invalidIndex(db, built[1])))
              await db.query(`DROP INDEX CONCURRENTLY IF EXISTS ${built[1]}`);
            await db.query(statement);
          }
        } finally {
          await db.query('RESET lock_timeout');
        }
        await db.query('BEGIN');
        await db.query(`SET LOCAL lock_timeout='${LOCK_TIMEOUT}'`);
      } else await db.query(sql);
      if (direction === 'up')
        await db.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
      else {
        await db.query('DELETE FROM schema_migrations WHERE name=$1', [name]);
        break;
      }
    }
    await db.query('COMMIT');
  } catch (e) {
    broken = await rollback(db);
    throw e;
  } finally {
    // A broken connection is destroyed instead: its session, advisory lock and settings end with it.
    if (!broken)
      try {
        await db.query('SELECT pg_advisory_unlock(562001)');
        await db.query("SELECT set_config('statement_timeout',$1,false)", [previousTimeout]);
      } catch (error) {
        logInternal(error, 'migrate_cleanup');
        broken = error instanceof Error ? error : new Error('migrate_cleanup_failed');
      }
    db.release(broken);
  }
}
/**
 * True when every migration this build ships is applied. A schema that is ahead (a newer release's
 * init container already migrated during an overlapping rollout) still counts: migrations stay
 * compatible with the previous release (skill safe-migrations), so the old pod keeps serving.
 */
export async function migrationsAtHead() {
  const applied = new Set(
    (await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name as string),
  );
  return (await migrationFiles()).every((name) => applied.has(name));
}
