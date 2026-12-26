import pg from 'pg';
import type { PoolClient } from 'pg';
import { config } from './config';
import { logInternal } from './errors';
export const pool = new pg.Pool({
  connectionString: config().DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5000,
  statement_timeout: 60_000,
  idle_in_transaction_session_timeout: 60_000,
});
/**
 * Report connection errors instead of crashing. pg detaches the pool's 'error' listener while a
 * client is checked out, so a backend killed mid-checkout (57P01 failover, 25P03 idle in a
 * transaction) emits 'error' on the client itself; with no listener there, Node exits.
 */
export function guardPool(target: pg.Pool, context: string) {
  target.on('error', (error) => logInternal(error, context));
  target.on('connect', (client) => client.on('error', (error) => logInternal(error, context)));
  return target;
}
guardPool(pool, 'db_pool');
/**
 * Roll back after a failure without hiding it. Returns the ROLLBACK error when the connection is
 * unusable, so the caller releases it with that error and pg destroys it instead of pooling an
 * aborted transaction (25P02) or a dead socket.
 */
export async function rollback(db: PoolClient): Promise<Error | undefined> {
  try {
    await db.query('ROLLBACK');
    return undefined;
  } catch (error) {
    logInternal(error, 'db_rollback');
    return error instanceof Error ? error : new Error('rollback_failed');
  }
}
export async function transaction<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  let broken: Error | undefined;
  try {
    await db.query('BEGIN');
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (e) {
    broken = await rollback(db);
    throw e;
  } finally {
    db.release(broken);
  }
}
