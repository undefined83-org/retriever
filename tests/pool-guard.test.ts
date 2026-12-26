import pg from 'pg';
import { it, expect, afterAll } from 'vitest';
import { requireTestDatabase } from './database';
const database = requireTestDatabase();
const { pool, guardPool, transaction } = await import('../src/lib/server/db');
const test = database ? it : it.skip;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
afterAll(() => pool.end());

// pg detaches the pool's 'error' listener while a client is checked out; without the
// per-client listener these events are unhandled and Node exits (vitest reports them).
test('a checked-out client killed by the server (57P01) does not crash the process', async () => {
  const held = await pool.connect();
  const pid = (await held.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await pool.query('SELECT pg_terminate_backend($1)', [pid]);
  await pause(200);
  await expect(held.query('SELECT 1')).rejects.toThrow();
  held.release(true);
  expect((await pool.query('SELECT 1 AS one')).rows[0].one).toBe(1);
});

test('a checked-out client idle in a transaction (25P03) does not crash the process', async () => {
  const short = guardPool(
    new pg.Pool({ connectionString: database!, max: 1, idle_in_transaction_session_timeout: 200 }),
    'test_pool',
  );
  try {
    const held = await short.connect();
    await held.query('BEGIN');
    await pause(800);
    await expect(held.query('SELECT 1')).rejects.toThrow();
    held.release(true);
    expect((await short.query('SELECT 1 AS one')).rows[0].one).toBe(1);
  } finally {
    await short.end();
  }
});

test('a failed ROLLBACK destroys the client and keeps the original error', async () => {
  const failure = transaction((db) => db.query('SELECT pg_terminate_backend(pg_backend_pid())'));
  await expect(failure).rejects.toMatchObject({ code: '57P01' });
  for (let i = 0; i < 12; i++) expect((await pool.query('SELECT 1 AS one')).rows[0].one).toBe(1);
});

test('a failed statement rolls back and the client goes back to the pool usable', async () => {
  await expect(transaction((db) => db.query('SELECT 1/0'))).rejects.toMatchObject({ code: '22012' });
  for (let i = 0; i < 12; i++)
    expect((await pool.query('SELECT current_setting($1) AS s', ['transaction_isolation'])).rows).toHaveLength(1);
});

test('a live client whose ROLLBACK failed is never pooled (no 25P02 on the next query)', async () => {
  // The socket stays up but ROLLBACK never reaches the server, so the session is still
  // inside the aborted transaction when transaction() releases it.
  const failure = transaction(async (db) => {
    const query = db.query.bind(db) as (...args: unknown[]) => unknown;
    (db as unknown as { query: unknown }).query = (...args: unknown[]) =>
      args[0] === 'ROLLBACK' ? Promise.reject(new Error('rollback_lost')) : query(...args);
    await db.query('SELECT 1/0');
  });
  await expect(failure).rejects.toMatchObject({ code: '22012' });
  // Every pooled connection must be usable: one aborted session would fail with 25P02.
  const checks = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
  try {
    for (const c of checks) expect((await c.query('SELECT 1 AS one')).rows[0].one).toBe(1);
  } finally {
    for (const c of checks) c.release();
  }
});
