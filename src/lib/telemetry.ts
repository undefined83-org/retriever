interface Collector {
  track(name: string): void;
  getConsent(): { telemetry: boolean; replay: boolean } | null;
  setConsent(consent: { telemetry: boolean; replay: boolean }): void;
}

const collector = () => (globalThis as { observatory?: Collector }).observatory;
const pending: string[] = [];
let started = false;
let waiting = false;
let last: string | undefined;

export function startTelemetry(): void {
  if (started || typeof window === 'undefined') return;

  const start = () => {
    waiting = false;
    const client = collector();
    if (!client || started) return;

    const consent = client.getConsent();
    if (!consent?.telemetry || consent.replay) {
      client.setConsent({ telemetry: true, replay: false });
    }
    started = true;
    for (const name of pending) client.track(name);
    pending.length = 0;
  };

  // The deferred collector has run by the window load event.
  if (collector() || document.readyState === 'complete') start();
  else if (!waiting) {
    waiting = true;
    window.addEventListener('load', start, { once: true });
  }
}

export function shown(name: string): void {
  if (typeof window === 'undefined' || name === last) return;
  last = name;

  const client = collector();
  if (started && client) client.track(name);
  else if (pending.length < 50) pending.push(name);
}
