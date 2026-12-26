import { migrate } from '../src/lib/server/migrations';
import { loadConfig } from '../src/lib/server/config';
import { pool } from '../src/lib/server/db';
import { installJobs } from '../src/lib/server/jobs';
try {
  loadConfig('migrate');
  await migrate(process.argv[2] === 'down' ? 'down' : 'up', {
    dropAllData: process.argv.includes('--drop-all-data'),
  });
  // The pgboss schema, queues and schedules (background-jobs); the app never installs them itself.
  if (process.argv[2] !== 'down') await installJobs();
  console.log('Migrations applied');
} finally {
  await pool.end();
}
