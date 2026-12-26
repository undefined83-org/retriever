import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireTestDatabase } from './database';
import { captureLog } from './log-capture';

const database = requireTestDatabase();
const suite = database ? describe.sequential : describe.skip;
const { pool } = await import('../src/lib/server/db');
const { migrate } = await import('../src/lib/server/migrations');
const { authenticate, hashToken, newToken } = await import('../src/lib/server/auth');
const { catalogue, resetCatalogue, resetSitePrincipal, SITE_PRINCIPAL } = await import('../src/lib/server/docs-site');
const { installJobs, stopJobBoss } = await import('../src/lib/server/jobs');
const { putRecord } = await import('../src/lib/server/records');
const { search } = await import('../src/lib/server/search');
const { runIngest } = await import('../src/lib/server/worker');
const { DELETE } = await import('../src/routes/api/admin/collections/[collection]/+server');

const COLLECTION = 'smoke-34';
const KEEP = 'keep-34';
const CONFIRM = '?confirm=' + COLLECTION;

async function principal(name: string, scopes: string[] = []) {
  const token = newToken();
  await pool.query('INSERT INTO principal(name,token_sha256,scopes) VALUES($1,$2,$3)', [name, hashToken(token), scopes]);
  const p = await authenticate(token);
  if (!p) throw new Error('Fixture principal could not authenticate');
  return p;
}

function remove(token?: string, query = CONFIRM) {
  const url = new URL(`http://x/api/admin/collections/${COLLECTION}${query}`);
  const headers = token ? { authorization: `Bearer ${token}` } : undefined;
  return DELETE({ request: new Request(url, { method: 'DELETE', headers }), url, params: { collection: COLLECTION } } as never);
}

function collectionRows() {
  return pool.query<{ id: string; deleted_at: Date | null }>('SELECT id,deleted_at FROM collection WHERE name=$1', [COLLECTION]);
}

suite('admin collection deletion', () => {
  let admin: Awaited<ReturnType<typeof principal>>;
  let writer: Awaited<ReturnType<typeof principal>>;
  let collectionId: string;

  beforeAll(async () => {
    await migrate();
    await installJobs();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE principal,collection CASCADE');
    await pool.query('INSERT INTO collection(name) VALUES($1),($2)', [COLLECTION, KEEP]);
    collectionId = (await collectionRows()).rows[0].id;
    admin = await principal('collection-admin', ['admin']);
    writer = await principal('collection-writer');
    await pool.query('INSERT INTO "grant" SELECT $1,id,\'write\' FROM collection WHERE name=ANY($2::text[])', [
      writer.id, [COLLECTION, KEEP],
    ]);
    resetCatalogue();
    resetSitePrincipal();
  });

  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await stopJobBoss();
    await pool.end();
  });

  it('purges both records and pending work, revokes grants, and preserves audit history', async () => {
    vi.stubEnv('DOCS_SITE_COLLECTIONS', COLLECTION);
    await pool.query('INSERT INTO principal(name,token_sha256,disabled_at) VALUES($1,$2,now())', [SITE_PRINCIPAL, hashToken(newToken())]);
    await catalogue();
    expect((await pool.query('SELECT 1 FROM "grant" WHERE collection_id=$1', [collectionId])).rowCount).toBe(2);

    const record = {
      title: 'Synthetic amber marker',
      text: 'The fictional amber marker belongs to the smoke test.',
      scope: 'org',
      effective_date: '2026-12-19',
      source_url: 'https://gitlab.example.invalid/team/docs/-/blob/main/marker.md',
    };
    const first = (await putRecord(writer, COLLECTION, 'first', record)).receipt;
    const second = (await putRecord(writer, COLLECTION, 'second', record)).receipt;
    const keep = (await putRecord(writer, KEEP, 'keep', record)).receipt;
    for (const source of [first, second, keep]) await runIngest(source.source_id);

    const pending = (await putRecord(writer, COLLECTION, 'first', { ...record, text: 'A pending amber revision.' })).receipt;
    const ids = [first.source_id, second.source_id].sort();
    const query = { query: 'amber marker', mode: 'keyword' as const, top_k: 10 };
    expect((await search(writer, query)).results.map((hit) => hit.source_id).sort()).toEqual([...ids, keep.source_id].sort());

    const capture = captureLog();
    try {
      const response = await remove(admin.token);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ collection: COLLECTION, deleted: true, sources_deleted: 2, grants_revoked: 2 });
      expect(capture.lines()).toContainEqual(expect.objectContaining({ msg: 'collection_deleted', by: admin.name, collection: COLLECTION }));
      expect(capture.raw().join('')).not.toContain(admin.token);
    } finally {
      capture.restore();
    }

    await runIngest(first.source_id);
    expect((await collectionRows()).rows).toEqual([{ id: collectionId, deleted_at: expect.any(Date) }]);
    expect((await pool.query('SELECT id,deleted_at FROM source WHERE collection_id=$1 ORDER BY id COLLATE "C"', [collectionId])).rows)
      .toEqual(ids.map((id) => ({ id, deleted_at: expect.any(Date) })));
    expect((await pool.query('SELECT 1 FROM chunk WHERE source_id=ANY($1::text[])', [ids])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM source_content WHERE source_id=ANY($1::text[])', [ids])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM source_version WHERE source_id=ANY($1::text[])', [ids])).rowCount).toBe(3);
    expect((await pool.query('SELECT status,payload FROM job WHERE id=$1', [pending.job_id])).rows)
      .toEqual([{ status: 'failed', payload: null }]);
    expect((await pool.query(
      "SELECT source_id FROM job WHERE principal_id=$1 AND kind='delete' AND status='succeeded' ORDER BY source_id COLLATE \"C\"",
      [admin.id],
    )).rows).toEqual(ids.map((source_id) => ({ source_id })));

    resetCatalogue();
    expect((await catalogue()).pageCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM "grant" WHERE collection_id=$1', [collectionId])).rowCount).toBe(0);
    expect((await search(writer, query)).results.map((hit) => hit.source_id)).toEqual([keep.source_id]);
    await expect(search(writer, { ...query, collections: [COLLECTION] })).rejects.toMatchObject({ code: 'not_found' });
    await expect(putRecord(writer, COLLECTION, 'first', record)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('requires an authenticated admin, including when the caller has write or provision access', async () => {
    const provisioner = await principal('reader-provisioner', ['provision']);
    expect((await remove()).status).toBe(401);
    expect((await remove(newToken())).status).toBe(401);
    expect((await remove(writer.token)).status).toBe(403);
    expect((await remove(provisioner.token)).status).toBe(403);
    expect((await collectionRows()).rows[0].deleted_at).toBeNull();
  });

  it('requires one confirmation that exactly matches the collection', async () => {
    for (const query of ['', '?confirm=wrong', '?confirm=Smoke-34', CONFIRM + '&confirm=wrong'])
      expect((await remove(admin.token, query)).status).toBe(409);
    expect((await collectionRows()).rows[0].deleted_at).toBeNull();
    expect((await pool.query('SELECT 1 FROM "grant" WHERE collection_id=$1', [collectionId])).rowCount).toBe(1);
  });

  it('commits a concurrent delete once and returns 404 on repeats', async () => {
    const responses = await Promise.all([remove(admin.token), remove(admin.token)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 404]);
    const marked = (await collectionRows()).rows[0];
    expect(marked.deleted_at).toBeInstanceOf(Date);
    expect((await remove(admin.token)).status).toBe(404);
    expect((await collectionRows()).rows[0]).toEqual(marked);
  });
});
