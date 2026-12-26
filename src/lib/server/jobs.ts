import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { PgBoss, type Queue } from 'pg-boss';
import { config } from './config';
import { pool, transaction } from './db';
import { log } from './log';

/**
 * pg-boss queues (skill background-jobs). The `job` table stays the record the API reports and the
 * KEDA scaler counts; pg-boss decides when and where work runs.
 *
 * - `ingest`: one job per queued `job` row, keyed by source. key_strict_fifo runs one at a time per
 *   source, so the handler takes that source's oldest pending row itself (worker.ts). A retry holds
 *   back the source's later jobs, as the old claim query did.
 * - `ingest-dead`: an ingest job pg-boss gave up on. Its handler fails the row and unblocks the source.
 * - `token-backfill` and `usage-prune`: schedules; `short` keeps at most one queued.
 * - `maintenance-dead`: failed backfill and prune runs, kept for inspection only.
 */
export const QUEUE = {
  ingest: 'ingest',
  ingestDead: 'ingest-dead',
  backfill: 'token-backfill',
  prune: 'usage-prune',
  urlRefresh: 'url-refresh',
  maintenanceDead: 'maintenance-dead',
} as const;
export const BOSS_SCHEMA = 'pgboss';
/** How long a handler may go without a heartbeat before pg-boss hands its job to another worker. */
export const HEARTBEAT_SECONDS = 60;
const QUEUES: Queue[] = [
  { name: QUEUE.maintenanceDead, policy: 'standard', retentionSeconds: 14 * 86_400 },
  {
    name: QUEUE.ingestDead,
    policy: 'standard',
    retryLimit: 5,
    retryBackoff: true,
    deadLetter: QUEUE.maintenanceDead,
  },
  {
    name: QUEUE.ingest,
    policy: 'key_strict_fifo',
    // The handler fails a row itself after LIMITS.attempts; pg-boss's own limit only covers workers
    // that die before they record anything.
    retryLimit: 10,
    retryDelay: 1,
    retryBackoff: true,
    retryDelayMax: 60,
    heartbeatSeconds: HEARTBEAT_SECONDS,
    expireInSeconds: 3600,
    // Queued work waits behind a source's earlier jobs; keep it far longer than the 14-day default.
    retentionSeconds: 90 * 86_400,
    deadLetter: QUEUE.ingestDead,
  },
  {
    name: QUEUE.backfill,
    policy: 'short',
    retryLimit: 0,
    heartbeatSeconds: HEARTBEAT_SECONDS,
    expireInSeconds: 3600,
    deadLetter: QUEUE.maintenanceDead,
  },
  {
    name: QUEUE.prune,
    policy: 'short',
    retryLimit: 2,
    retryBackoff: true,
    expireInSeconds: 3600,
    deadLetter: QUEUE.maintenanceDead,
  },
  {
    name: QUEUE.urlRefresh,
    policy: 'short',
    retryLimit: 2,
    retryBackoff: true,
    expireInSeconds: 600,
    deadLetter: QUEUE.maintenanceDead,
  },
];
const SCHEDULES = [
  { name: QUEUE.backfill, cron: '* * * * *' },
  { name: QUEUE.prune, cron: '17 * * * *' },
  { name: QUEUE.urlRefresh, cron: '*/5 * * * *' },
];

/** The pg-boss id of a `job` row's ingest job: a UUID from the row id, so enqueueing twice is a no-op. */
export function bossJobId(jobId: string) {
  const h = createHash('sha256').update(`retriever-job:${jobId}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/**
 * `web` supervises (expiry, retention) and fires schedules: the API pod always runs. `worker` (the
 * KEDA-scaled Deployment) and `client` (CLI, tests) only send and work.
 */
export type BossRole = 'web' | 'worker' | 'client';
let instance: { role: BossRole; boss: Promise<PgBoss> } | undefined;
function create(role: BossRole, install = false) {
  const boss = new PgBoss({
    connectionString: config().DATABASE_URL,
    schema: BOSS_SCHEMA,
    // Counts toward the database connection budget next to the app pool's 10.
    max: 3,
    application_name: `retriever-pgboss-${role}`,
    migrate: install,
    createSchema: install,
    supervise: role === 'web',
    schedule: role === 'web',
  });
  boss.on('error', (err) => log.error({ err, role }, 'pgboss_error'));
  return boss;
}
/** The process's one PgBoss, started on first use. The first caller's role wins. */
export function jobBoss(role: BossRole = 'client'): Promise<PgBoss> {
  if (!instance) {
    const boss = create(role);
    instance = { role, boss: boss.start() };
    instance.boss.catch(() => (instance = undefined));
  }
  return instance.boss;
}
/** Stop the process's PgBoss, letting running handlers finish within `timeout` ms. */
export async function stopJobBoss(timeout = 30_000) {
  const current = instance;
  if (!current) return;
  // Handlers still draining keep getting this instance from jobBoss(), never a new one.
  try {
    const boss = await current.boss.catch((err) => {
      log.warn({ err }, 'pgboss_stop_after_failed_start');
      return undefined;
    });
    await boss?.stop({ graceful: true, timeout });
  } finally {
    if (instance === current) instance = undefined;
  }
}

/**
 * The deploy step (scripts/migrate.ts): install or upgrade the pgboss schema, create the queues and
 * the schedules. Safe to run again.
 */
export async function installJobs() {
  const boss = create('client', true);
  await boss.start();
  try {
    for (const q of QUEUES) {
      const { name, policy, ...options } = q;
      // A queue's policy is fixed when it is created; the other options follow this file.
      if (await boss.getQueue(name)) await boss.updateQueue(name, options);
      else await boss.createQueue(name, { policy, ...options });
    }
    for (const s of SCHEDULES) await boss.schedule(s.name, s.cron, null, { tz: 'UTC' });
  } finally {
    await boss.stop({ graceful: false });
  }
}

/** Queue the ingest job of `job` rows written in `db`'s transaction, so they commit or roll back together. */
export async function enqueueIngest(db: PoolClient, rows: { id: string; source_id: string }[]) {
  if (!rows.length) return;
  const boss = await jobBoss();
  await boss.insert(
    QUEUE.ingest,
    rows.map((r) => ({
      id: bossJobId(r.id),
      singletonKey: r.source_id,
      data: { job_id: r.id, source_id: r.source_id },
    })),
    {
      db: { executeSql: (text: string, values?: unknown[]) => db.query(text, values as unknown[]) },
    },
  );
}
/**
 * Queue an ingest job for every pending row that has none. That is a row queued before this version
 * moved claims to pg-boss, one a pod of the old version writes during a rollout, or one whose
 * pg-boss job retention removed. It runs when a worker starts and with every token-backfill run
 * (each minute). Ids derive from the row, so running it again adds nothing.
 */
export async function adoptQueuedJobs() {
  const rows = (
    await pool.query(
      `SELECT id,source_id FROM job WHERE status IN ('queued','running') ORDER BY source_id,version NULLS FIRST,created_at,id`,
    )
  ).rows as { id: string; source_id: string }[];
  if (!rows.length) return;
  const known = new Set(
    (
      await pool.query(
        `SELECT id::text FROM ${BOSS_SCHEMA}.job WHERE name=$1 AND id = ANY($2::uuid[])`,
        [QUEUE.ingest, rows.map((r) => bossJobId(r.id))],
      )
    ).rows.map((r) => r.id as string),
  );
  const missing = rows.filter((r) => !known.has(bossJobId(r.id)));
  if (!missing.length) return;
  await transaction((db) => enqueueIngest(db, missing));
  log.info({ count: missing.length }, 'ingest_jobs_adopted');
}
