// POST /auth/logout: revoke the session. Only this site's own pages may send it.
import { empty, redirect } from '@retriever/auth';
import type { RequestHandler } from './$types';
import { respond, sameOrigin, siteAuth } from '#lib/server/site-auth';

export const POST: RequestHandler = async ({ request }) => {
  if (!sameOrigin(request)) return respond(empty(403));
  const a = siteAuth();
  if (!a) return respond(redirect('/signin', [], 303));
  await a.sessions.revoke(request);
  return respond(redirect('/signin', [a.sessions.clearCookie], 303));
};
