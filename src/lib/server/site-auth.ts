import { config, origin } from './config';
import { log } from './log';
// Sign-in for the docs site with @retriever/auth: Zitadel or GitLab with PKCE,
// bound to the browser by a sealed login cookie, then a revocable server-side
// session in PostgreSQL. Only the operator is admitted. Bearer tokens (rtv_)
// keep their own path for /mcp and the console.
import {
  gitlab,
  isSameOrigin,
  loginFlow,
  serverSessions,
  toWebResponse,
  type AuthResponse,
  type Fetch,
  type Identity,
  type SessionRecord,
  type SessionStore,
} from '@retriever/auth';
import { pool } from './db';
import { fromGenericOidc, genericOidcProvider } from './generic-oidc';
import { fromZitadel, zitadelAgents, zitadelProvider } from './zitadel';

export const CALLBACK_PATH = '/auth/callback';
export const LOGIN_COOKIE = '__Host-retriever-login';
export const SESSION_COOKIE = '__Host-retriever-session';

const OPERATOR = { issuer: 'https://gitlab.example', subject: '34' } as const;

export type SessionData = { issuer: string; subject: string };

/** redirect_uri and the CSRF check use ORIGIN, never the request's Host. */
export const publicUrl = origin;

/** The session for a signed-in person: generic OIDC allowlist, or the operator via GitLab/Zitadel. */
export const authorize = (identity: Identity): SessionData | null =>
  fromGenericOidc(identity) ??
  (identity.issuer === OPERATOR.issuer && identity.subject === OPERATOR.subject
    ? { ...OPERATOR }
    : fromZitadel(identity));

const ms = (t: Date | null) => (t ? t.getTime() : undefined);

export const sessionStore: SessionStore<SessionData> = {
  async create(r) {
    await pool.query(
      `INSERT INTO auth_session (id, data, created_at, last_seen_at, expires_at)
       VALUES ($1, $2, to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0), to_timestamp($5::float8 / 1000.0))`,
      [r.id, r.data, r.createdAt, r.lastSeenAt, r.expiresAt ?? null],
    );
  },
  async get(id) {
    const row = (
      await pool.query(
        'SELECT id, data, created_at, last_seen_at, revoked_at, expires_at FROM auth_session WHERE id = $1',
        [id],
      )
    ).rows[0];
    if (!row) return null;
    const rec: SessionRecord<SessionData> = {
      id: row.id,
      data: row.data,
      createdAt: ms(row.created_at)!,
      lastSeenAt: ms(row.last_seen_at)!,
    };
    if (row.revoked_at) rec.revokedAt = ms(row.revoked_at);
    if (row.expires_at) rec.expiresAt = ms(row.expires_at);
    return rec;
  },
  async touch(id, lastSeenAt) {
    await pool.query(
      'UPDATE auth_session SET last_seen_at = to_timestamp($2 / 1000.0) WHERE id = $1',
      [id, lastSeenAt],
    );
  },
  async revoke(id, revokedAt) {
    await pool.query(
      'UPDATE auth_session SET revoked_at = to_timestamp($2 / 1000.0) WHERE id = $1 AND revoked_at IS NULL',
      [id, revokedAt],
    );
  },
};

/** Records a sign-in state once: true on first use, false on a replay. */
export async function consumeLoginState(stateHash: string, expiresAt: number) {
  await pool.query('DELETE FROM auth_login_state WHERE expires_at < now()');
  const r = await pool.query(
    'INSERT INTO auth_login_state (state_hash, expires_at) VALUES ($1, to_timestamp($2 / 1000.0)) ON CONFLICT DO NOTHING',
    [stateHash, expiresAt],
  );
  return r.rowCount === 1;
}

function build(fetch?: Fetch) {
  const {
    GITLAB_CLIENT_ID: clientId,
    GITLAB_CLIENT_SECRET: clientSecret,
    SESSION_SECRET: secret,
  } = config();
  if (!secret) return null;
  if (secret.length < 32) {
    log.error('sso_session_secret_too_short');
    return null;
  }
  const provider =
    genericOidcProvider(fetch) ??
    zitadelProvider(fetch) ??
    (clientId && clientSecret
      ? gitlab({ url: OPERATOR.issuer, clientId, clientSecret, scopes: ['read_user'], fetch })
      : null);
  if (!provider) return null;
  const sessions = serverSessions<SessionData>({
    cookieName: SESSION_COOKIE,
    secret,
    store: sessionStore,
    idleSeconds: 14 * 24 * 3600,
    absoluteSeconds: 60 * 24 * 3600,
  });
  return {
    flow: loginFlow({
      provider,
      publicUrl: publicUrl(),
      callbackPath: CALLBACK_PATH,
      cookieName: LOGIN_COOKIE,
      secret,
      excludeReturnTo: ['/auth'],
    }),
    sessions,
    agents: zitadelAgents(sessions, fetch),
  };
}

let built: ReturnType<typeof build> | undefined;
/** null when GITLAB_CLIENT_ID, GITLAB_CLIENT_SECRET or SESSION_SECRET is unset: nobody can sign in. */
export function siteAuth() {
  if (built === undefined) built = build();
  return built;
}
/** Tests: rebuild from the current environment, with a fake GitLab. */
export function resetSiteAuth(fetch?: Fetch) {
  built = build(fetch);
}

/** The signed-in operator or agent, or null. */
export async function siteSession(request: Request): Promise<SessionData | null> {
  const a = siteAuth();
  if (!a) return null;
  return (await a.sessions.read(request))?.data ?? null;
}

export const sameOrigin = (request: Request) => isSameOrigin(request, publicUrl());

/** SDK responses already carry no-store, nosniff and no-referrer. */
export const respond = (r: AuthResponse) => toWebResponse(r);
