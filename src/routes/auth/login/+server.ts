// GET /auth/login?returnTo=/p/paste/: start sign-in with Zitadel, or GitLab without its settings.
import { empty, redirect } from '@retriever/auth';
import type { RequestHandler } from '@sveltejs/kit';
import { siteAuth, respond } from '#lib/server/site-auth';

export const GET: RequestHandler = ({ url }) => {
  const a = siteAuth();
  if (!a) return respond(empty(503));
  const { location, setCookie } = a.flow.start({ returnTo: url.searchParams.get('returnTo') });
  return respond(redirect(location, [setCookie]));
};
