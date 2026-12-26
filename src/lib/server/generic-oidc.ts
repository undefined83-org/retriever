// Generic OpenID Connect sign-in for self-hosted deployments (undefined83-org/retriever#37).
// Strictly opt-in via explicit OIDC_* endpoints (no runtime discovery) so external teams
// can run Retriever without Zitadel or GitLab.
import { oidc, type Fetch, type Identity, type Provider } from '@retriever/auth';
import { config } from './config';
import { log } from './log';

type SessionData = { issuer: string; subject: string };

/** Generic OIDC provider when all six required OIDC_* vars are set, else null. */
export function genericOidcProvider(fetch?: Fetch): Provider | null {
  const c = config();
  const any =
    c.OIDC_ISSUER ||
    c.OIDC_CLIENT_ID ||
    c.OIDC_CLIENT_SECRET ||
    c.OIDC_AUTHORIZATION_URL ||
    c.OIDC_TOKEN_URL ||
    c.OIDC_JWKS_URL;
  if (!any) return null;
  if (
    !c.OIDC_ISSUER ||
    !c.OIDC_CLIENT_ID ||
    !c.OIDC_CLIENT_SECRET ||
    !c.OIDC_AUTHORIZATION_URL ||
    !c.OIDC_TOKEN_URL ||
    !c.OIDC_JWKS_URL
  ) {
    log.error('oidc_settings_incomplete');
    return null;
  }
  return oidc({
    id: 'oidc',
    issuer: c.OIDC_ISSUER,
    clientId: c.OIDC_CLIENT_ID,
    clientSecret: c.OIDC_CLIENT_SECRET,
    scopes: ['openid', 'profile', 'email'],
    authorizationEndpoint: c.OIDC_AUTHORIZATION_URL,
    tokenEndpoint: c.OIDC_TOKEN_URL,
    jwksUri: c.OIDC_JWKS_URL,
    fetch,
  });
}

/** Fail-closed allowlist check against OIDC_ALLOWED_SUBJECTS (`*` permits any user at issuer). */
export function fromGenericOidc(identity: Identity): SessionData | null {
  const { OIDC_ISSUER: issuer, OIDC_ALLOWED_SUBJECTS: allowed } = config();
  if (!issuer || identity.issuer !== issuer || !allowed?.length) return null;
  if (allowed.includes('*') || allowed.includes(identity.subject)) {
    return { issuer, subject: identity.subject };
  }
  return null;
}
