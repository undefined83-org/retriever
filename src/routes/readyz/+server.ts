import { pool } from '#lib/server/db';
import { log } from '#lib/server/log';
import { migrationsAtHead } from '#lib/server/migrations';

export const GET = async () => {
  let stage = 'database';
  try {
    await pool.query('SELECT 1');
    stage = 'migrations';
    if (!(await migrationsAtHead())) throw new Error('Migrations behind');
    return new Response('ready\n');
  } catch (err) {
    log.warn({ err, stage }, 'readiness_failed');
    return new Response('not ready\n', { status: 503 });
  }
};
