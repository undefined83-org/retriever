import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as urls from '../src/lib/server/url';
import { fetchPage, logUrlScanning, scanPieces, urlScanning } from '../src/lib/server/page-fetch';
import { parseDocument } from '../src/lib/server/parser';
import { captureLog } from './log-capture';

// undefined83-org/retriever#27: URL ingest through llm-firewall (fail-closed) and the Firecrawl fallback,
// against fake firewall and Firecrawl HTTP servers. The contract is infra/llm-firewall src/server.ts.

type Seen = { path: string; auth?: string; body: Record<string, unknown> };
type Reply = (body: Record<string, unknown>) => { status: number; json?: unknown; hang?: boolean };
function fakeServer() {
  const seen: Seen[] = [];
  let reply: Reply = () => ({ status: 200, json: {} });
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push({ path: req.url ?? '', auth: req.headers.authorization, body });
      const r = reply(body);
      if (r.hang) return; // never answers: an attempt timeout must end the call
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.json ?? {}));
    });
  });
  return {
    seen,
    reply: (fn: Reply) => (reply = fn),
    start: () =>
      new Promise<string>((resolve) =>
        server.listen(0, '127.0.0.1', () =>
          resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
        ),
      ),
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
const verdict = (v: string, reasons: string[] = []) => ({
  status: 200,
  json: {
    verdict: v,
    reasons,
    findings: [],
    patterns: [],
    horizon: null,
    htmlTricks: [],
    chars: 1,
  },
});
// Short deadlines and retry pauses so failure paths finish quickly.
const fast = {
  scanAttemptMs: 500,
  scanDeadlineMs: 5_000,
  renderAttemptMs: 500,
  renderDeadlineMs: 5_000,
  minRetryMs: 10,
};

const ARTICLE = `<!doctype html><html><head><title>Ivory relay manual</title></head><body><article>
<h1>Ivory relay manual</h1>
${'<p>The fictional ivory relay restarts after a cobalt fault once its latch cools for nine seconds. Operators log each restart in the relay journal before reopening the queue.</p>\n'.repeat(4)}
</article></body></html>`;
const SHELL = `<!doctype html><html><head><title>App</title></head><body><div id="root"></div>
<noscript>You need to enable JavaScript to run this app.</noscript><script src="/static/app.js"></script></body></html>`;
const RENDERED =
  '# Saffron console\n\nThe fictional saffron console shows queue depth after its client renders.';

const firewall = fakeServer();
const firecrawl = fakeServer();
let firewallUrl = '',
  firecrawlUrl = '';
let page: { body: string; type: string } = { body: ARTICLE, type: 'text/html' };
beforeAll(async () => {
  firewallUrl = await firewall.start();
  firecrawlUrl = await firecrawl.start();
});
afterAll(async () => {
  await firewall.stop();
  await firecrawl.stop();
});
beforeEach(() => {
  firewall.seen.length = 0;
  firecrawl.seen.length = 0;
  firewall.reply(() => verdict('pass'));
  firecrawl.reply((body) => ({
    status: 200,
    json: {
      success: true,
      data: {
        markdown: RENDERED,
        html: '<h1>Saffron console</h1><p>The fictional saffron console shows queue depth.</p>',
        metadata: { title: 'Saffron console', statusCode: 200, sourceURL: body.url },
      },
    },
  }));
  page = { body: ARTICLE, type: 'text/html' };
  // Static fetches go through the SSRF-guarded client, which refuses loopback; it is stubbed here.
  vi.spyOn(urls, 'fetchUrl').mockImplementation(async (url) => ({
    bytes: Buffer.from(page.body),
    mediaType: page.type,
    url,
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const enableFirewall = () => {
  vi.stubEnv('LLM_FIREWALL_URL', firewallUrl);
  vi.stubEnv('LLM_FIREWALL_RETRIEVER_TOKEN', 'synthetic-caller-token');
};

describe('llm-firewall scanning of ingest_url (retriever#27)', () => {
  it('not configured outside production: nothing is scanned and the result equals plain extraction', async () => {
    expect(urlScanning()).toEqual({ llm_firewall: 'off', reject_warn: 'off', firecrawl: 'off' });
    const parsed = await fetchPage('https://8.8.8.8/manual');
    expect(parsed).toEqual(await parseDocument(Buffer.from(ARTICLE), 'text/html'));
    expect(firewall.seen).toHaveLength(0);
  });

  it('fails closed when LLM_FIREWALL_URL is configured without LLM_FIREWALL_RETRIEVER_TOKEN', async () => {
    vi.stubEnv('LLM_FIREWALL_URL', firewallUrl);
    const log = captureLog();
    try {
      logUrlScanning();
      expect(log.lines().find((l) => l.msg === 'url_scanning')).toMatchObject({
        level: 'error',
        llm_firewall: 'off',
      });
      await expect(fetchPage('https://8.8.8.8/manual')).rejects.toMatchObject({
        code: 'scan_unavailable',
        retryable: false,
      });
      expect(log.lines().find((l) => l.msg === 'llm_firewall_unconfigured')).toMatchObject({
        level: 'error',
        via: 'static',
      });
    } finally {
      log.restore();
    }
    expect(urls.fetchUrl).not.toHaveBeenCalled();
    expect(firewall.seen).toHaveLength(0);
  });

  it('fails closed in production when LLM_FIREWALL_RETRIEVER_TOKEN is missing', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('FIRECRAWL_URL', firecrawlUrl);
    page = { body: SHELL, type: 'text/html' };
    const log = captureLog();
    try {
      logUrlScanning();
      expect(log.lines().find((l) => l.msg === 'url_scanning')).toMatchObject({
        level: 'error',
        llm_firewall: 'off',
      });
      await expect(fetchPage('https://8.8.8.8/app')).rejects.toMatchObject({
        code: 'scan_unavailable',
        retryable: false,
      });
      expect(log.lines().find((l) => l.msg === 'llm_firewall_unconfigured')).toMatchObject({
        level: 'error',
        node_env: 'production',
      });
    } finally {
      log.restore();
    }
    expect(urls.fetchUrl).not.toHaveBeenCalled();
    expect(firecrawl.seen).toHaveLength(0);
    expect(firewall.seen).toHaveLength(0);
  });

  it('scans the raw HTML and the extracted text with the caller token, and passes clean pages', async () => {
    enableFirewall();
    const parsed = await fetchPage('https://8.8.8.8/manual');
    expect(parsed.parser).toBe('readability');
    expect(firewall.seen.map((s) => [s.path, s.auth, Object.keys(s.body)])).toEqual([
      ['/v1/scan', 'Bearer synthetic-caller-token', ['html']],
      ['/v1/scan', 'Bearer synthetic-caller-token', ['text']],
    ]);
    expect(firewall.seen[0].body.html).toBe(ARTICLE);
    expect(firewall.seen[1].body.text).toBe(parsed.pages[0].text);
  });

  it('plain text and Markdown are scanned once, as text', async () => {
    enableFirewall();
    page = { body: 'The fictional teal pump primes for four seconds.', type: 'text/plain' };
    await fetchPage('https://8.8.8.8/pump.txt');
    expect(firewall.seen.map((s) => s.body)).toEqual([{ text: page.body }]);
  });

  it.each(['block', 'hold'])('rejects a %s verdict with content_blocked', async (v) => {
    enableFirewall();
    firewall.reply((body) =>
      body.html ? verdict(v, ['hidden_html', 'pattern:ignore_previous']) : verdict('pass'),
    );
    const log = captureLog();
    try {
      await expect(fetchPage('https://8.8.8.8/manual')).rejects.toMatchObject({
        code: 'content_blocked',
        retryable: false,
        message: expect.stringContaining(`verdict ${v}`),
      });
      expect(log.lines().find((l) => l.msg === 'llm_firewall_rejected')).toMatchObject({
        verdict: v,
        reasons: ['hidden_html', 'pattern:ignore_previous'],
        part: 'html',
        via: 'static',
      });
    } finally {
      log.restore();
    }
    expect(firewall.seen).toHaveLength(1); // stops at the first rejection
  });

  it('a warn verdict is logged and allowed, unless LLM_FIREWALL_REJECT_WARN=on', async () => {
    enableFirewall();
    firewall.reply(() => verdict('warn', ['horizon']));
    const log = captureLog();
    try {
      await expect(fetchPage('https://8.8.8.8/manual')).resolves.toBeTruthy();
      expect(log.lines().filter((l) => l.msg === 'llm_firewall_warn')).toHaveLength(2);
    } finally {
      log.restore();
    }
    vi.stubEnv('LLM_FIREWALL_REJECT_WARN', 'on');
    await expect(fetchPage('https://8.8.8.8/manual')).rejects.toMatchObject({
      code: 'content_blocked',
      message: expect.stringContaining('verdict warn'),
    });
  });

  it('fails closed when the firewall is down, errors, times out or answers nonsense', async () => {
    // Down: a port nothing listens on.
    const closed = fakeServer();
    const closedUrl = await closed.start();
    await closed.stop();
    vi.stubEnv('LLM_FIREWALL_URL', closedUrl);
    vi.stubEnv('LLM_FIREWALL_RETRIEVER_TOKEN', 'synthetic-caller-token');
    const log = captureLog();
    try {
      await expect(fetchPage('https://8.8.8.8/manual', fast)).rejects.toMatchObject({
        code: 'scan_unavailable',
        retryable: true,
      });
      const failed = log.lines().find((l) => l.msg === 'llm_firewall_failed');
      expect(failed).toMatchObject({ level: 'error', part: 'html', via: 'static' });
      expect(JSON.stringify(failed)).not.toContain('synthetic-caller-token');
      enableFirewall();
      // 503 is retried (model loading), then still fails closed.
      firewall.reply(() => ({ status: 503, json: { error: 'model_loading' } }));
      await expect(fetchPage('https://8.8.8.8/manual', fast)).rejects.toMatchObject({
        code: 'scan_unavailable',
        retryable: true,
      });
      expect(firewall.seen).toHaveLength(3); // first try and two retries
      // 401 (wrong token) is permanent: no retry.
      firewall.seen.length = 0;
      firewall.reply(() => ({ status: 401, json: { error: 'unauthorized' } }));
      await expect(fetchPage('https://8.8.8.8/manual', fast)).rejects.toMatchObject({
        code: 'scan_unavailable',
        retryable: false,
      });
      expect(firewall.seen).toHaveLength(1);
      // An unknown verdict is not a pass.
      firewall.reply(() => verdict('maybe'));
      await expect(fetchPage('https://8.8.8.8/manual', fast)).rejects.toMatchObject({
        code: 'scan_unavailable',
      });
      // No answer within the attempt timeout.
      firewall.reply(() => ({ status: 200, hang: true }));
      await expect(
        fetchPage('https://8.8.8.8/manual', { ...fast, retries: 0, scanAttemptMs: 200 }),
      ).rejects.toMatchObject({ code: 'scan_unavailable', retryable: true });
    } finally {
      log.restore();
    }
  });

  it('splits long content into pieces within LLM_FIREWALL_MAX_CHARS', async () => {
    enableFirewall();
    vi.stubEnv('LLM_FIREWALL_MAX_CHARS', '1000');
    const words = Array.from({ length: 900 }, (_, i) => `word${i}`).join(' ');
    page = { body: words, type: 'text/plain' };
    await fetchPage('https://8.8.8.8/long.txt');
    const pieces = firewall.seen.map((s) => s.body.text as string);
    expect(pieces.length).toBeGreaterThan(5);
    expect(pieces.every((p) => p.length <= 1000)).toBe(true);
    expect(pieces.join('')).toBe(words);
  });

  it('scanPieces cuts HTML before a tag, text after a space, and never inside a surrogate pair', () => {
    const html = '<p>' + 'a'.repeat(40) + '</p>' + '<p>' + 'b'.repeat(40) + '</p>';
    const pieces = scanPieces(html, 60, true);
    expect(pieces.join('')).toBe(html);
    expect(pieces.slice(1).every((p) => p.startsWith('<'))).toBe(true);
    const emoji = '😀'.repeat(50);
    const parts = scanPieces(emoji, 11, false);
    expect(parts.join('')).toBe(emoji);
    expect(parts.every((p) => !/[\ud800-\udbff]$/.test(p))).toBe(true);
    expect(scanPieces('   ', 10, false)).toEqual([]);
  });

  it('LLM_FIREWALL_MAX_CHARS and the URLs are checked settings', async () => {
    const { config } = await import('../src/lib/server/config');
    vi.stubEnv('LLM_FIREWALL_MAX_CHARS', '400000');
    expect(() => config()).toThrow('LLM_FIREWALL_MAX_CHARS must be from 1000 to 300000');
    vi.stubEnv('LLM_FIREWALL_MAX_CHARS', '');
    vi.stubEnv('FIRECRAWL_URL', 'ftp://firecrawl');
    expect(() => config()).toThrow('FIRECRAWL_URL must be an http(s) URL');
    vi.stubEnv('FIRECRAWL_URL', '');
    expect(config().LLM_FIREWALL_URL).toBe(
      'http://llm-firewall.llm-firewall.internal.example:8080',
    );
  });
});

describe('Firecrawl fallback for script shells (retriever#27)', () => {
  it('is not used for a page with static text', async () => {
    vi.stubEnv('FIRECRAWL_URL', firecrawlUrl);
    const parsed = await fetchPage('https://8.8.8.8/manual');
    expect(parsed.parser).toBe('readability');
    expect(firecrawl.seen).toHaveLength(0);
  });

  it('renders an empty script shell and indexes the rendered Markdown', async () => {
    vi.stubEnv('FIRECRAWL_URL', firecrawlUrl + '/');
    page = { body: SHELL, type: 'text/html' };
    const parsed = await fetchPage('https://8.8.8.8/app');
    expect(firecrawl.seen).toEqual([
      {
        path: '/v1/scrape',
        auth: undefined,
        body: {
          url: 'https://8.8.8.8/app',
          formats: ['markdown', 'html'],
          onlyMainContent: true,
          timeout: 30_000,
        },
      },
    ]);
    expect(parsed).toMatchObject({
      pages: [{ text: RENDERED, page: null }],
      format: 'markdown',
      title: 'Saffron console',
      parser: 'firecrawl',
    });
  });

  it('also renders HTML without any readable text', async () => {
    vi.stubEnv('FIRECRAWL_URL', firecrawlUrl);
    vi.stubEnv('FIRECRAWL_API_KEY', 'synthetic-firecrawl-key');
    page = { body: '<html><body></body></html>', type: 'text/html' };
    expect((await fetchPage('https://8.8.8.8/empty')).parser).toBe('firecrawl');
    expect(firecrawl.seen[0].auth).toBe('Bearer synthetic-firecrawl-key');
  });

  it('treats a short placeholder as a shell only when the page loads scripts', async () => {
    vi.stubEnv('FIRECRAWL_URL', firecrawlUrl);
    const placeholder =
      '<html><head><title>Console</title></head><body><div id="root"><p>Loading the console, please wait.</p></div>';
    page = { body: `${placeholder}</body></html>`, type: 'text/html' };
    expect((await fetchPage('https://8.8.8.8/short')).parser).toBe('readability');
    expect(firecrawl.seen).toHaveLength(0);
    page = {
      body: `${placeholder}<script src="/app.js"></script></body></html>`,
      type: 'text/html',
    };
    expect((await fetchPage('https://8.8.8.8/short')).parser).toBe('firecrawl');
    expect(firecrawl.seen).toHaveLength(1);
  });

  it('without FIRECRAWL_URL a shell behaves as before', async () => {
    page = { body: '<html><body></body></html>', type: 'text/html' };
    await expect(fetchPage('https://8.8.8.8/empty')).rejects.toMatchObject({
      code: 'parse_failed',
    });
    expect(firecrawl.seen).toHaveLength(0);
  });

  it('scans the rendered HTML and Markdown, not the shell, and rejects what the firewall blocks', async () => {
    vi.stubEnv('FIRECRAWL_URL', firecrawlUrl);
    enableFirewall();
    page = { body: SHELL, type: 'text/html' };
    await fetchPage('https://8.8.8.8/app');
    expect(firewall.seen.map((s) => s.body)).toEqual([
      { html: '<h1>Saffron console</h1><p>The fictional saffron console shows queue depth.</p>' },
      { text: RENDERED },
    ]);
    firewall.reply((body) =>
      body.text ? verdict('block', ['pattern:ignore_previous']) : verdict('pass'),
    );
    const log = captureLog();
    try {
      await expect(fetchPage('https://8.8.8.8/app')).rejects.toMatchObject({
        code: 'content_blocked',
      });
      expect(log.lines().find((l) => l.msg === 'llm_firewall_rejected')).toMatchObject({
        part: 'text',
        via: 'firecrawl',
      });
    } finally {
      log.restore();
    }
  });

  it('fails the fetch when Firecrawl fails or rendered a private address', async () => {
    vi.stubEnv('FIRECRAWL_URL', firecrawlUrl);
    page = { body: SHELL, type: 'text/html' };
    firecrawl.reply(() => ({ status: 500, json: { success: false } }));
    const log = captureLog();
    try {
      await expect(fetchPage('https://8.8.8.8/app', fast)).rejects.toMatchObject({
        code: 'fetch_failed',
        retryable: true,
      });
    } finally {
      log.restore();
    }
    firecrawl.reply(() => ({
      status: 200,
      json: {
        success: true,
        data: { markdown: RENDERED, metadata: { statusCode: 200, url: 'http://10.0.0.7/admin' } },
      },
    }));
    await expect(fetchPage('https://8.8.8.8/app', fast)).rejects.toMatchObject({
      code: 'blocked_url',
    });
    firecrawl.reply(() => ({
      status: 200,
      json: { success: true, data: { markdown: '', metadata: { statusCode: 404 } } },
    }));
    await expect(fetchPage('https://8.8.8.8/app', fast)).rejects.toMatchObject({
      code: 'fetch_failed',
      message: 'URL returned HTTP 404',
      retryable: false,
    });
  });

  it.each([
    'http://127.0.0.1/admin',
    'http://10.0.0.7/internal',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/secret',
    'http://[::ffff:127.0.0.1]/metrics',
    'http://user:pass@8.8.8.8/app',
    'file:///etc/passwd',
  ])('validates target URL before calling Firecrawl and rejects %s', async (target) => {
    vi.stubEnv('FIRECRAWL_URL', firecrawlUrl);
    page = { body: SHELL, type: 'text/html' };
    await expect(fetchPage(target, fast)).rejects.toMatchObject({
      code: 'blocked_url',
      retryable: false,
    });
    expect(firecrawl.seen).toHaveLength(0);
  });

  it.each([
    { url: 'http://169.254.169.254/latest/meta-data/' },
    { sourceURL: 'http://127.0.0.1:8080/internal' },
    { url: 'http://[::ffff:10.0.0.1]/admin' },
    { url: 'not-a-valid-url' },
  ])('rejects private or invalid post-fetch Firecrawl metadata %o before scanning', async (meta) => {
    vi.stubEnv('FIRECRAWL_URL', firecrawlUrl);
    enableFirewall();
    page = { body: SHELL, type: 'text/html' };
    firecrawl.reply(() => ({
      status: 200,
      json: {
        success: true,
        data: { markdown: RENDERED, html: '<p>ok</p>', metadata: { statusCode: 200, ...meta } },
      },
    }));
    await expect(fetchPage('https://8.8.8.8/app', fast)).rejects.toMatchObject({
      code: 'blocked_url',
      retryable: false,
    });
    expect(firewall.seen).toHaveLength(0);
  });
});
