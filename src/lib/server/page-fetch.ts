import pRetry, { AbortError } from 'p-retry';
import { z } from 'zod';
import { config, firewallUrlConfigured, LIMITS } from './config';
import { ServiceError } from './errors';
import { log } from './log';
import { parseDocument, type Parsed } from './parser';
import { TrustedError } from './safe-err';
import { fetchUrl, resolvePublic, type FetchValidators } from './url';

// URL ingest (undefined83-org/retriever#27): fetch, extract, render a script-only shell through self-hosted
// Firecrawl when configured, and scan what will be indexed through llm-firewall before the worker
// stores anything. The firewall contract is infra/llm-firewall src/server.ts and src/scan.ts:
// POST /v1/scan {text?, html?} with a bearer caller token returns {verdict, reasons, ...}, verdict
// pass | warn | block | hold; bodies over 2 MiB get 413 and text over MAX_CHARS a `hold`.

/** Deadlines and retry counts (skill retries-timeouts). */
export const PAGE_FETCH = {
  /** One firewall request; Horizon scores ~1,000-token windows on one CPU. */
  scanAttemptMs: 60_000,
  /** Every scan request of one fetched page together. */
  scanDeadlineMs: 600_000,
  /** One Firecrawl render, and every render attempt together. */
  renderAttemptMs: 60_000,
  renderDeadlineMs: 150_000,
  /** Transient failures (network, 429, 502-504) retried with jittered backoff. */
  retries: 2,
  minRetryMs: 500,
  /** Firewall answers are small; a Firecrawl answer holds at most the page twice (markdown, HTML). */
  scanResponseBytes: 64 * 1024,
  renderResponseBytes: 2 * LIMITS.upload,
  /** Static text shorter than this, from HTML that has a <script>, counts as a script shell. */
  shellChars: 200,
};
type Options = Partial<typeof PAGE_FETCH>;
const RETRYABLE_HTTP = new Set([408, 429, 502, 503, 504]);
const HTML_TYPES = ['text/html', 'application/xhtml+xml'];
// Messages of the parser's two "no text" outcomes (parser-core.ts and parser.ts validateText).
const NO_TEXT = new Set(['HTML has no readable main text', 'Document has no extractable text']);

/** Whether scanning and the Firecrawl fallback are on; logged by the worker at start. */
export function urlScanning() {
  const c = config();
  return {
    llm_firewall: c.LLM_FIREWALL_RETRIEVER_TOKEN ? ('on' as const) : ('off' as const),
    reject_warn: c.LLM_FIREWALL_REJECT_WARN,
    firecrawl: c.FIRECRAWL_URL ? ('on' as const) : ('off' as const),
  };
}
/** Whether missing LLM_FIREWALL_RETRIEVER_TOKEN must fail closed instead of skipping scanning. */
function firewallRequired() {
  return config().NODE_ENV === 'production' || firewallUrlConfigured();
}
function assertFirewallConfigured(via: 'static' | 'firecrawl') {
  const c = config();
  if (c.LLM_FIREWALL_RETRIEVER_TOKEN || !firewallRequired()) return;
  log.error({ via, node_env: c.NODE_ENV }, 'llm_firewall_unconfigured');
  throw new ServiceError(
    'scan_unavailable',
    'The prompt-injection firewall token is not configured, so this URL was not indexed',
    false,
  );
}
export function logUrlScanning() {
  const state = urlScanning();
  if (state.llm_firewall === 'on') log.info(state, 'url_scanning');
  else if (firewallRequired()) log.error(state, 'url_scanning');
  else log.warn(state, 'url_scanning');
}

/** A failed call to the firewall or Firecrawl. The message is a constant; `transient` allows a retry. */
class UpstreamError extends TrustedError {
  constructor(
    message: string,
    readonly transient: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
const httpError = (service: string, status: number) =>
  new UpstreamError(`${service}_http_${status}`, status >= 500 || RETRYABLE_HTTP.has(status));

/** POST JSON with an attempt timeout under the caller's deadline; returns the parsed answer. */
async function postJson(
  service: 'llm_firewall' | 'firecrawl',
  url: string,
  token: string | undefined,
  body: unknown,
  signal: AbortSignal,
  maxBytes: number,
) {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
  } catch (error) {
    throw new UpstreamError(`${service}_unreachable`, true, { cause: error });
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    throw httpError(service, res.status);
  }
  let text: string;
  try {
    text = await readCapped(res, maxBytes);
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError(`${service}_interrupted`, true, { cause: error });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UpstreamError(`${service}_not_json`, false);
  }
}
async function readCapped(res: Response, maxBytes: number) {
  if (Number(res.headers.get('content-length') ?? 0) > maxBytes) {
    await res.body?.cancel();
    throw new UpstreamError('response_too_large', false);
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body ?? []) {
    size += part.byteLength;
    if (size > maxBytes) throw new UpstreamError('response_too_large', false);
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}
/** p-retry with jittered backoff; only transient failures are retried, all under `deadline`. */
function withRetry<T>(
  attempt: (signal: AbortSignal) => Promise<T>,
  deadline: AbortSignal,
  attemptMs: number,
  o: typeof PAGE_FETCH,
) {
  return pRetry(
    async () => {
      try {
        return await attempt(AbortSignal.any([deadline, AbortSignal.timeout(attemptMs)]));
      } catch (error) {
        if (error instanceof UpstreamError && !error.transient) throw new AbortError(error);
        throw error;
      }
    },
    {
      retries: o.retries,
      factor: 2,
      minTimeout: o.minRetryMs,
      maxTimeout: o.minRetryMs * 8,
      randomize: true,
      signal: deadline,
      shouldRetry: ({ error }) => error instanceof UpstreamError && error.transient,
    },
  );
}

const Verdict = z.object({
  verdict: z.enum(['pass', 'warn', 'block', 'hold']),
  reasons: z.array(z.string()).default([]),
});
/** Splits `value` into pieces of at most `max` characters: HTML before a tag, text after a space. */
export function scanPieces(value: string, max: number, html: boolean): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (value.length - start > max) {
    let end = start + max;
    const cut = html
      ? value.lastIndexOf('<', end - 1)
      : Math.max(value.lastIndexOf(' ', end - 1), value.lastIndexOf('\n', end - 1)) + 1;
    if (cut > start + max / 2) end = cut;
    // Never split a surrogate pair.
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff && end - 1 > start) end--;
    pieces.push(value.slice(start, end));
    start = end;
  }
  pieces.push(value.slice(start));
  return pieces.filter((p) => p.trim());
}
// Reasons are the firewall's rule names; keep only that shape, so the log never carries page text.
const safeReasons = (reasons: string[]) =>
  reasons.filter((r) => /^[a-z][a-z0-9_]*(?::[a-z0-9_-]{1,64})?$/.test(r)).slice(0, 20);
type Part = { kind: 'html' | 'text'; value: string };
/**
 * Scans every part, piece by piece, and throws on the first rejection. Fails closed whenever
 * `LLM_FIREWALL_RETRIEVER_TOKEN` is missing in production or with `LLM_FIREWALL_URL` set, and on
 * every firewall error or timeout (`scan_unavailable`).
 */
async function scanParts(parts: Part[], via: 'static' | 'firecrawl', o: typeof PAGE_FETCH) {
  assertFirewallConfigured(via);
  const c = config();
  const token = c.LLM_FIREWALL_RETRIEVER_TOKEN;
  if (!token) return;
  const deadline = AbortSignal.timeout(o.scanDeadlineMs);
  for (const part of parts)
    for (const piece of scanPieces(part.value, c.LLM_FIREWALL_MAX_CHARS, part.kind === 'html')) {
      let result: z.infer<typeof Verdict>;
      try {
        result = await withRetry(
          async (signal) => {
            const answer = Verdict.safeParse(
              await postJson(
                'llm_firewall',
                `${c.LLM_FIREWALL_URL}/v1/scan`,
                token,
                { [part.kind]: piece },
                signal,
                o.scanResponseBytes,
              ),
            );
            if (!answer.success) throw new UpstreamError('llm_firewall_bad_answer', false);
            return answer.data;
          },
          deadline,
          o.scanAttemptMs,
          o,
        );
      } catch (error) {
        log.error({ err: error, part: part.kind, via }, 'llm_firewall_failed');
        throw new ServiceError(
          'scan_unavailable',
          'The prompt-injection firewall could not scan this URL, so it was not indexed',
          error instanceof UpstreamError ? error.transient : true,
        );
      }
      const { verdict } = result;
      const rejected =
        verdict === 'hold' ||
        verdict === 'block' ||
        (verdict === 'warn' && c.LLM_FIREWALL_REJECT_WARN === 'on');
      if (verdict === 'pass') continue;
      const fields = { verdict, reasons: safeReasons(result.reasons), part: part.kind, via };
      if (!rejected) {
        log.warn(fields, 'llm_firewall_warn');
        continue;
      }
      log.warn(fields, 'llm_firewall_rejected');
      throw new ServiceError(
        'content_blocked',
        `The prompt-injection firewall rejected this URL's content (verdict ${verdict}); it was not indexed`,
      );
    }
}

const Scrape = z.object({
  success: z.literal(true),
  data: z.object({
    markdown: z.string().optional(),
    html: z.string().optional(),
    metadata: z
      .object({
        title: z.string().optional(),
        statusCode: z.number().optional(),
        url: z.string().optional(),
        sourceURL: z.string().optional(),
      })
      .optional(),
  }),
});
async function assertPublicUrl(raw: string, invalidMessage: string) {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(raw);
  } catch {
    throw new ServiceError('blocked_url', invalidMessage);
  }
  await resolvePublic(parsedUrl);
}
/** Renders `url` through self-hosted Firecrawl (POST /v1/scrape): its main-content markdown and HTML. */
async function render(url: string, base: string, o: typeof PAGE_FETCH) {
  // Validate before handing the URL to Firecrawl (guards against direct/private targets or DNS rebinding).
  await assertPublicUrl(url, 'URL is not valid');
  const deadline = AbortSignal.timeout(o.renderDeadlineMs);
  let scraped: z.infer<typeof Scrape>['data'];
  try {
    scraped = await withRetry(
      async (signal) => {
        const answer = Scrape.safeParse(
          await postJson(
            'firecrawl',
            `${base}/v1/scrape`,
            config().FIRECRAWL_API_KEY,
            {
              url,
              formats: ['markdown', 'html'],
              onlyMainContent: true,
              timeout: Math.max(1_000, Math.min(o.renderAttemptMs - 5_000, 30_000)),
            },
            signal,
            o.renderResponseBytes,
          ),
        );
        if (!answer.success) throw new UpstreamError('firecrawl_bad_answer', false);
        return answer.data.data;
      },
      deadline,
      o.renderAttemptMs,
      o,
    );
  } catch (error) {
    log.error({ err: error }, 'firecrawl_failed');
    throw new ServiceError(
      'fetch_failed',
      'Rendering the URL through Firecrawl failed',
      error instanceof UpstreamError ? error.transient : true,
    );
  }
  const status = scraped.metadata?.statusCode;
  if (status !== undefined && (status < 200 || status >= 300))
    throw new ServiceError('fetch_failed', `URL returned HTTP ${status}`, status >= 500);
  // Firecrawl follows redirects itself: every reported final URL must also resolve publicly.
  const reported = new Set(
    [scraped.metadata?.url, scraped.metadata?.sourceURL].filter((u): u is string => Boolean(u)),
  );
  if (!reported.size)
    throw new ServiceError('blocked_url', 'Rendered URL did not report its final address');
  for (const final of reported) await assertPublicUrl(final, 'Rendered URL is not valid');
  const markdown = scraped.markdown ?? '';
  const parsed = await parseDocument(Buffer.from(markdown), 'text/markdown');
  return {
    parsed: {
      ...parsed,
      title: scraped.metadata?.title || undefined,
      parser: 'firecrawl',
      parserVersion: 'v1',
    } satisfies Parsed,
    html: scraped.html ?? '',
    markdown,
  };
}

const pageText = (parsed: Parsed) => parsed.pages.map((p) => p.text).join('\n');
/** Static extraction found next to nothing, and the page loads scripts: a client-rendered shell. */
function isShell(parsed: Parsed, html: string, shellChars: number) {
  const text = pageText(parsed)
    .replace(/^# .*\n/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length < shellChars && /<script\b/i.test(html);
}

export type ConditionalPageResult =
  | { status: 'not_modified'; etag: string | null; lastModified: string | null }
  | { status: 'ok'; parsed: Parsed; etag: string | null; lastModified: string | null };

/**
 * Fetches one URL with optional ETag/If-Modified-Since validators. Returns `not_modified` on
 * HTTP 304 so scheduled refreshes skip Firecrawl, llm-firewall, and re-embedding.
 */
export async function fetchPageConditional(
  url: string,
  validators?: FetchValidators,
  options: Options = {},
): Promise<ConditionalPageResult> {
  assertFirewallConfigured('static');
  const o = { ...PAGE_FETCH, ...options };
  const fetched = await fetchUrl(url, validators);
  const etag = fetched.etag ?? null;
  const lastModified = fetched.lastModified ?? null;
  if (fetched.notModified) return { status: 'not_modified', etag, lastModified };
  const isHtml = HTML_TYPES.includes(fetched.mediaType);
  const firecrawl = config().FIRECRAWL_URL;
  let parsed: Parsed | undefined;
  try {
    parsed = await parseDocument(fetched.bytes, fetched.mediaType);
  } catch (error) {
    const empty = error instanceof ServiceError && NO_TEXT.has(error.message);
    if (!(isHtml && firecrawl && empty)) throw error;
  }
  const raw = fetched.mediaType === 'application/pdf' ? '' : fetched.bytes.toString('utf8');
  if (isHtml && firecrawl && (!parsed || isShell(parsed, raw, o.shellChars))) {
    log.info({ static_chars: parsed ? pageText(parsed).length : 0 }, 'firecrawl_fallback');
    const rendered = await render(fetched.url, firecrawl, o);
    await scanParts(
      [
        { kind: 'html', value: rendered.html },
        { kind: 'text', value: rendered.markdown },
      ],
      'firecrawl',
      o,
    );
    return { status: 'ok', parsed: rendered.parsed, etag, lastModified };
  }
  const text = pageText(parsed!);
  // Raw HTML, so the firewall sees hidden markup; then the extracted text that is indexed. Text and
  // Markdown are their own extracted text, and PDF bytes are not text.
  const parts: Part[] = isHtml
    ? [
        { kind: 'html', value: raw },
        { kind: 'text', value: text },
      ]
    : [{ kind: 'text', value: text }];
  await scanParts(parts, 'static', o);
  return { status: 'ok', parsed: parsed!, etag, lastModified };
}

/**
 * Fetches one URL for `ingest_url` or `refresh_source` and returns the text to index. Throws a
 * ServiceError when the page cannot be fetched or extracted, or when the firewall rejects it or
 * cannot scan it; the caller stores nothing then.
 */
export async function fetchPage(url: string, options: Options = {}): Promise<Parsed> {
  const result = await fetchPageConditional(url, undefined, options);
  if (result.status !== 'ok')
    throw new ServiceError('fetch_failed', 'Unexpected 304 Not Modified without validators', true);
  return result.parsed;
}
