import {
  createMcpHandler,
  hostHeaderValidationResponse,
  originValidationResponse,
} from '@modelcontextprotocol/server';
import type { RequestHandler } from './$types';
import { authenticate } from '#lib/server/auth';
import { origin } from '#lib/server/config';
import { createServer } from '#lib/server/tools';
const handler = createMcpHandler(
  (ctx) => {
    if (!ctx.authInfo?.extra?.principalId) throw new Error('Authenticated principal required');
    return createServer({
      id: String(ctx.authInfo.extra.principalId),
      name: ctx.authInfo.clientId,
      token: ctx.authInfo.token,
    });
  },
  { legacy: 'stateless', maxRequestBodySize: 30 * 1024 * 1024 },
);
const serve: RequestHandler = async ({ request }) => {
  const own = origin();
  const allowed = [new URL(own).hostname];
  const invalid =
    hostHeaderValidationResponse(request, allowed) ?? originValidationResponse(request, allowed);
  if (invalid) return invalid;
  // Helpers compare hostnames. Also enforce scheme and port for browser requests.
  if (request.headers.has('origin') && request.headers.get('origin') !== own)
    return new Response('Invalid origin', { status: 403 });
  const token = /^Bearer (.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  const principal = await authenticate(token);
  if (!principal)
    return new Response('Unauthorized', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store' },
    });
  return handler.fetch(request, {
    authInfo: {
      token: principal.token,
      clientId: principal.name,
      scopes: ['collections:granted'],
      extra: { principalId: principal.id },
    },
  });
};
export const POST = serve;
export const GET = serve;
export const DELETE = serve;
