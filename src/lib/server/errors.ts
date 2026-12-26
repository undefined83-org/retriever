import { log } from './log';
import { safeErr } from './safe-err';
import { isMainThread, parentPort } from 'node:worker_threads';
export type Code =
  | 'not_found'
  | 'forbidden'
  | 'invalid_input'
  | 'too_large'
  | 'unsupported_type'
  | 'blocked_url'
  | 'fetch_failed'
  | 'parse_failed'
  | 'rate_limited'
  | 'stale_citation'
  | 'content_blocked'
  | 'scan_unavailable'
  | 'internal';
export class ServiceError extends Error {
  constructor(
    public code: Code,
    message: string,
    public retryable = false,
    public details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
export const notFound = () => new ServiceError('not_found', 'Not found');
// Errors are logged only through safeErr: never their message, detail or stack, which can carry a
// token or passage text (structured-logging, upstream-tracker#16). A parser worker sends the already
// sanitized record to the main thread, which writes it.
export function logInternal(error: unknown, context = 'service') {
  if (!isMainThread && parentPort)
    parentPort.postMessage({ log: { context, err: safeErr(error) } });
  else log.error({ err: error, context }, 'internal_error');
}
export function errorBody(error: unknown) {
  if (!(error instanceof ServiceError) || error.code === 'internal') logInternal(error);
  if (error instanceof ServiceError)
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...error.details,
    };
  // No SQL, filesystem paths, URLs containing credentials, or token contents in client errors.
  return {
    code: 'internal' as const,
    message: 'Internal service error; retry later',
    retryable: true,
  };
}
