import { loadConfig } from '../src/lib/server/config';
import { pool } from '../src/lib/server/db';
import { logInternal } from '../src/lib/server/errors';
import { log } from '../src/lib/server/log';
import { startWorker, stopWorker } from '../src/lib/server/worker';

// The `retriever-worker` Deployment: works the pg-boss ingest jobs, then backfills rerank vectors while
// idle. KEDA scales it from zero on queued work (infra#512); the API runs with
// RETRIEVER_WORKER=off. On SIGTERM it lets the running job finish (up to 30 s) and exits; a job still
// running when the pod is killed runs again once its pg-boss heartbeat lapses (60 s).
loadConfig('worker');
try {
  await startWorker({ pruneUsage: false, role: 'worker' });
} catch (error) {
  logInternal(error, 'boot');
  process.exit(1);
}
// The loop's own timers are unref'd (they never hold the API process open), so hold this one open.
const keepAlive = setInterval(() => {}, 1 << 30);
log.info({ role: 'worker' }, 'worker_started');
let exiting = false;
// `on`, not `once`: a second SIGTERM while the running job drains must be ignored, not kill it.
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    if (exiting) return;
    exiting = true;
    void stopWorker()
      .then(() => pool.end())
      .then(
        () => process.exit(0),
        (error) => {
          logInternal(error, 'shutdown');
          process.exit(1);
        },
      )
      // Held until the drain ends, so a job waiting only on unref'd timers still finishes.
      .finally(() => clearInterval(keepAlive));
  });
