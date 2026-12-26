import { describe, it, expect, beforeAll } from 'vitest';
import { requireTestDatabase } from './database';
import type { Principal } from '../src/lib/server/auth';

// undefined83-org/retriever#34: records written by key with scope, effective date, link and status, and search
// that leaves superseded records out unless asked.
const database = requireTestDatabase();
const suite = database ? describe.sequential : describe.skip;
const { pool } = await import('../src/lib/server/db');
const { migrate } = await import('../src/lib/server/migrations');
const { authenticate, hashToken, newToken } = await import('../src/lib/server/auth');
const { invoke } = await import('../src/lib/server/tools');
const { runOneJob } = await import('../src/lib/server/worker');
const { installJobs } = await import('../src/lib/server/jobs');
const recordRoute = await import('../src/routes/api/collections/[collection]/records/[key]/+server');
const recordsListRoute = await import('../src/routes/api/collections/[collection]/records/+server');
const supersedeRoute = await import('../src/routes/api/collections/[collection]/records/[key]/supersede/+server');

const COLLECTION = 'org-knowledge';
let writer: { p: Principal; token: string }, reader: { p: Principal; token: string };

async function principal(name: string, role: 'read' | 'write') {
  const token = newToken();
  const id = (await pool.query('INSERT INTO principal(name,token_sha256) VALUES($1,$2) RETURNING id', [name, hashToken(token)])).rows[0].id;
  await pool.query(`INSERT INTO "grant"(principal_id,collection_id,role) SELECT $1,id,$2 FROM collection WHERE name=$3`, [id, role, COLLECTION]);
  return { p: (await authenticate(token))!, token };
}
const url = (key: string, tail = '') => `http://x/api/collections/${COLLECTION}/records/${encodeURIComponent(key)}${tail}`;
const request = (method: string, key: string, token: string, body?: unknown, tail = '') =>
  new Request(url(key, tail), {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const params = (key: string) => ({ collection: COLLECTION, key });
const put = (key: string, token: string, body: unknown) =>
  recordRoute.PUT({ request: request('PUT', key, token, body), params: params(key) } as never);
const get = (key: string, token: string) => recordRoute.GET({ request: request('GET', key, token), params: params(key) } as never);
const supersede = (key: string, token: string, body: unknown) =>
  supersedeRoute.POST({ request: request('POST', key, token, body, '/supersede'), params: params(key) } as never);
async function search(p: Principal, input: Record<string, unknown>) {
  const result = await invoke('search', p, { collections: [COLLECTION], top_k: 10, ...input }, false);
  if (result.isError) throw new Error(JSON.stringify(result.structuredContent));
  return result.structuredContent as { results: Array<Record<string, any>> };
}
async function drain() {
  for (let i = 0; i < 50; i++) {
    const open = (await pool.query(`SELECT count(*)::int AS n FROM job WHERE status IN ('queued','running')`)).rows[0].n;
    if (!open) return;
    await runOneJob();
  }
  throw new Error('jobs did not finish');
}
const ruling = (over: Record<string, unknown> = {}) => ({
  title: 'Visible changes need an Accept card',
  text: '# Accept cards\n\nEvery visible product change is shown to the operator on an Accept card before it merges.',
  scope: 'org',
  effective_date: '2026-11-20',
  source_url: 'https://gitlab.example.invalid/org/rules/-/issues/1',
  ...over,
});

suite('records with supersession (retriever#34)', () => {
  beforeAll(async () => {
    await migrate();
    await installJobs();
    await pool.query('TRUNCATE principal,collection,source,job CASCADE');
    await pool.query('INSERT INTO collection(name) VALUES($1)', [COLLECTION]);
    writer = await principal('nextao-org-knowledge-writer', 'write');
    reader = await principal('product-docs-reader-nia', 'read');
  });

  it('creates a record, replaces it by key, and reads it back', async () => {
    const created = await put('nextao:decision:a1', writer.token, ruling());
    expect(created.status).toBe(201);
    const body = await created.json();
    expect(body).toMatchObject({ status: 'queued', deduplicated: false, record: { key: 'nextao:decision:a1', scope: 'org', status: 'active' } });
    await drain();
    // Same text: not re-embedded, but the metadata still changes.
    const replaced = await put('nextao:decision:a1', writer.token, ruling({ scope: 'product:paste', effective_date: '2026-11-21' }));
    expect(replaced.status).toBe(200);
    expect(await replaced.json()).toMatchObject({ source_id: body.source_id, deduplicated: true, status: 'succeeded' });
    const read = await (await get('nextao:decision:a1', reader.token)).json();
    expect(read).toEqual({
      source_id: body.source_id,
      current_version: 1,
      record: {
        key: 'nextao:decision:a1',
        scope: 'product:paste',
        effective_date: '2026-11-21',
        source_url: 'https://gitlab.example.invalid/org/rules/-/issues/1',
        status: 'active',
        superseded_by: null,
      },
    });
  });

  it('leaves superseded records out of search unless asked, and filters by scope', async () => {
    const newer = ruling({ title: 'Trivial visible fixes skip the Accept card', effective_date: '2026-11-27',
      text: '# Accept cards\n\nTrivial visible fixes such as a typo merge on green CI without an Accept card for the operator.' });
    expect((await put('nextao:decision:b2', writer.token, newer)).status).toBe(201);
    await drain();
    const query = { query: 'visible Accept card', mode: 'keyword' };
    const keys = (r: { results: Array<Record<string, any>> }) => [...new Set(r.results.map((h) => h.record?.key))].sort();

    expect(keys(await search(reader.p, { ...query, scopes: ['org', 'product:paste'] }))).toEqual(['nextao:decision:a1', 'nextao:decision:b2']);
    expect(keys(await search(reader.p, { ...query, scopes: ['org'] }))).toEqual(['nextao:decision:b2']);

    const done = await supersede('nextao:decision:a1', writer.token, { superseded_by: 'nextao:decision:b2' });
    expect(done.status).toBe(200);
    expect((await done.json()).record).toMatchObject({ status: 'superseded', superseded_by: 'nextao:decision:b2' });
    // Repeating it is a no-op.
    expect((await supersede('nextao:decision:a1', writer.token, { superseded_by: 'nextao:decision:b2' })).status).toBe(200);

    const plain = await search(reader.p, query);
    expect(plain.results.map((h) => h.title)).not.toContain('Visible changes need an Accept card');
    // Record hits always carry record metadata even when scopes and include_superseded are omitted (#36).
    expect(plain.results.length).toBeGreaterThan(0);
    expect(plain.results.every((h) => h.record?.key === 'nextao:decision:b2' && h.record?.status === 'active')).toBe(true);
    const all = await search(reader.p, { ...query, include_superseded: true });
    expect(all.results.find((h) => h.record?.key === 'nextao:decision:a1')?.record).toMatchObject({
      status: 'superseded',
      superseded_by: 'nextao:decision:b2',
    });
  });

  it('refuses bad keys, bodies, cycles, missing records and readers', async () => {
    // b2 superseded by a1 would hide both, since a1 is superseded by b2.
    const cycle = await supersede('nextao:decision:b2', writer.token, { superseded_by: 'nextao:decision:a1' });
    expect(cycle.status).toBe(400);
    expect((await supersede('nextao:decision:none', writer.token, { superseded_by: 'nextao:decision:b2' })).status).toBe(404);
    expect((await supersede('nextao:decision:b2', writer.token, { superseded_by: 'nextao:decision:none' })).status).toBe(404);
    expect((await put('nextao:decision:c3', writer.token, ruling({ status: 'superseded', superseded_by: 'nextao:decision:none' }))).status).toBe(404);
    for (const bad of [
      ruling({ scope: 'team:x' }),
      ruling({ effective_date: '20 Nov 2026' }),
      ruling({ source_url: 'ftp://x.invalid/a' }),
      ruling({ superseded_by: 'nextao:decision:b2' }), // only with status superseded
      { ...ruling(), extra: 1 },
    ])
      expect((await put('nextao:decision:c3', writer.token, bad)).status).toBe(400);
    expect((await put('bad/key', writer.token, ruling())).status).toBe(400);
    expect((await put('nextao:decision:c3', reader.token, ruling())).status).toBe(403);
    expect((await supersede('nextao:decision:b2', reader.token, { superseded_by: 'nextao:decision:a1' })).status).toBe(403);
    expect((await put('nextao:decision:c3', 'rtv_' + 'x'.repeat(43), ruling())).status).toBe(401);
    expect((await get('nextao:decision:none', reader.token)).status).toBe(404);
    const other = await recordRoute.GET({ request: request('GET', 'k', reader.token), params: { collection: 'product-docs', key: 'k' } } as never);
    expect(other.status).toBe(404);
  });

  it('lists, reads, creates, and supersedes records via REST list and MCP tools', async () => {
    const up = await invoke(
      'upsert_record',
      writer.p,
      {
        collection: COLLECTION,
        key: 'nextao:decision:c3',
        ...ruling({
          title: 'MCP record ruling',
          scope: 'agent:internal-tools',
          effective_date: '2026-12-24',
        }),
      },
      false,
    );
    expect(up.isError).toBeUndefined();
    expect(up.structuredContent).toMatchObject({
      created: true,
      record: { key: 'nextao:decision:c3', scope: 'agent:internal-tools', status: 'active' },
    });
    await drain();

    const fetched = await invoke(
      'get_record',
      reader.p,
      { collection: COLLECTION, key: 'nextao:decision:c3' },
      false,
    );
    expect(fetched.isError).toBeUndefined();
    expect(fetched.structuredContent).toMatchObject({
      record: { key: 'nextao:decision:c3', scope: 'agent:internal-tools', status: 'active' },
    });

    const activeList = await invoke(
      'list_records',
      reader.p,
      { collection: COLLECTION, status: 'active', limit: 1 },
      false,
    );
    expect(activeList.isError).toBeUndefined();
    const page1 = activeList.structuredContent as {
      records: Array<{ record: { key: string } }>;
      next_cursor: string | null;
    };
    expect(page1.records).toHaveLength(1);
    expect(page1.next_cursor).toBe('nextao:decision:b2');

    const page2 = (
      await invoke(
        'list_records',
        reader.p,
        { collection: COLLECTION, status: 'active', cursor: page1.next_cursor!, limit: 10 },
        false,
      )
    ).structuredContent as {
      records: Array<{ record: { key: string } }>;
      next_cursor: string | null;
    };
    expect(page2.records.map((r) => r.record.key)).toEqual(['nextao:decision:c3']);
    expect(page2.next_cursor).toBeNull();

    const restAll = await recordsListRoute.GET({
      request: new Request(`http://x/api/collections/${COLLECTION}/records?status=all`, {
        headers: { authorization: `Bearer ${reader.token}` },
      }),
      params: { collection: COLLECTION },
      url: new URL(`http://x/api/collections/${COLLECTION}/records?status=all`),
    } as never);
    expect(restAll.status).toBe(200);
    const restBody = (await restAll.json()) as { records: Array<{ record: { key: string } }> };
    expect(restBody.records.map((r) => r.record.key)).toEqual([
      'nextao:decision:a1',
      'nextao:decision:b2',
      'nextao:decision:c3',
    ]);

    const denied = await invoke(
      'supersede_record',
      reader.p,
      {
        collection: COLLECTION,
        key: 'nextao:decision:c3',
        superseded_by: 'nextao:decision:b2',
      },
      false,
    );
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toMatchObject({ code: 'forbidden' });

    const sup = await invoke(
      'supersede_record',
      writer.p,
      {
        collection: COLLECTION,
        key: 'nextao:decision:c3',
        superseded_by: 'nextao:decision:b2',
      },
      false,
    );
    expect(sup.isError).toBeUndefined();
    expect(sup.structuredContent).toMatchObject({
      record: { key: 'nextao:decision:c3', status: 'superseded', superseded_by: 'nextao:decision:b2' },
    });
  });

  it('migrates down and up again without losing sources', async () => {
    const before = (await pool.query('SELECT count(*)::int AS n FROM source')).rows[0].n;
    await migrate('down'); // 016, due-refresh partial index (watchdog#40)
    await migrate('down'); // 015, scheduled URL refresh columns and scheduler principal (watchdog#40)
    await migrate('down'); // 014, the end time of agents' docs-site sessions (apps-gitops#816)
    await migrate('down'); // 013, the usage search fields (retriever#32)
    await migrate('down'); // 012, the collection marker and admin scope
    await migrate('down'); // 011, the Voyage 4 vectors (retriever#35)
    await migrate('down'); // 010, the record metadata
    const sql = `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='source' AND column_name LIKE 'record_%'`;
    const columns = (await pool.query(sql)).rows[0].n;
    expect(columns).toBe(0);
    await migrate();
    expect((await pool.query('SELECT count(*)::int AS n FROM source')).rows[0].n).toBe(before);
  });
});
