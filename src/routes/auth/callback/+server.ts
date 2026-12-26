import { log } from '#lib/server/log';
// GET /auth/callback: finish sign-in. Every exit clears the login cookie.
import { AuthError, clearCookie, empty, redirect } from '@retriever/auth';
import type { RequestHandler } from '@sveltejs/kit';
import {
  LOGIN_COOKIE,
  authorize,
  consumeLoginState,
  respond,
  siteAuth,
} from '#lib/server/site-auth';

export const GET: RequestHandler = async ({ request, url }) => {
  const a = siteAuth();
  if (!a) return respond(empty(503, [clearCookie(LOGIN_COOKIE)]));
  try {
    const { identity, returnTo } = await a.flow.callback(request, url, {
      identify: true,
      consume: consumeLoginState,
    });
    const session = identity && authorize(identity);
    if (!session) return respond(redirect('/signin?refused', [a.flow.clearCookie]));
    const { setCookie } = await a.sessions.create(session);
    return respond(redirect(returnTo ?? '/', [setCookie, a.flow.clearCookie]));
  } catch (e) {
    if (e instanceof AuthError) return respond(redirect('/signin?failed', [a.flow.clearCookie]));
    log.error({ err: e }, 'sign_in_failed');
    return respond(empty(500, [a.flow.clearCookie]));
  }
};
