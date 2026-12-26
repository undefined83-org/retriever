import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { requireTestDatabase } from './database';
const database = requireTestDatabase();
if (!database) {
  console.log('E2E skipped: explicit local RETRIEVER_ALLOW_SKIP=1');
  process.exit(0);
}
const { pool } = await import('../src/lib/server/db');
const { migrate } = await import('../src/lib/server/migrations');
const { newToken, hashToken } = await import('../src/lib/server/auth');
await migrate();
await (await import('../src/lib/server/jobs')).installJobs();
await pool.query('TRUNCATE principal,collection CASCADE');
const a = newToken(),
  b = newToken();
await pool.query("INSERT INTO principal(name,token_sha256) VALUES('e2e-A',$1),('e2e-B',$2)", [
  hashToken(a),
  hashToken(b),
]);
await pool.query("INSERT INTO collection(name) VALUES('public-docs'),('other')");
await pool.query(
  `INSERT INTO "grant" SELECT p.id,c.id,CASE WHEN p.name='e2e-A' THEN 'write' ELSE 'read' END FROM principal p,collection c WHERE (p.name='e2e-A' AND c.name='public-docs') OR (p.name='e2e-B' AND c.name='other')`,
);
const socket = net.createServer();
socket.listen(0, '127.0.0.1');
await once(socket, 'listening');
const port = (socket.address() as net.AddressInfo).port;
await new Promise<void>((r) => socket.close(() => r()));
const origin = `http://127.0.0.1:${port}`;
function request(url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('x-forwarded-proto', 'http');
  return fetch(url, { ...init, headers });
}
let child: ChildProcess | undefined,
  log = '';
let clients: Client[] = [];
let checks = 0;
function check(condition: unknown, message: string) {
  assert.ok(condition, message);
  checks++;
  console.log('ok', checks, message);
}
function serverEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: 'production',
    EMBEDDER: '',
    MODELS_DIR: path.resolve('.models'),
    DATABASE_URL: database!,
  };
}
async function start(extra: NodeJS.ProcessEnv = {}) {
  child = spawn(process.execPath, ['build'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      EMBEDDER: '',
      MODELS_DIR: path.resolve('.models'),
      DATABASE_URL: database!,
      ORIGIN: origin,
      HOST: '127.0.0.1',
      PORT: String(port),
      BODY_SIZE_LIMIT: '30M',
      PROTOCOL_HEADER: 'x-forwarded-proto',
      RETRIEVER_E2E_HOLD: 'resumption',
      // The earlier phases need the in-process worker whatever the caller's shell sets.
      RETRIEVER_WORKER: '',
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => {
    log += String(d);
  });
  child.stderr?.on('data', (d) => {
    log += String(d);
  });
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      const ready = await request(origin + '/readyz');
      if (ready.ok) return;
    } catch {}
    if (child.exitCode !== null) throw new Error('Server exited: ' + log);
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Readiness timed out: ' + log);
}
async function stop(_crash = false) {
  if (child && child.exitCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
  child = undefined;
}
async function client(token: string, legacy = false) {
  const c = new Client(
    { name: 'retriever-e2e', version: '1.0.0' },
    { versionNegotiation: { mode: legacy ? 'legacy' : 'auto' } },
  );
  await c.connect(
    new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token, 'x-forwarded-proto': 'http' } },
    }),
  );
  clients.push(c);
  return c;
}
async function call(c: Client, name: string, args: Record<string, unknown>) {
  const r = await c.callTool({ name, arguments: args });
  assert.ok(!r.isError, JSON.stringify(r));
  return r.structuredContent as Record<string, any>;
}
// get_job shares the per-principal read limit (a burst of 60, then 1/s), so a
// long poll backs off above 1/s after a few fast checks instead of tripping the burst cap.
async function poll(c: Client, jobId: string, timeoutMs = 120000, everyMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, any> | undefined;
  let attempts = 0;
  while (Date.now() < deadline) {
    last = await call(c, 'get_job', { job_id: jobId });
    if (last.status === 'failed') throw new Error(JSON.stringify(last));
    if (last.status === 'succeeded') return last;
    attempts++;
    const waitMs = attempts >= 5 ? Math.max(everyMs, 1100) : everyMs;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  throw new Error(`Job timeout after ${timeoutMs} ms; last status ${JSON.stringify(last)}`);
}
try {
  await start();
  let A = await client(a),
    B = await client(b);
  const legacy = await client(a, true);
  check((await legacy.listTools()).tools.length === 16, '2025 stateless tool registration');
  check(
    (await A.listTools()).tools.every((t) => t.inputSchema && t.outputSchema),
    'live input/output tool schemas',
  );
  check(
    (
      await request(origin + '/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).status === 401,
    'unauthenticated MCP request',
  );
  check(
    (
      await request(origin + '/mcp', {
        method: 'POST',
        headers: { Origin: 'https://evil.example', Authorization: 'Bearer ' + a },
      })
    ).status === 403,
    'cross-origin rejected',
  );
  const docs = await request(origin + '/docs');
  const html = await docs.text();
  check(
    docs.ok &&
      html.includes('Worked lifecycle') &&
      html.includes('ingest_text') &&
      html.includes('prefers-color-scheme'),
    'SSR docs without JavaScript',
  );
  const markdown = await (await request(origin + '/docs.md')).text();
  check(
    markdown.includes('### search') &&
      markdown.includes('"content_base64"') &&
      markdown.includes('### Structured tool errors'),
    'live generated Markdown tool schemas',
  );
  check((await request(origin + '/llms.txt')).ok, 'llms.txt served');
  const login = await request(origin + '/console?/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html',
      Origin: origin,
    },
    body: new URLSearchParams({ token: a }),
    redirect: 'manual',
  });
  const setCookies = login.headers.getSetCookie();
  const cookie =
    setCookies.find((c) => c.startsWith('retriever_session=') && c.includes('Path=/console')) ??
    login.headers.get('set-cookie') ??
    '';
  check(
    login.status === 303 &&
      cookie.includes('Path=/console') &&
      cookie.includes('HttpOnly') &&
      cookie.includes('SameSite=Strict'),
    'console session cookie',
  );
  const consoleHtml = await (
    await request(origin + '/console', { headers: { Cookie: cookie.split(';')[0] } })
  ).text();
  check(
    consoleHtml.includes('e2e-A') && !consoleHtml.includes(a),
    'console scoped, token never rendered',
  );
  const input = {
    collection: 'public-docs',
    title: 'Lumen queue',
    format: 'markdown',
    external_key: 'lumen',
    text: '# Lumen\n## Recovery\nThe violet latch fault requires seventeen seconds of waiting before restarting the Lumen queue.',
  };
  const receipt = await call(A, 'ingest_text', input);
  await poll(A, receipt.job_id);
  const found = await call(A, 'search', {
    query: '"violet latch fault"',
    collections: ['public-docs'],
  });
  check(!found.no_match && found.results[0].source_id === receipt.source_id, 'exact retrieval');
  const citation = found.results[0].citation_id;
  check(
    (await call(A, 'fetch', { citation_id: citation, context_chars: 300 })).passage.includes(
      'seventeen seconds',
    ),
    'citation context',
  );
  check(
    !(
      await call(A, 'search', {
        query: 'How long must Lumen wait after its violet latch fails?',
        mode: 'semantic',
      })
    ).no_match,
    'real-model paraphrase',
  );
  const insufficient = await call(A, 'search', {
    query: 'Chocolate soufflé recipes in medieval France',
  });
  check(
    !insufficient.no_match &&
      insufficient.low_confidence &&
      insufficient.results.length > 0 &&
      insufficient.results.every((result: { low_confidence: boolean }) => result.low_confidence),
    'below-floor results are low-confidence leads with no_match=false',
  );
  const duplicate = await call(A, 'ingest_text', input);
  check(duplicate.deduplicated && duplicate.source_id === receipt.source_id, 'idempotent receipt');
  const pdf = await call(A, 'ingest_file', {
    collection: 'public-docs',
    filename: 'aster.pdf',
    external_key: 'aster',
    media_type: 'application/pdf',
    content_base64: (await readFile('tests/fixtures/aster.pdf')).toString('base64'),
  });
  await poll(A, pdf.job_id);
  const pdfResult = await call(A, 'search', { query: '"quartz reset sequence"', mode: 'keyword' });
  check(pdfResult.results[0].locator.page === 2, 'PDF page citation');
  const requests = [
    ['get_source', { source_id: receipt.source_id }],
    ['get_source', { source_id: 'src_missing' }],
    ['get_job', { job_id: receipt.job_id }],
    ['get_job', { job_id: 'job_missing' }],
    ['fetch', { citation_id: citation }],
    ['fetch', { citation_id: 'src_missing@v1#c0' }],
    ['search', { query: 'latch', collections: ['public-docs'] }],
    ['search', { query: 'latch', collections: ['missing'] }],
    ['list_sources', { collection: 'public-docs' }],
    ['delete_source', { source_id: receipt.source_id }],
  ] as const;
  for (const [name, args] of requests) {
    const r = await B.callTool({ name, arguments: args });
    assert.deepEqual(r.structuredContent, {
      code: 'not_found',
      message: 'Not found',
      retryable: false,
    });
    check(r.isError, 'indistinguishable foreign/not-found: ' + name);
  }
  check(
    (await call(B, 'list_collections', {})).collections.every((c: any) => c.collection === 'other'),
    'collection isolation',
  );
  // The server holds this source's first attempt in `running` (RETRIEVER_E2E_HOLD), so the
  // stop below always interrupts a running job; then lapse its heartbeat to simulate downtime.
  const pending = await call(A, 'ingest_text', {
    collection: 'public-docs',
    title: 'Resumption',
    external_key: 'resumption',
    format: 'text',
    text: 'The synthetic saffron recovery rotor uses a walnut key and a silver indicator. '.repeat(
      10,
    ),
  });
  for (let i = 0; i < 3000; i++) {
    const row = (await pool.query('SELECT status FROM job WHERE id=$1', [pending.job_id])).rows[0];
    if (row.status === 'running') break;
    if (row.status === 'succeeded') throw new Error('Restart job finished before interruption');
    await new Promise((r) => setTimeout(r, 10));
  }
  check(
    (await pool.query('SELECT status FROM job WHERE id=$1', [pending.job_id])).rows[0].status ===
      'running',
    'job was running before crash',
  );
  await stop(true);
  // Downtime past the heartbeat: pg-boss moves the dead worker's job back to retry.
  await pool.query(
    "UPDATE pgboss.job SET state='retry',start_after=now() WHERE name='ingest' AND state='active'",
  );
  await start();
  A = await client(a);
  B = await client(b);
  check(
    (await poll(A, pending.job_id, undefined, 1100)).attempts === 2,
    'restart reclaims persisted running job',
  );
  check(
    (await call(A, 'fetch', { citation_id: citation })).passage.includes('seventeen'),
    'prior evidence persists across restart',
  );
  const update = await call(A, 'ingest_text', {
    ...input,
    text: '# Lumen\n## Recovery\nThe cerulean latch now requires forty-two seconds before the queue restarts.',
  });
  await poll(A, update.job_id);
  const stale = await A.callTool({ name: 'fetch', arguments: { citation_id: citation } });
  check(
    stale.isError && (stale.structuredContent as any).code === 'stale_citation',
    'old citation stale after update',
  );
  const updated = await call(A, 'search', { query: 'Lumen latch' });
  check(
    updated.results
      .filter((r: any) => r.source_id === receipt.source_id)
      .every((r: any) => r.version === 2 && !r.passage.includes('seventeen')),
    'no old chunks after update',
  );
  const newCitation = updated.results.find(
    (r: any) => r.source_id === receipt.source_id,
  ).citation_id;
  await call(A, 'delete_source', { source_id: receipt.source_id });
  check(
    !(await call(A, 'search', { query: 'Lumen latch' })).results.some(
      (r: any) => r.source_id === receipt.source_id,
    ),
    'deleted source excluded',
  );
  const deleted = await A.callTool({ name: 'fetch', arguments: { citation_id: newCitation } });
  check(
    deleted.isError && (deleted.structuredContent as any).code === 'stale_citation',
    'deleted citation stale',
  );
  // Split mode (infra#512): with RETRIEVER_WORKER=off the API leaves jobs queued and
  // keeps answering; the separate worker entrypoint runs them and exits 0 on SIGTERM.
  await stop();
  await start({ RETRIEVER_WORKER: 'off' });
  A = await client(a);
  const split = await call(A, 'ingest_text', {
    ...input,
    external_key: 'split-mode',
    text: '# Quartz\n## Split\nThe amber sluice opens after nine heartbeats of the worker pod.',
  });
  await new Promise((r) => setTimeout(r, 3000));
  check(
    (await call(A, 'get_job', { job_id: split.job_id })).status === 'queued',
    'API with RETRIEVER_WORKER=off leaves the job queued',
  );
  check(
    Array.isArray((await call(A, 'search', { query: 'cerulean latch' })).results),
    'search answers while no worker runs',
  );
  let workerLog = '';
  const worker = spawn(process.execPath, ['build/scripts/worker.js'], {
    env: serverEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  worker.stdout?.on('data', (d) => (workerLog += String(d)));
  worker.stderr?.on('data', (d) => (workerLog += String(d)));
  try {
    await poll(A, split.job_id, undefined, 1100);
    check(true, 'worker entrypoint runs the queued job');
    check(
      (await call(A, 'search', { query: 'amber sluice heartbeats' })).results.some(
        (r: { source_id: string }) => r.source_id === split.source_id,
      ),
      'worker-indexed source is searchable',
    );
    const exited = once(worker, 'exit');
    worker.kill('SIGTERM');
    const [code] = await Promise.race([
      exited,
      new Promise<[null]>((r) => setTimeout(() => r([null]), 150_000)),
    ]);
    check(code === 0, 'worker exits 0 on SIGTERM');
  } catch (e) {
    console.error(workerLog.slice(-4000));
    throw e;
  } finally {
    if (worker.exitCode === null) worker.kill('SIGKILL');
  }
  console.log(
    `E2E: ${checks} checks passed; 0 skipped. MCP 2026 + 2025, real model, PDF, scopes, persistence, running-job resumption, update/delete, split worker, SSR docs and cookie.`,
  );
} catch (e) {
  console.error(e);
  console.error(log.slice(-8000));
  throw e;
} finally {
  await stop();
  await pool.end();
}
