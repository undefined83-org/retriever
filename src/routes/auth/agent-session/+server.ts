// POST /auth/agent-session: swap an agent's Zitadel token for a 15-minute session cookie.
import { AuthError, empty, json } from '@retriever/auth';
import type { RequestHandler } from '@sveltejs/kit';
import { siteAuth, respond } from '#lib/server/site-auth';

export const POST: RequestHandler = async ({ request }) => {
  const agents = siteAuth()?.agents;
  if (!agents) return respond(empty(404));
  try {
    return respond(await agents.exchange(request));
  } catch (e) {
    if (e instanceof AuthError) return respond(json(e.status, { error: e.code }));
    throw e;
  }
};
