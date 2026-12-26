import { afterEach, describe, expect, it } from 'vitest';
import { fromGenericOidc, genericOidcProvider } from '../src/lib/server/generic-oidc';
import { authorize, resetSiteAuth, siteAuth } from '../src/lib/server/site-auth';

const OIDC_ENV_KEYS = [
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_AUTHORIZATION_URL',
  'OIDC_TOKEN_URL',
  'OIDC_JWKS_URL',
  'OIDC_ALLOWED_SUBJECTS',
  'GITLAB_CLIENT_ID',
  'GITLAB_CLIENT_SECRET',
  'ZITADEL_ISSUER',
  'ZITADEL_CLIENT_ID',
  'ZITADEL_CLIENT_SECRET',
  'SESSION_SECRET',
] as const;

const saved = new Map(OIDC_ENV_KEYS.map((k) => [k, process.env[k]]));

function setEnv(vars: Record<string, string>) {
  for (const k of OIDC_ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(vars)) process.env[k] = v;
}

const FULL_OIDC = {
  OIDC_ISSUER: 'https://auth.example.test',
  OIDC_CLIENT_ID: 'rtv-client',
  OIDC_CLIENT_SECRET: 'rtv-secret',
  OIDC_AUTHORIZATION_URL: 'https://auth.example.test/authorize',
  OIDC_TOKEN_URL: 'https://auth.example.test/token',
  OIDC_JWKS_URL: 'https://auth.example.test/jwks',
  SESSION_SECRET: 's'.repeat(32),
};

describe('generic OIDC sign-in (retriever#37)', () => {
  afterEach(() => {
    for (const k of OIDC_ENV_KEYS) {
      const prev = saved.get(k);
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    resetSiteAuth();
  });

  it('returns null when unset or incomplete', () => {
    setEnv({});
    expect(genericOidcProvider()).toBeNull();
    setEnv({ OIDC_ISSUER: 'https://auth.example.test' });
    expect(genericOidcProvider()).toBeNull();
  });

  it('builds a provider and initializes siteAuth without GitLab or Zitadel env vars', () => {
    setEnv(FULL_OIDC);
    expect(genericOidcProvider()?.id).toBe('oidc');
    resetSiteAuth();
    expect(siteAuth()).not.toBeNull();
  });

  it('enforces fail-closed OIDC_ALLOWED_SUBJECTS allowlist and wildcard', () => {
    setEnv(FULL_OIDC);
    expect(fromGenericOidc({ issuer: FULL_OIDC.OIDC_ISSUER, subject: 'alice' })).toBeNull();

    setEnv({ ...FULL_OIDC, OIDC_ALLOWED_SUBJECTS: 'alice, bob' });
    expect(authorize({ issuer: FULL_OIDC.OIDC_ISSUER, subject: 'alice' })).toEqual({
      issuer: FULL_OIDC.OIDC_ISSUER,
      subject: 'alice',
    });
    expect(authorize({ issuer: FULL_OIDC.OIDC_ISSUER, subject: 'eve' })).toBeNull();
    expect(authorize({ issuer: 'https://other.test', subject: 'alice' })).toBeNull();

    setEnv({ ...FULL_OIDC, OIDC_ALLOWED_SUBJECTS: '*' });
    expect(fromGenericOidc({ issuer: FULL_OIDC.OIDC_ISSUER, subject: 'anyone' })).toEqual({
      issuer: FULL_OIDC.OIDC_ISSUER,
      subject: 'anyone',
    });
  });
});
