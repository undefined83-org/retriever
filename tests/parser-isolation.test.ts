import { afterEach, it, expect, vi } from 'vitest';
import { captureLog } from './log-capture';
import http from 'node:http';
import { once } from 'node:events';
import { threadId as mainThreadId } from 'node:worker_threads';
import { PDFDocument } from 'pdf-lib';
import { parseDocument } from '../src/lib/server/parser';
import { LIMITS } from '../src/lib/server/config';

// Observe real workers without changing their entrypoint, protocol or CPU task.
// Keeping ownership also lets failed assertions clean up every spawned thread.
const workers = vi.hoisted(
  () => [] as { worker: import('node:worker_threads').Worker; exited: Promise<number> }[],
);
vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(...args: ConstructorParameters<typeof actual.Worker>) {
        super(...args);
        workers.push({
          worker: this,
          exited: new Promise<number>((resolve) => this.once('exit', resolve)),
        });
      }
    },
  };
});
afterEach(async () => {
  try {
    // Settle queued parses and deadlines even if a test failed before advancing
    // its clock. Worker IO and the test runner's watchdog remain real.
    if (vi.isFakeTimers()) await vi.runAllTimersAsync();
  } finally {
    try {
      await Promise.all(workers.splice(0).map(({ worker }) => worker.terminate()));
    } finally {
      vi.useRealTimers();
    }
  }
});
const html = Buffer.from(
  '<html><head><title>Synthetic relay</title></head><body><article><p>' +
    'The synthetic relay waits for its copper beacon. '.repeat(40) +
    '</p></article></body></html>',
);
function spin(timeoutMs: number, queueTimeoutMs = 120_000) {
  let started!: (id: number) => void;
  const thread = new Promise<number>((resolve) => {
    started = resolve;
  });
  let settled = false;
  const outcome = parseDocument(html, 'text/html', {
    timeoutMs,
    queueTimeoutMs,
    testBehavior: 'spin',
    onThread: started,
  })
    .then(
      (value) => ({ value, error: undefined }),
      (error) => ({ value: undefined, error }),
    )
    .then((result) => {
      settled = true;
      return result;
    });
  return {
    // If startup fails, reject instead of waiting forever for a started message.
    get thread() {
      return Promise.race([
        thread,
        outcome.then(({ error }) => {
          throw error ?? new Error('Parser finished before startup');
        }),
      ]);
    },
    outcome,
    get settled() {
      return settled;
    },
  };
}
function parserClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}
it('runs a CPU-bound parser in a non-main thread and times it out while HTTP and another parser respond', async () => {
  parserClock();
  const server = http.createServer((_req, res) => res.end('responsive'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const slow = spin(10_000);
  try {
    const threadId = await slow.thread;
    expect(threadId).toBeGreaterThan(0);
    expect(threadId).not.toBe(mainThreadId);
    const slowWorker = workers.find(({ worker }) => worker.threadId === threadId)!;
    expect(slowWorker).toBeDefined();
    const response = fetch(`http://127.0.0.1:${port}`).then((r) => r.text());
    let otherThread = 0;
    const other = parseDocument(html, 'text/html', {
      timeoutMs: 60_000,
      onThread: (id) => {
        otherThread = id;
      },
    });
    // Advance only the execution deadline; no real-time startup/HTTP SLA.
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await slow.outcome).error).toMatchObject({
      code: 'parse_failed',
      retryable: false,
      message: 'Document parsing exceeded its time limit',
    });
    expect(await slowWorker.exited).toBe(1);
    expect(slowWorker.worker.threadId).toBe(-1);
    expect(await response).toBe('responsive');
    expect((await other).pages[0].text).toContain('copper beacon');
    expect(otherThread).toBeGreaterThan(0);
    expect(otherThread).not.toBe(mainThreadId);
    expect(otherThread).not.toBe(threadId);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
it('returns retryable errors for queue saturation and queue wait', async () => {
  parserClock();
  const blockers = Array.from({ length: LIMITS.parserWorkers }, () => spin(60_000));
  // Admission reserves slots synchronously, before costly worker bootstrap.
  // We deliberately do not wait for blocker thread messages.
  const blockerWorkers = workers.slice();
  expect(blockerWorkers).toHaveLength(LIMITS.parserWorkers);
  const waiting = Array.from({ length: LIMITS.parserQueue }, () =>
    parseDocument(html, 'text/html', { timeoutMs: 10_000, queueTimeoutMs: 100 }).catch(
      (error) => error,
    ),
  );
  await expect(parseDocument(html, 'text/html')).rejects.toMatchObject({
    code: 'rate_limited',
    retryable: true,
    message: 'Document parser is busy',
    details: { retry_after_seconds: 1 },
  });
  await vi.advanceTimersByTimeAsync(100);
  for (const error of await Promise.all(waiting))
    expect(error).toMatchObject({
      code: 'rate_limited',
      retryable: true,
      message: 'Document parser queue wait exceeded its time limit',
      details: { retry_after_seconds: 1 },
    });
  expect(workers).toHaveLength(LIMITS.parserWorkers);
  await vi.advanceTimersByTimeAsync(60_000);
  for (const result of await Promise.all(blockers.map((b) => b.outcome)))
    expect(result.error).toMatchObject({ code: 'parse_failed', retryable: false });
  await Promise.all(blockerWorkers.map((w) => w.exited));
  expect((await parseDocument(html, 'text/html')).pages[0].text).toContain('copper beacon');
});
it('gives a queued parser a fresh execution budget after admission', async () => {
  parserClock();
  const blockers = Array.from({ length: LIMITS.parserWorkers }, () => spin(60_000));
  const blockerWorkers = workers.slice();
  const queued = spin(10_000);
  await vi.advanceTimersByTimeAsync(20_000);
  // Wait exceeds the entire parse budget, yet the queued request is still live
  // and has not created a worker. Queue expiry has its own 120s budget.
  expect(queued.settled).toBe(false);
  expect(workers).toHaveLength(LIMITS.parserWorkers);
  await Promise.all(blockerWorkers.map(({ worker }) => worker.terminate()));
  await Promise.all(blockers.map((b) => b.outcome));
  // Flush admission-time timers before waiting for worker bootstrap.
  await vi.advanceTimersByTimeAsync(0);
  const threadId = await queued.thread;
  expect(threadId).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(queued.settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect((await queued.outcome).error).toMatchObject({
    code: 'parse_failed',
    retryable: false,
    message: 'Document parsing exceeded its time limit',
  });
  await Promise.all(workers.map((w) => w.exited));
  expect((await parseDocument(html, 'text/html')).pages[0].text).toContain('copper beacon');
});
it('forwards sanitized internal worker logs to the main process', async () => {
  const log = captureLog();
  try {
    await expect(
      parseDocument(html, 'text/html', { testBehavior: 'internal-error' }),
    ).rejects.toMatchObject({ code: 'internal', retryable: true });
    expect(log.lines()).toContainEqual(
      expect.objectContaining({
        level: 'error',
        msg: 'internal_error',
        thread: 'parser',
        err: expect.objectContaining({ category: 'error' }),
      }),
    );
    expect(log.raw().join('')).not.toContain('Synthetic internal parser failure');
  } finally {
    log.restore();
  }
});
it('rejects oversized extracted HTML as too_large', async () => {
  const large = Buffer.from(
    '<html><body><article><p>' +
      'Synthetic article sentence. '.repeat(80_000) +
      '</p></article></body></html>',
  );
  await expect(parseDocument(large, 'text/html')).rejects.toMatchObject({
    code: 'too_large',
    retryable: false,
  });
});
it('rejects a PDF over the page cap before extracting text', async () => {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < LIMITS.pdfPages + 1; i++) pdf.addPage();
  await expect(
    parseDocument(Buffer.from(await pdf.save()), 'application/pdf'),
  ).rejects.toMatchObject({
    code: 'too_large',
    message: `PDF exceeds ${LIMITS.pdfPages} pages`,
    retryable: false,
  });
});
