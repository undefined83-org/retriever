import { building } from '$app/env';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { logInternal } from '#lib/server/errors';
import { config, loadConfig } from '#lib/server/config';
import { renderObservatoryScriptTag } from '#lib/server/observatory';
import { log } from '#lib/server/log';
import { registerUrlRefreshMetrics, startMetrics, stopMetrics } from '#lib/server/metrics';
import { startUrlRefreshScheduler, urlRefreshHealthCounts } from '#lib/server/url-refresh';
import { startWorker, stopWorker } from '#lib/server/worker';
import { closeUsage, startUsagePruning } from '#lib/server/usage';
// RETRIEVER_WORKER=off: a separate `retriever-worker` Deployment (build/scripts/worker.js) claims
// jobs, so this process only serves HTTP and prunes usage rows.
// A bad or missing setting stops the server here, before the first request (retriever#19).
if (!building) loadConfig('web');
const inProcessWorker = config().RETRIEVER_WORKER !== 'off';
const metricsPort = config().METRICS_PORT;
if (!building && metricsPort) {
  registerUrlRefreshMetrics(urlRefreshHealthCounts);
  startMetrics(metricsPort);
}
let boot: Promise<void> | undefined;
// adapter-node emits this after SIGTERM/SIGINT once the HTTP server has closed.
process.once('sveltekit:shutdown' as 'beforeExit', () => {
  void stopWorker()
    .then(() => closeUsage())
    .then(() => stopMetrics())
    .catch((error) => logInternal(error, 'shutdown'));
});
// Without this hook SvelteKit prints an unexpected error's stack to stderr; log it through safeErr instead.
// The client keeps SvelteKit's default 500 "Internal Error".
export const handleError: HandleServerError = ({ kind, error, event }) => {
  if (kind === 'unknown')
    log.error(
      { err: error, method: event.request.method, route: event.route.id },
      'unhandled_request_error',
    );
};
export const handle: Handle = async ({ event, resolve }) => {
  if (!building && !['/healthz', '/docs', '/docs.md', '/llms.txt'].includes(event.url.pathname)) {
    // Migrations run in the deploy step (migrate init container), never here.
    boot ??= Promise.resolve()
      .then(() =>
        inProcessWorker
          ? startWorker()
          : Promise.all([startUsagePruning(), startUrlRefreshScheduler()]).then(() => undefined),
      )
      .catch((e) => {
        boot = undefined;
        throw e;
      });
    try {
      await boot;
    } catch (error) {
      logInternal(error, 'boot');
      return new Response('Service initializing', { status: 503 });
    }
  }
  const telemetry = renderObservatoryScriptTag({
    endpoint: config().OBSERVATORY_ENDPOINT ?? '',
    appKey: config().OBSERVATORY_APP_KEY ?? '',
  });
  const response = await resolve(event, {
    transformPageChunk: ({ html }) => html.replace('%retriever.telemetry%', telemetry),
  });
  const { pathname } = event.url;
  const isConsole = pathname === '/console' || pathname.startsWith('/console/');
  const isApi = pathname === '/mcp' || pathname.startsWith('/api/');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (!response.headers.has('Referrer-Policy'))
    response.headers.set(
      'Referrer-Policy',
      isConsole || isApi ? 'no-referrer' : 'strict-origin-when-cross-origin',
    );
  if (!response.headers.has('Content-Security-Policy'))
    response.headers.set(
      'Content-Security-Policy',
      isApi
        ? "default-src 'none'; frame-ancestors 'none'"
        : "base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
    );
  if (isConsole || isApi) response.headers.set('Cache-Control', 'no-store');
  return response;
};
