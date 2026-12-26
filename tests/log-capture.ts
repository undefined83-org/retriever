import { vi } from 'vitest';

/**
 * Captures everything server code writes while the spies are on: the server logger's JSON lines on stdout
 * (src/lib/server/log.ts) and any stray stdout, stderr or console output, so a reintroduced console.error or
 * a plain-text line is seen by the canary checks too.
 */
export function captureLog() {
  const writes: string[] = [];
  const keep = (chunk: unknown) => {
    writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString());
    return true;
  };
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation(keep),
    vi.spyOn(process.stderr, 'write').mockImplementation(keep),
    ...(['error', 'warn', 'log', 'info', 'debug'] as const).map((m) =>
      vi
        .spyOn(console, m)
        .mockImplementation((...a: unknown[]) => void keep(a.map(String).join(' '))),
    ),
  ];
  const structured = (s: string) => s.startsWith('{"level":');
  const lines = () => writes.filter(structured).map((s) => JSON.parse(s) as Record<string, any>);
  return {
    /** All captured text, for canary checks. */
    raw: () => [...writes],
    lines,
    /** Error-level logger lines plus any output that did not come from the logger. */
    problems: () => [
      ...lines().filter((l) => l.level === 'error' || l.level === 'fatal'),
      ...writes.filter((s) => !structured(s)),
    ],
    clear: () => {
      writes.length = 0;
    },
    restore: () => spies.forEach((s) => s.mockRestore()),
  };
}
