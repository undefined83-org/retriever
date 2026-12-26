// Zitadel in place of GitLab (deployment#816). With the client settings present, people sign
// in through Zitadel at the same /auth/login and /auth/callback; without them GitLab is used, so
// removing the settings switches back. Agents listed in ZITADEL_AGENTS swap their own machine
// user's token for a 15-minute session at POST /auth/agent-session.
import {
  agentSessions,
  bearerTokens,
  oidc,
  type Fetch,
  type Identity,
  type Provider,
  type serverSessions,
} from '@retriever/auth';
import { config } from './config';
import { log } from './log';

/** The operator's Zitadel user, and the GitLab identity their sessions have always carried. */
const OPERATOR = '371712419703029764';
const GITLAB_OPERATOR = { issuer: 'https://gitlab.example', subject: '34' } as const;
export const AGENT_SESSION_SECONDS = 15 * 60;

type SessionData = { issuer: string; subject: string };

/** The Zitadel provider, or null to keep GitLab. */
export function zitadelProvider(fetch?: Fetch): Provider | null {
  const {
    ZITADEL_ISSUER: issuer,
    ZITADEL_CLIENT_ID: clientId,
    ZITADEL_CLIENT_SECRET: clientSecret,
  } = config();
  if (!clientId && !clientSecret) return null;
  if (!issuer || !clientId || !clientSecret) {
    log.error('zitadel_settings_incomplete');
    return null;
  }
  return oidc({
    id: 'zitadel',
    issuer,
    clientId,
    clientSecret,
    scopes: ['openid', 'profile'],
    authorizationEndpoint: `${issuer}/oauth/v2/authorize`,
    tokenEndpoint: `${issuer}/oauth/v2/token`,
    jwksUri: `${issuer}/oauth/v2/keys`,
    fetch,
  });
}

/** The operator's Zitadel identity as the GitLab one, so their data stays theirs. Others get null. */
export function fromZitadel(identity: Identity): SessionData | null {
  const operator = identity.issuer === config().ZITADEL_ISSUER && identity.subject === OPERATOR;
  return operator ? { ...GITLAB_OPERATOR } : null;
}

/** Sign-in for the listed agents, or null when none is listed. Each keeps its own Zitadel identity. */
export function zitadelAgents(
  sessions: ReturnType<typeof serverSessions<SessionData>>,
  fetch?: Fetch,
) {
  const {
    ZITADEL_ISSUER: issuer,
    ZITADEL_PROJECT_ID: audience,
    ZITADEL_AGENTS: subjects,
  } = config();
  if (!issuer || !audience || !subjects?.length) return null;
  return agentSessions<SessionData>({
    bearer: bearerTokens({
      issuer,
      jwksUri: `${issuer}/oauth/v2/keys`,
      audience,
      subjects,
      roles: ['user'],
      fetch,
    }),
    sessions,
    maxAgeSeconds: AGENT_SESSION_SECONDS,
    data: ({ subject }) => {
      log.info({ subject }, 'zitadel_agent_signed_in');
      return { issuer, subject };
    },
  });
}
