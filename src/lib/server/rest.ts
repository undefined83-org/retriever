// Shared bearer authentication and error mapping for the JSON REST routes under /api.
import { json } from '@sveltejs/kit';
import { authenticate, rateLimit, type Principal } from './auth';
import { errorBody, ServiceError } from './errors';

const STATUS: Record<string, number> = {
  invalid_input: 400,
  forbidden: 403,
  not_found: 404,
  too_large: 413,
  unsupported_type: 415,
  parse_failed: 422,
  rate_limited: 429,
};

/** Runs `handle` for a valid bearer token and maps a ServiceError to its HTTP status. */
export async function restCall(
  request: Request,
  mutation: boolean,
  handle: (principal: Principal) => Promise<Response>,
  requiredScope?: string,
): Promise<Response> {
  const token = /^Bearer (.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  const principal = await authenticate(token);
  if (!principal)
    return json(
      { code: 'unauthorized', message: 'A valid bearer token is required' },
      { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
    );
  try {
    if (requiredScope && !principal.scopes?.includes(requiredScope))
      throw new ServiceError('forbidden', `The ${requiredScope} scope is required`);
    await rateLimit(principal, mutation);
    return await handle(principal);
  } catch (error) {
    const body = errorBody(error);
    return json(body, {
      status: STATUS[body.code] ?? 500,
      headers: 'retry_after_seconds' in body ? { 'Retry-After': String(body.retry_after_seconds) } : {},
    });
  }
}

/** The request body as JSON, or invalid_input. */
export async function jsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new ServiceError('invalid_input', 'The body must be JSON');
  }
}
