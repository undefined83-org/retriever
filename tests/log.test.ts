import { expect, it, vi } from 'vitest';

// Vitest runs without the SvelteKit plugin, so the hooks' $app import needs a stand-in.
vi.mock('$app/env', () => ({ building: false }));
import { handleError } from '../src/hooks.server';
import { log } from '../src/lib/server/log';
import { captureLog } from './log-capture';

it("watchdog#16: the server logger writes level, time, service, the error's code and redacts secrets", () => {
  const logged = captureLog();
  try {
    const err = Object.assign(new Error('connect SECRET-CANARY'), { code: 'ECONNREFUSED' });
    log.error(
      { err, token: 'SECRET-CANARY', request: { password: 'SECRET-CANARY' } },
      'probe_failed',
    );
    const [line] = logged.lines();
    expect(line).toMatchObject({
      level: 'error',
      msg: 'probe_failed',
      service: 'retriever',
      token: '[redacted]',
      err: { code: 'ECONNREFUSED', category: 'system' },
    });
    expect(line!.request.password).toBe('[redacted]');
    expect(Date.parse(line!.time)).not.toBeNaN();
    expect(logged.raw().join('')).not.toContain('SECRET-CANARY');
  } finally {
    logged.restore();
  }
});

it('watchdog#16: an unexpected request error is logged through safeErr, not printed with its stack', async () => {
  const logged = captureLog();
  try {
    const err = Object.assign(new Error('boom SECRET-CANARY'), { code: '57014' });
    const event = {
      request: new Request('http://localhost/api/search'),
      route: { id: '/api/search' },
    };
    await handleError({ kind: 'unknown', error: err, event } as never);
    await handleError({ kind: 'framework', error: new Error('not found'), event } as never);
    expect(logged.lines()).toMatchObject([
      {
        level: 'error',
        msg: 'unhandled_request_error',
        method: 'GET',
        route: '/api/search',
        err: { category: 'database', code: '57014' },
      },
    ]);
    expect(logged.raw()).toHaveLength(1);
    expect(logged.raw().join('')).not.toContain('SECRET-CANARY');
  } finally {
    logged.restore();
  }
});

it("watchdog#16: an unknown LOG_LEVEL, even an inherited name like toString, falls back to info", async () => {
  for (const wanted of ["toString", "constructor", "typo"]) {
    vi.resetModules();
    vi.stubEnv("LOG_LEVEL", wanted);
    const fresh = await import("../src/lib/server/log");
    expect(fresh.log.level).toBe("info");
  }
  vi.unstubAllEnvs();
  vi.resetModules();
});
