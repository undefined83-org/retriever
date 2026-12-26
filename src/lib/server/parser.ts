import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LIMITS, config } from './config';
import { ServiceError, logInternal } from './errors';
import type { Page } from './chunker';
import { log } from './log';

// The worker already passed its error through safeErr, so the record is written as it arrives.
const workerLog = log.child({ thread: 'parser' }, { serializers: { err: (err: unknown) => err } });
export type Parsed = {
  pages: Page[];
  format: 'text' | 'markdown' | 'pdf';
  title?: string;
  parser: string;
  parserVersion: string;
};
export function validateText(parsed: Parsed) {
  const text = parsed.pages.map((p) => p.text).join('\n');
  if (Buffer.byteLength(text) > LIMITS.text)
    throw new ServiceError('too_large', 'Extracted text exceeds 2 MB');
  if (!text.trim()) throw new ServiceError('parse_failed', 'Document has no extractable text');
  if (text.includes('\u0000'))
    throw new ServiceError('parse_failed', 'Document contains binary NUL characters');
  return parsed;
}
// Trusted in-process test/diagnostic options; no tool accepts these fields.
type ParseOptions = {
  timeoutMs?: number;
  queueTimeoutMs?: number;
  testBehavior?: 'spin' | 'internal-error';
  onThread?: (threadId: number) => void;
};
let active = 0;
const waiting: (() => void)[] = [];
export async function parseDocument(
  bytes: Buffer,
  mediaType: string,
  options: ParseOptions = {},
): Promise<Parsed> {
  if (bytes.length > LIMITS.upload) throw new ServiceError('too_large', 'Upload exceeds 20 MiB');
  if (['text/plain', 'text/markdown'].includes(mediaType))
    return validateText({
      pages: [{ text: bytes.toString('utf8'), page: null }],
      format: mediaType === 'text/markdown' ? 'markdown' : 'text',
      parser: 'utf8',
      parserVersion: '1',
    });
  if (!['application/pdf', 'text/html', 'application/xhtml+xml'].includes(mediaType))
    throw new ServiceError('unsupported_type', 'Supported files: PDF, Markdown and plain text');
  if (active >= LIMITS.parserWorkers && waiting.length >= LIMITS.parserQueue)
    throw new ServiceError('rate_limited', 'Document parser is busy', true, {
      retry_after_seconds: 1,
    });
  return new Promise<Parsed>((resolve, reject) => {
    let worker: Worker | undefined,
      started = false,
      done = false;
    let parseTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown, value?: Parsed) => {
      if (done) return;
      done = true;
      clearTimeout(queueTimer);
      clearTimeout(parseTimer);
      if (started) {
        // Release capacity only after the timed-out CPU thread has terminated.
        void (worker?.terminate() ?? Promise.resolve()).finally(() => {
          active--;
          waiting.shift()?.();
        });
      } else {
        const i = waiting.indexOf(start);
        if (i >= 0) waiting.splice(i, 1);
      }
      if (error) reject(error);
      else resolve(value!);
    };
    const start = () => {
      started = true;
      active++;
      clearTimeout(queueTimer);
      parseTimer = setTimeout(
        () => finish(new ServiceError('parse_failed', 'Document parsing exceeded its time limit')),
        options.timeoutMs ?? LIMITS.parserTimeoutMs,
      );
      try {
        const production = config().NODE_ENV === 'production';
        const entry = path.resolve(
          production ? 'build/scripts/parser-worker.js' : 'src/lib/server/parser-worker.ts',
        );
        if (options.testBehavior && config().NODE_ENV !== 'test')
          throw new Error('Parser test behavior is restricted to test mode');
        const workerData = {
          bytes: new Uint8Array(bytes),
          mediaType,
          testBehavior: options.testBehavior,
        };
        const resourceLimits = { maxOldGenerationSizeMb: 256 };
        worker = production
          ? new Worker(pathToFileURL(entry), {
              workerData,
              resourceLimits,
              stdout: true,
              stderr: true,
            })
          : new Worker(
              `import('tsx/esm/api').then(({tsImport})=>tsImport(${JSON.stringify(pathToFileURL(entry).href)},${JSON.stringify(import.meta.url)}))`,
              { eval: true, workerData, resourceLimits, stdout: true, stderr: true },
            );
        // Drain library diagnostics; only sanitized internal log records are
        // forwarded via the structured worker protocol (never raw parser output).
        worker.stdout?.resume();
        worker.stderr?.resume();
        worker.on('message', (message) => {
          if (message.log) {
            workerLog.error(message.log, 'internal_error');
            return;
          }
          if (message.started !== undefined) {
            options.onThread?.(message.started);
            return;
          }
          if (message.error)
            finish(
              new ServiceError(
                message.error.code,
                message.error.message,
                message.error.retryable,
                message.error,
              ),
            );
          else finish(undefined, message.value);
        });
        worker.on('error', (error) => {
          logInternal(error, 'parser');
          finish(new ServiceError('parse_failed', 'Document parser failed'));
        });
        worker.on('exit', () => {
          if (!done)
            finish(new ServiceError('parse_failed', 'Document parser exited without a result'));
        });
      } catch (error) {
        logInternal(error, 'parser');
        finish(new ServiceError('parse_failed', 'Document parser could not start'));
      }
    };
    const queueTimer = setTimeout(
      () =>
        finish(
          new ServiceError(
            'rate_limited',
            'Document parser queue wait exceeded its time limit',
            true,
            { retry_after_seconds: 1 },
          ),
        ),
      options.queueTimeoutMs ?? LIMITS.parserQueueTimeoutMs,
    );
    if (active < LIMITS.parserWorkers) start();
    else waiting.push(start);
  });
}
