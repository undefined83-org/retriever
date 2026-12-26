import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { z } from 'zod';
import { mcpClient } from '../scripts/ci/docs-sync.mjs';
import { definitions } from '../src/lib/server/tools';

const endpoint = 'https://retriever.example/mcp';
const server = setupServer();
const listSourcesRequest = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number().int()]),
  method: z.literal('tools/call'),
  params: z.object({
    name: z.literal('list_sources'),
    arguments: definitions.list_sources.input,
  }),
});

let requests: number;
function mockEndpoint(respond: (request: Request, count: number) => Response | Promise<Response>) {
  server.use(
    http.post(endpoint, async ({ request }) => {
      const count = ++requests;
      const body: unknown = await request.json().catch(() => undefined);
      const parsed = listSourcesRequest.safeParse(body);
      if (!parsed.success) return HttpResponse.json(parsed.error.issues, { status: 400 });
      return respond(request, count);
    }),
  );
}

// AbortSignal.timeout ignores fake timers, so route it through the faked setTimeout.
const fakeTimeout = (ms: number) => {
  const c = new AbortController();
  setTimeout(() => c.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms);
  return c.signal;
};
const ok = (structuredContent: unknown, isError = false) =>
  HttpResponse.json({ jsonrpc: '2.0', id: 1, result: { structuredContent, isError } });
const rateLimited = (seconds: number) =>
  ok({ code: 'rate_limited', message: 'slow down', retry_after_seconds: seconds }, true);
// Never answers, but rejects when its signal aborts, as fetch does.
const stall = (request: Request) =>
  new Promise<Response>((_, reject) => {
    request.signal.throwIfAborted();
    request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
  });

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => {
  // Keep Node's network callbacks on the real event loop.
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(fakeTimeout);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  requests = 0;
});
afterEach(() => {
  server.resetHandlers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => server.close());
const call = () => mcpClient(endpoint, 't')('list_sources', { collection: 'product-docs' });
const settle = async <T>(p: Promise<T>) => {
  const start = Date.now();
  // `at` is when the call settled; leftover timers run after it.
  const result = p.then(
    (value) => ({ value, at: Date.now() - start }),
    (error) => ({ error, at: Date.now() - start }),
  );
  await vi.runAllTimersAsync();
  return result as Promise<{ value?: T; error?: any; at: number }>;
};

describe('mcpClient retries', () => {
  it('fails twice with a transient status, then succeeds', async () => {
    mockEndpoint((_request, count) => {
      if (count === 1) return HttpResponse.text('busy', { status: 503 });
      if (count === 2) return HttpResponse.error();
      return ok({ items: [] });
    });
    const r = await settle(call());
    expect(r.value).toEqual({ items: [] });
    expect(requests).toBe(3);
  });
  it('makes one call for a non-retryable status', async () => {
    mockEndpoint(() => HttpResponse.text('no', { status: 401 }));
    const r = await settle(call());
    expect(r.error.message).toContain('HTTP 401');
    expect(requests).toBe(1);
  });
  it('makes one call for a tool error and keeps its code', async () => {
    mockEndpoint(() => ok({ code: 'not_found', message: 'gone' }, true));
    const r = await settle(call());
    expect(r.error.code).toBe('not_found');
    expect(requests).toBe(1);
  });
  it('gives up after five retries of a transient status', async () => {
    mockEndpoint(() => HttpResponse.text('busy', { status: 502 }));
    const r = await settle(call());
    expect(r.error.message).toContain('HTTP 502');
    expect(requests).toBe(6);
  });
  it('waits out rate limits without spending retries', async () => {
    mockEndpoint((_request, count) => (count <= 8 ? rateLimited(2) : ok({ items: [] })));
    const p = call();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(requests).toBe(1);
    const r = await settle(p);
    expect(r.value).toEqual({ items: [] });
    expect(requests).toBe(9);
  });
  it('still waits out a rate limit after the transient retries are spent', async () => {
    mockEndpoint((_request, count) => {
      if (count <= 5) return HttpResponse.text('busy', { status: 503 });
      if (count === 6) return rateLimited(2);
      return ok({ items: [] });
    });
    const r = await settle(call());
    expect(r.value).toEqual({ items: [] });
    expect(requests).toBe(7);
  });
  it('makes one call for an HTTP 500 or a response that is not JSON-RPC', async () => {
    mockEndpoint((_request, count) =>
      count === 1 ? HttpResponse.text('oops', { status: 500 }) : HttpResponse.html('<html>'),
    );
    expect((await settle(call())).error.message).toContain('HTTP 500');
    expect((await settle(call())).error.message).toContain('not JSON-RPC');
    expect(requests).toBe(2);
  });
  it('makes one call for a permanent status whose body stalls', async () => {
    mockEndpoint((request) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          // MSW's Node interceptor sends the headers with the first body chunk.
          controller.enqueue(new TextEncoder().encode('unauthorized'));
          request.signal.addEventListener('abort', () => controller.error(request.signal.reason), {
            once: true,
          });
        },
      });
      return new HttpResponse(body, { status: 401, headers: { 'Transfer-Encoding': 'chunked' } });
    });
    const r = await settle(call());
    expect(r.error.message).toContain('HTTP 401');
    expect(r.at).toBe(60_000);
    expect(requests).toBe(1);
  });
  it('ends a Retry-After wait at the deadline', async () => {
    mockEndpoint(() => rateLimited(3_600));
    const r = await settle(call());
    expect(r.error.name).toBe('TimeoutError');
    expect(r.at).toBe(300_000);
    expect(requests).toBe(1);
  });
  it('stops at the deadline when every attempt stalls', async () => {
    mockEndpoint(stall);
    const r = await settle(call());
    expect(r.error.name).toBe('TimeoutError');
    expect(r.at).toBe(300_000);
    // Each attempt is cut at 60 s, so the five-minute deadline allows a few, never unbounded.
    expect(requests).toBeGreaterThan(1);
    expect(requests).toBeLessThanOrEqual(5);
  });
});
