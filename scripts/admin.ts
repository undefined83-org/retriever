import { bulkReindexStale } from '../src/lib/server/admin';
import { stopJobBoss } from '../src/lib/server/jobs';
import { pool } from '../src/lib/server/db';
import { migrate } from '../src/lib/server/migrations';
import { hashToken, newToken } from '../src/lib/server/auth';
import { usageQueries, usageReport } from '../src/lib/server/usage';
const [entity, action, ...args] = process.argv.slice(2);
const usage =
  'Usage: admin principal create NAME [--scope provision|admin]|disable NAME|list; token rotate NAME; ' +
  'collection create NAME [DESCRIPTION]|list; grant PRINCIPAL COLLECTION read|write; revoke PRINCIPAL COLLECTION; ' +
  'reindex --stale-embedding [--batch N] [COLLECTION]; usage [DAYS]; usage queries [DAYS]';
try {
  await migrate();
  if (entity === 'reindex' && action === '--stale-embedding') {
    const rest = [...args];
    let batch: number | undefined;
    const flag = rest.indexOf('--batch');
    if (flag >= 0) {
      const value = rest[flag + 1];
      if (!value || !/^[1-9]\d*$/.test(value)) throw new Error(usage);
      batch = Number(value);
      rest.splice(flag, 2);
    }
    if (rest.length > 1) throw new Error(usage);
    const result = await bulkReindexStale(rest[0], { batch });
    console.log(JSON.stringify(result));
    if (result.failed.length) {
      console.error(
        `${result.failed.length} source(s) could not be queued; the others were. Fix them and rerun.`,
      );
      process.exitCode = 1;
    }
    if (result.aborted) {
      console.error(
        `Stopped after ${result.queued} queued job(s): ${result.aborted}. Rerun to continue; queued sources are skipped.`,
      );
      process.exitCode = 1;
    }
  } else if (entity === 'principal' && (action === 'create' || action === 'disable') && !args[0])
    throw new Error(usage);
  else if (entity === 'principal' && action === 'create') {
    const scopes = args[1] === '--scope' && ['provision', 'admin'].includes(args[2]) ? [args[2]] : [];
    if (args.length > 1 && !scopes.length) throw new Error(usage);
    const token = newToken();
    await pool.query('INSERT INTO principal(name,token_sha256,scopes) VALUES($1,$2,$3)', [
      args[0],
      hashToken(token),
      scopes,
    ]);
    console.log(`Principal ${args[0]} created. Token (shown once):\n${token}`);
  } else if (entity === 'principal' && action === 'disable') {
    const result = await pool.query(
      'UPDATE principal SET disabled_at=now() WHERE name=$1 RETURNING name',
      [args[0]],
    );
    if (!result.rowCount) throw new Error('Principal not found');
    console.log('Principal disabled');
  } else if (entity === 'principal' && action === 'list')
    console.table(
      (await pool.query('SELECT id,name,created_at,disabled_at FROM principal ORDER BY name')).rows,
    );
  else if (entity === 'token' && action === 'rotate' && args[0]) {
    const token = newToken(),
      result = await pool.query(
        'UPDATE principal SET token_sha256=$2 WHERE name=$1 AND disabled_at IS NULL RETURNING name',
        [args[0], hashToken(token)],
      );
    if (!result.rowCount) throw new Error('Active principal not found');
    console.log(`Replacement token (shown once):\n${token}`);
  } else if (entity === 'collection' && action === 'create' && args[0]) {
    await pool.query('INSERT INTO collection(name,description) VALUES($1,$2)', [
      args[0],
      args.slice(1).join(' '),
    ]);
    console.log('Collection created');
  } else if (entity === 'collection' && action === 'list')
    console.table((await pool.query('SELECT * FROM collection ORDER BY name')).rows);
  else if (entity === 'grant' && action && args[0] && ['read', 'write'].includes(args[1])) {
    const result = await pool.query(
      `INSERT INTO "grant"(principal_id,collection_id,role)
       SELECT p.id,c.id,$3 FROM principal p,collection c WHERE p.name=$1 AND c.name=$2 AND c.deleted_at IS NULL
       FOR KEY SHARE OF c ON CONFLICT(principal_id,collection_id) DO UPDATE SET role=EXCLUDED.role RETURNING role`,
      [action, args[0], args[1]],
    );
    if (!result.rowCount) throw new Error('Principal or collection not found');
    console.log('Grant applied');
  } else if (entity === 'revoke' && action && args[0]) {
    await pool.query(
      'DELETE FROM "grant" g USING principal p,collection c WHERE g.principal_id=p.id AND g.collection_id=c.id AND p.name=$1 AND c.name=$2',
      [action, args[0]],
    );
    console.log('Grant revoked');
  } else if (
    entity === 'usage' &&
    action === 'queries' &&
    args.length <= 1 &&
    (!args[0] || /^[1-9]\d*$/.test(args[0]))
  ) {
    for (const row of await usageQueries(args[0] ? Number(args[0]) : 7))
      console.log(JSON.stringify(row));
  } else if (entity === 'usage' && (!action || /^\d+$/.test(action)) && !args.length) {
    const report = await usageReport(action ? Number(action) : 7);
    console.log(`Usage, last ${report.days} days`);
    console.table(report.byTool);
    console.log('Errors');
    console.table(report.errors);
    console.log('Recent searches with no match or low confidence');
    console.table(report.weak);
  } else throw new Error(usage);
} catch (e) {
  console.error(e instanceof Error ? e.message : 'Admin operation failed');
  process.exitCode = 1;
} finally {
  await stopJobBoss();
  await pool.end();
}
