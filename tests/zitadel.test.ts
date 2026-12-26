// Zitadel in place of GitLab, and agents' own sessions (deployment#816), against a fake Zitadel.
// Only the two sign-in tables are needed, so they live in a schema of their own.
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Fetch } from '@retriever/auth';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireTestDatabase } from './database';

const database = requireTestDatabase();
if (database) {
  const url = new URL(database);
  url.searchParams.set('options', '-c search_path=zitadel_sign_in');
  process.env.DATABASE_URL = url.href;
}
process.env.ORIGIN = 'https://retriever.example.test';
const origin = process.env.ORIGIN;
const { pool } = await import('../src/lib/server/db');
const { LOGIN_COOKIE, SESSION_COOKIE, resetSiteAuth, siteSession } =
  await import('../src/lib/server/site-auth');
const { GET: loginGet } = await import('../src/routes/auth/login/+server');
const { GET: callbackGet } = await import('../src/routes/auth/callback/+server');
const { POST: agentPost } = await import('../src/routes/auth/agent-session/+server');

const ISSUER = 'https://zitadel.example.test';
const PROJECT = '371000000000000009';
const AGENT = '371000000000000002';
const OPERATOR = '371712419703029764';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const roles = `urn:zitadel:iam:org:project:${PROJECT}:roles`;

function jwt(claims: Record<string, unknown>): string {
  const at = Math.floor(Date.now() / 1000);
  const all = { iss: ISSUER, iat: at, exp: at + 600, ...claims };
  const head = `${encode({ alg: 'RS256', kid: 'k1' })}.${encode(all)}`;
  return `${head}.${sign('RSA-SHA256', Buffer.from(head), privateKey).toString('base64url')}`;
}

let person: Record<string, unknown> = {};
const fakeZitadel = (async (input: string | URL | Request) => {
  if (String(input) === `${ISSUER}/oauth/v2/keys`)
    return Response.json({
      keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }],
    });
  return Response.json({ access_token: 'at', token_type: 'Bearer', id_token: jwt(person) });
}) as Fetch;

const settings: Record<string, string> = {
  GITLAB_CLIENT_ID: 'g',
  GITLAB_CLIENT_SECRET: 'g',
  SESSION_SECRET: 'synthetic-session-secret-0123456789abcdef',
  ZITADEL_ISSUER: ISSUER,
  ZITADEL_CLIENT_ID: 'client',
  ZITADEL_CLIENT_SECRET: 'secret',
  ZITADEL_PROJECT_ID: PROJECT,
  ZITADEL_AGENTS: `${AGENT}, 371000000000000004`,
};
function configure(change: Record<string, string> = {}) {
  for (const [k, v] of Object.entries({ ...settings, ...change })) {
    if (v) process.env[k] = v;
    else delete process.env[k];
  }
  resetSiteAuth(fakeZitadel);
}
const hit = (handler: unknown, path: string, init: RequestInit = {}) => {
  const url = new URL(path, origin);
  return (handler as (e: unknown) => Promise<Response>)({ request: new Request(url, init), url });
};
const cookie = (r: Response, name: string) =>
  r.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${name}=`) && !c.includes('Max-Age=0'))
    ?.split(';')[0];
const sessionFor = (value: string) =>
  siteSession(new Request(origin, { headers: { cookie: value } }));

async function signIn(sub: string) {
  const start = await hit(loginGet, '/auth/login');
  const location = new URL(start.headers.get('location')!);
  person = { sub, aud: 'client', nonce: location.searchParams.get('nonce') };
  const headers = { cookie: cookie(start, LOGIN_COOKIE)! };
  const path = `/auth/callback?code=c&state=${location.searchParams.get('state')}`;
  return { location, done: await hit(callbackGet, path, { headers }) };
}
const exchange = (claims: Record<string, unknown> = {}) => {
  const token = jwt({ sub: AGENT, aud: [PROJECT], [roles]: { user: {} }, ...claims });
  return hit(agentPost, '/auth/agent-session', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
};

(database ? describe : describe.skip)('Zitadel sign-in', () => {
  beforeAll(async () => {
    await pool.query(
      'DROP SCHEMA IF EXISTS zitadel_sign_in CASCADE; CREATE SCHEMA zitadel_sign_in',
    );
    const read = (name: string) =>
      readFile(new URL(`../migrations/${name}.up.sql`, import.meta.url), 'utf8');
    await pool.query((await read('003_docs_site')).split('CREATE INDEX')[0]);
    await pool.query(await read('014_agent_sessions'));
  });
  afterAll(async () => {
    await pool.query('DROP SCHEMA IF EXISTS zitadel_sign_in CASCADE');
    await pool.end();
  });
  beforeEach(() => configure());
  afterEach(() => void vi.useRealTimers());

  it('signs the operator in with the identity they have through GitLab', async () => {
    const { location, done } = await signIn(OPERATOR);
    expect(location.origin + location.pathname).toBe(`${ISSUER}/oauth/v2/authorize`);
    expect(location.searchParams.get('redirect_uri')).toBe(new URL('/auth/callback', origin).href);
    expect(done.status).toBe(302);
    expect(await sessionFor(cookie(done, SESSION_COOKIE)!)).toEqual({
      issuer: 'https://gitlab.example',
      subject: '34',
    });
  });

  it('refuses everyone else, including an agent and the subject "34"', async () => {
    for (const sub of ['34', AGENT]) {
      const { done } = await signIn(sub);
      expect(done.headers.get('location')).toContain('refused');
      expect(cookie(done, SESSION_COOKIE)).toBeUndefined();
    }
  });

  it('goes back to GitLab without the client settings, or with only some of them', async () => {
    const incomplete: Record<string, string>[] = [
      { ZITADEL_CLIENT_ID: '', ZITADEL_CLIENT_SECRET: '' },
      { ZITADEL_CLIENT_SECRET: '' },
    ];
    for (const change of incomplete) {
      configure(change);
      const start = await hit(loginGet, '/auth/login');
      expect(new URL(start.headers.get('location')!).origin).toBe('https://gitlab.example');
    }
  });

  it('gives a listed agent its own session, which ends after 15 minutes', async () => {
    const done = await exchange();
    expect(done.status).toBe(204);
    const session = cookie(done, SESSION_COOKIE)!;
    expect(await sessionFor(session)).toEqual({ issuer: ISSUER, subject: AGENT });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 14 * 60_000 });
    expect(await sessionFor(session)).not.toBeNull();
    vi.setSystemTime(Date.now() + 61_000);
    expect(await sessionFor(session)).toBeNull();
  });

  it('refuses other agents, tokens without the role, and tokens for another project', async () => {
    const refused = [
      await exchange({ sub: '371000000000000003' }),
      await exchange({ [roles]: {} }),
      await exchange({ aud: ['1'] }),
    ];
    expect(refused.map((r) => r.status)).toEqual([403, 403, 401]);
    for (const r of refused) expect(cookie(r, SESSION_COOKIE)).toBeUndefined();
  });

  it('answers 404 to agents until they are listed', async () => {
    configure({ ZITADEL_AGENTS: '' });
    expect((await exchange()).status).toBe(404);
  });
});
