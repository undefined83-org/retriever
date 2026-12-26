import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function fakeCollector(consent: { telemetry: boolean; replay: boolean } | null) {
  return {
    getConsent: () => consent,
    setConsent: vi.fn((next: { telemetry: boolean; replay: boolean }) => {
      consent = next;
    }),
    track: vi.fn<(name: string) => void>(),
  };
}

describe('Observatory telemetry', () => {
  let browser: EventTarget;

  beforeEach(() => {
    vi.resetModules();
    browser = new EventTarget();
    vi.stubGlobal('window', browser);
    vi.stubGlobal('document', { readyState: 'loading' });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('sets telemetry-only consent before flushing distinct views in order', async () => {
    const { shown, startTelemetry } = await import('../src/lib/telemetry');
    startTelemetry();
    startTelemetry();
    shown('search');
    shown('search');
    shown('home');

    const client = fakeCollector({ telemetry: true, replay: true });
    vi.stubGlobal('observatory', client);
    browser.dispatchEvent(new Event('load'));
    shown('home');
    shown('search');

    expect(client.setConsent).toHaveBeenCalledExactlyOnceWith({ telemetry: true, replay: false });
    expect(client.setConsent.mock.invocationCallOrder[0]).toBeLessThan(client.track.mock.invocationCallOrder[0]);
    expect(client.track.mock.calls).toEqual([['search'], ['home'], ['search']]);
  });

  it('starts immediately when the collector is ready', async () => {
    const client = fakeCollector(null);
    vi.stubGlobal('observatory', client);
    const { shown, startTelemetry } = await import('../src/lib/telemetry');
    startTelemetry();
    shown('home');

    expect(client.getConsent()).toEqual({ telemetry: true, replay: false });
    expect(client.track).toHaveBeenCalledExactlyOnceWith('home');
  });

  it('tolerates a missing collector', async () => {
    vi.stubGlobal('document', { readyState: 'complete' });
    const { shown, startTelemetry } = await import('../src/lib/telemetry');
    expect(() => {
      startTelemetry();
      shown('home');
    }).not.toThrow();
  });
});
