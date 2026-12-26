import { describe, it, expect, beforeAll } from 'vitest';
import { requireTestDatabase } from './database';

// upstream#1251: a provision-scoped principal creates and rotates per-agent docs readers.
const database = requireTestDatabase();
const suite = database ? describe.sequential : describe.skip;
const { pool } = await import('../src/lib/server/db');
const { migrate } = await import('../src/lib/server/migrations');
const { authenticate, hashToken, newToken } = await import('../src/lib/server/auth');
const { provisionReader, READER_COLLECTIONS } = await import('../src/lib/server/provision');
const { PUT } = await import('../src/routes/api/admin/readers/[agent]/+server');

async function principal(name: string, scopes: string[] = []) {
  const token = newToken();
  await pool.query('INSERT INTO principal(name,token_sha256,scopes) VALUES($1,$2,$3)', [name, hashToken(token), scopes]);
  return (await authenticate(token))!;
}
const put = (agent: string, token: string, query = '') =>
  PUT({
    request: new Request(`http://x/api/admin/readers/${agent}${query}`, { method: 'PUT', headers: { authorization: `Bearer ${token}` } }),
    params: { agent },
    url: new URL(`http://x/api/admin/readers/${agent}${query}`),
  } as never);
const grants = async (name: string) =>
  (
    await pool.query(
      'SELECT c.name,g.role FROM "grant" g JOIN collection c ON c.id=g.collection_id JOIN principal p ON p.id=g.principal_id WHERE p.name=$1 ORDER BY 1',
      [name],
    )
  ).rows;

suite('reader provisioning', () => {
  beforeAll(async () => {
    await migrate();
    await pool.query('TRUNCATE principal,collection CASCADE');
    for (const name of READER_COLLECTIONS) await pool.query('INSERT INTO collection(name) VALUES($1)', [name]);
  });

  it('refuses a principal without the provision scope', async () => {
    const plain = await principal('plain-reader');
    expect((await put('nia', plain.token)).status).toBe(403);
    await expect(provisionReader(plain, 'nia', false)).rejects.toMatchObject({ code: 'forbidden' });
    expect((await put('nia', 'rtv_' + 'x'.repeat(43))).status).toBe(401);
  });

  it('creates once, then reports the active reader without a token, then rotates', async () => {
    const provisioner = await principal('nextao-provisioner', ['provision']);
    const created = await put('nia', provisioner.token);
    expect(created.status).toBe(201);
    const first = await created.json();
    expect(first).toMatchObject({ principal: 'product-docs-reader-nia', created: true, rotated: false });
    expect((await authenticate(first.token))?.name).toBe('product-docs-reader-nia');
    const expected = [...READER_COLLECTIONS].sort().map((name) => ({ name, role: 'read' }));
    expect(await grants('product-docs-reader-nia')).toEqual(expected);

    const again = await put('nia', provisioner.token);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ principal: 'product-docs-reader-nia', exists: true });

    const rotated = await (await put('nia', provisioner.token, '?rotate=true')).json();
    expect(rotated).toMatchObject({ created: false, rotated: true });
    expect(await authenticate(first.token)).toBeNull();
    expect((await authenticate(rotated.token))?.name).toBe('product-docs-reader-nia');
    expect(await grants('product-docs-reader-nia')).toHaveLength(READER_COLLECTIONS.length);
    // The reader itself cannot provision.
    expect((await put('other', rotated.token)).status).toBe(403);
  });

  it('adds a newer reader collection to an existing reader without a new token (retriever#34)', async () => {
    const provisioner = await principal('nextao-provisioner-6', ['provision']);
    const first = await (await put('ruth', provisioner.token)).json();
    await pool.query(
      `DELETE FROM "grant" WHERE principal_id=(SELECT id FROM principal WHERE name='product-docs-reader-ruth')
       AND collection_id=(SELECT id FROM collection WHERE name='org-knowledge')`,
    );
    expect(await grants('product-docs-reader-ruth')).toHaveLength(READER_COLLECTIONS.length - 1);
    expect(await (await put('ruth', provisioner.token)).json()).toEqual({ principal: 'product-docs-reader-ruth', exists: true });
    expect(await grants('product-docs-reader-ruth')).toHaveLength(READER_COLLECTIONS.length);
    expect((await authenticate(first.token))?.name).toBe('product-docs-reader-ruth');
  });

  it('validates the agent name and the rotate flag', async () => {
    const p = await principal('nextao-provisioner-2', ['provision']);
    for (const bad of ['a', 'Nia', '-nia', 'nia-', 'n'.repeat(49), 'nia_x'])
      expect((await put(bad, p.token)).status, bad).toBe(400);
    expect((await put('nia', p.token, '?rotate=yes')).status).toBe(400);
  });

  it('never hands out a token for a principal that holds a service scope', async () => {
    const p = await principal('nextao-provisioner-3', ['provision']);
    await principal('product-docs-reader-evil', ['admin']);
    expect((await put('evil', p.token, '?rotate=true')).status).toBe(403);
  });

  it('refuses a target that can write', async () => {
    const p = await principal('nextao-provisioner-5', ['provision']);
    const w = await principal('product-docs-reader-writer', []);
    await pool.query(
      `INSERT INTO "grant"(principal_id,collection_id,role) SELECT $1,id,'write' FROM collection WHERE name='product-docs'`,
      [w.id],
    );
    expect((await put('writer', p.token, '?rotate=true')).status).toBe(403);
  });

  it('refuses a target that holds a read grant on a non-reader collection', async () => {
    const p = await principal('nextao-provisioner-7', ['provision']);
    await pool.query("INSERT INTO collection(name) VALUES('private-notes')");
    const priv = await principal('product-docs-reader-priv', []);
    await pool.query(
      `INSERT INTO "grant"(principal_id,collection_id,role) SELECT $1,id,'read' FROM collection WHERE name='private-notes'`,
      [priv.id],
    );
    expect((await put('priv', p.token, '?rotate=true')).status).toBe(403);
  });

  it('creates nothing when a reader collection is missing', async () => {
    const p = await principal('nextao-provisioner-4', ['provision']);
    await pool.query(`DELETE FROM "grant" WHERE collection_id IN (SELECT id FROM collection WHERE name='org-skills')`);
    await pool.query("UPDATE collection SET deleted_at=now() WHERE name='org-skills'");
    expect((await put('late', p.token)).status).toBe(404);
    expect((await pool.query("SELECT 1 FROM principal WHERE name='product-docs-reader-late'")).rowCount).toBe(0);
  });

  it('accepts only known scopes in the column', async () => {
    await expect(principal('bad-scope', ['unknown'])).rejects.toThrow();
  });
});
