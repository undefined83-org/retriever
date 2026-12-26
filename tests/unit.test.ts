import { describe, it, expect, vi, afterEach } from 'vitest';
import fc from 'fast-check';
import { LIMITS } from '../src/lib/server/config';
import { captureLog } from './log-capture';
import {
  chunkPages,
  headingLines,
  parseCitation,
  citation,
  contextPrefix,
  embeddingText,
  CONTEXT_PREFIX_TOKENS,
  snapEnd,
} from '../src/lib/server/chunker';
import { publicAddress, resolvePublic, fetchUrl } from '../src/lib/server/url';
import { contentHash } from '../src/lib/server/lifecycle';
import { rrf } from '../src/lib/server/search';
import { adaptiveCut } from '../src/lib/server/adaptive';
import {
  RERANK,
  encodeDocuments,
  lateScore,
  queryEncodings,
  queryVectors,
} from '../src/lib/server/reranker';
import { hashToken, newToken } from '../src/lib/server/auth';
import { errorBody, notFound, ServiceError } from '../src/lib/server/errors';
import { parseDocument } from '../src/lib/server/parser';
import { requireTestDatabase } from './database';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import * as dns from 'node:dns/promises';
vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));
afterEach(() => vi.restoreAllMocks());
describe('chunking and citation locators', () => {
  it('does not treat a heading alone as evidence and preserves UTF-16 offsets', () => {
    const text = '# Manual\n\n## Reset\nA violet 🌸 latch.';
    const chunks = chunkPages([{ text, page: null }], 'markdown');
    expect(chunks).toHaveLength(1);
    expect(chunks[0].heading_path).toEqual(['Manual', 'Reset']);
    expect(chunks[0].text).toBe(text.slice(chunks[0].char_start, chunks[0].char_end));
  });
  it('ends a window at the strongest break in its last 30% (#32)', () => {
    const para = 'a'.repeat(80) + '. ' + 'b'.repeat(5) + '\n\n' + 'c'.repeat(12);
    expect(snapEnd(para, 0, 100)).toBe(para.indexOf('\n\n') + 2);
    const sentence = 'x'.repeat(75) + '. ' + 'y y y y y y y y y y';
    expect(snapEnd(sentence, 0, 90)).toBe(77);
    expect(snapEnd('z'.repeat(100), 0, 90)).toBe(90);
    expect(snapEnd('w'.repeat(20) + '\n' + 'v'.repeat(79), 0, 100)).toBe(100);
    expect(snapEnd('h'.repeat(80) + '\n\n' + 'body text here', 0, 95, 82)).toBe(92); // the blank line at 80 is before the body
  });
  it('preserves heading paths and exact character slices', () => {
    const text =
      '# Manual\nintro\n## Reset\n' + 'quartz pulse '.repeat(700) + '\n## Health\nGreen lamp.';
    const chunks = chunkPages([{ text, page: null }], 'markdown');
    expect(chunks.length).toBeGreaterThan(4);
    for (const c of chunks) {
      expect(c.text).toBe(text.slice(c.char_start, c.char_end));
      expect(c.text.length).toBeLessThanOrEqual(LIMITS.chunkChars);
    }
    expect(chunks.find((c) => c.text.includes('quartz'))?.heading_path).toEqual([
      'Manual',
      'Reset',
    ]);
    const same = chunks.filter((c) => c.heading_path[1] === 'Reset');
    expect(same[1].char_start).toBe(same[0].char_end - LIMITS.overlap);
  });
  it('does not split at # lines inside fenced code', () => {
    const paths = (text: string) =>
      chunkPages([{ text, page: null }], 'markdown').map((c) => c.heading_path);
    const md = (code: string) =>
      `# Lumen\n\n## Restart\n\nRestart the Lumen queue:\n\n${code}\nDone.\n`;
    for (const code of [
      '```sh\n# stop first\nlumenctl stop\n# then start\nlumenctl start\n```',
      '~~~bash\n## not a heading\n#\n~~~',
      '- ```sh\n  # list item fence\n  ```',
      '10. ```sh\n    # ordered list fence\n    ```',
      '````md\n```\n# nested\n```\n````',
    ])
      expect(paths(md(code))).toEqual([['Lumen', 'Restart']]);
    // An unclosed fence runs to the end of the text.
    expect(paths('# Lumen\n\nIntro.\n\n```sh\n# comment\n\n## Later\nlumenctl\n')).toEqual([
      ['Lumen'],
    ]);
    // A backtick info string with a backtick is inline code, not a fence.
    expect(headingLines('``` a`b\n# Real\n').map((h) => h.title)).toEqual(['Real']);
  });
  it('follows CommonMark for indented closers, list items and bare CR line endings', () => {
    const titles = (text: string) => headingLines(text).map((h) => [h.index, h.title]);
    // A closer indented four spaces is code; the real closer follows the comment.
    expect(titles('~~~sh\n    ~~~\n# comment\n~~~\n# Real\nbody')).toEqual([[28, 'Real']]);
    // A fence in a list item ends with the item.
    expect(titles('- ~~~sh\n  # comment\n\n# Real\nbody')).toEqual([[21, 'Real']]);
    // A fence three spaces into the item content opens; one five spaces after the marker is code.
    expect(titles('- item\n\n     ~~~sh\n  # comment\n  ~~~\n\n# Real\nbody')).toEqual([
      [38, 'Real'],
    ]);
    expect(titles('-     ~~~sh\n\n# Real\nbody')).toEqual([[13, 'Real']]);
    // Bare CR and CRLF line endings, offsets in the text as given.
    expect(titles('# Title\r\r~~~sh\r# comment\r~~~\r\r## Recovery\rbody')).toEqual([
      [0, 'Title'],
      [30, 'Recovery'],
    ]);
    expect(titles('# A\r\n\r\n```\r\n# c\r\n```\r\n## B\r\nx')).toEqual([
      [0, 'A'],
      [22, 'B'],
    ]);
  });
  it('keeps code as code past a repeated link definition, and skips empty headings', () => {
    const titles = (text: string) => headingLines(text).map((h) => h.title);
    expect(titles('# Title\n\n[id]: /a\n[id]: /b\n\n~~~\n# fake\n~~~\n\n# Real\nbody')).toEqual([
      'Title',
      'Real',
    ]);
    expect(
      chunkPages([{ text: '# Title\n\n## Keep\n\n# ###\nbody', page: null }], 'markdown').map(
        (c) => c.heading_path,
      ),
    ).toEqual([['Title', 'Keep']]);
  });
  it('drops a window that holds only the tail of a long heading line', () => {
    const chunks = chunkPages([{ text: '# ' + 'x'.repeat(3200) + '\n', page: null }], 'markdown');
    expect(chunks).toEqual([]);
  });
  it('keeps exact offsets and section boundaries on arbitrary Markdown', () => {
    const piece = fc.constantFrom(
      '# H\n',
      '## Sub\n',
      'text\n',
      '\n',
      '```\n',
      '~~~\n',
      '- item\n',
      '  # x\n',
      '> # q\n',
      '\r\n',
      '\r',
      '    ```\n',
      '#\n',
      'Set\n===\n',
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 40 }), (parts) => {
        const text = parts.join('');
        const found = headingLines(text);
        for (const h of found) {
          expect(text.slice(h.index, h.index + h.length)).toMatch(/^ {0,3}#{1,6}\s/);
          expect(h.index === 0 || /[\r\n]/.test(text[h.index - 1])).toBe(true);
        }
        for (const c of chunkPages([{ text, page: null }], 'markdown'))
          expect(c.text).toBe(text.slice(c.char_start, c.char_end));
      }),
      { numRuns: 500 },
    );
  });
  it('keeps a chunk whose only text after its heading is code with # comments', () => {
    const text = '# Lumen\n\n## Restart\n\n```sh\n# restart the queue\n```\n';
    const chunks = chunkPages([{ text, page: null }], 'markdown');
    expect(chunks.map((c) => c.heading_path)).toEqual([['Lumen', 'Restart']]);
    expect(chunks[0].text).toContain('# restart the queue');
  });
  it('never crosses PDF pages, and offsets restart per page', () => {
    const chunks = chunkPages(
      [
        { text: 'First page.', page: 1 },
        { text: 'Second page.', page: 2 },
      ],
      'pdf',
    );
    expect(chunks.map((c) => [c.page, c.char_start, c.char_end])).toEqual([
      [1, 0, 11],
      [2, 0, 12],
    ]);
  });
  it('roundtrips stable citations and refuses malformed locators', () => {
    expect(parseCitation(citation('src_abc', 2, 0))).toEqual({
      sourceId: 'src_abc',
      version: 2,
      ordinal: 0,
    });
    for (const value of ['src_a@v0#c0', 'src_a@v1#c-1', 'other@v1#c0', 'src_a@v1#c01'])
      expect(() => parseCitation(value)).toThrow();
  });
});
describe('embedded title and heading prefix', () => {
  // Deterministic stand-ins for the pinned tokenizer (the integration test uses the real one).
  const words = (text: string) => text.match(/\w+|[^\w\s]/gu)?.length ?? 0;
  const chars = (text: string) => [...text].length;
  it('embeds the bare text when there is no title or heading, and the title alone otherwise', () => {
    expect(contextPrefix(null, [], words)).toBe('');
    expect(embeddingText(undefined, { text: 'Plain body.', heading_path: [] }, words)).toBe(
      'Plain body.',
    );
    expect(
      embeddingText('  Lumen   manual ', { text: 'Plain body.', heading_path: [] }, words),
    ).toBe('Lumen manual\n\nPlain body.');
  });
  it('joins the title and nested headings in document order', () => {
    const [chunk] = chunkPages(
      [{ text: '# Setup\n## Install\n### Linux\nRun the copper script.', page: null }],
      'markdown',
    );
    expect(embeddingText('Operator guide', chunk, words)).toBe(
      'Operator guide › Setup › Install › Linux\n\n' + chunk.text,
    );
    // The stored chunk, and so every returned passage, keeps the original text.
    expect(chunk.text).toBe('### Linux\nRun the copper script.');
  });
  it('does not repeat a title that the H1 restates', () => {
    expect(contextPrefix('Lumen Manual', ['lumen  manual', 'Recovery'], words)).toBe(
      'Lumen Manual › Recovery',
    );
    expect(contextPrefix(null, ['Lumen manual', 'Recovery'], words)).toBe(
      'Lumen manual › Recovery',
    );
  });
  it('caps a long path by tokens, keeping the title and the nearest headings', () => {
    const headings = Array.from({ length: 12 }, (_, i) => `Section ${i} about the copper relay`);
    const prefix = contextPrefix('Fleet handbook', headings, words);
    expect(words(prefix)).toBeLessThanOrEqual(CONTEXT_PREFIX_TOKENS);
    expect(prefix.startsWith('Fleet handbook › … › ')).toBe(true);
    expect(prefix.endsWith(headings[11])).toBe(true);
    // The budget is in tokens, separators included: 3 short parts fit, 4 elide the middle.
    expect(contextPrefix('A', ['B', 'C'], (t) => words(t) * 9)).toBe('A › B › C');
    expect(contextPrefix('A', ['B', 'C', 'D'], (t) => words(t) * 9)).toBe('A › … › D');
  });
  it('then drops whole trailing parts, and only then cuts characters', () => {
    const title = 'T'.repeat(30),
      big = 'H'.repeat(30);
    // [title, …, leaf] exceeds 48 characters, [title, short H1] fits: trailing parts go first.
    expect(contextPrefix(title, ['Short', big, big + 'x'], chars)).toBe(`${title} › Short`);
    expect(contextPrefix(title, [big, big + 'x'], chars)).toBe(title);
    // A title over budget on its own is cut by characters, ending in an ellipsis.
    const huge = contextPrefix('T'.repeat(5000), ['H'.repeat(5000), 'Leaf'], chars);
    expect(huge).toBe('T'.repeat(CONTEXT_PREFIX_TOKENS - 1) + '…');
  });
});
describe('re-embedding rollout documentation', () => {
  it('documents bulk citation invalidation, the search-again recovery and the token budget', async () => {
    const { readFile } = await import('node:fs/promises');
    const agent = (await readFile('src/lib/docs/agent-docs.md', 'utf8')).replace(/\s+/g, ' ');
    const guide = (await readFile('CLAUDE.md', 'utf8')).replace(/\s+/g, ' ');
    expect(agent).toMatch(
      /`fetch` returns `stale_citation` for any citation id obtained before its source swapped/,
    );
    expect(agent).toMatch(/run the search again and cite the new ids/);
    expect(agent).toMatch(/`search\.index\.chunker_version` is the deployment's default/);
    expect(agent).toMatch(/`versions\[\]` entry whose `version` equals `current_version`/);
    expect(agent).toContain(`capped at ${CONTEXT_PREFIX_TOKENS} tokens`);
    expect(guide).toMatch(
      /The backfill invalidates citations in bulk.*returns `stale_citation`.*search again and cite the new ids/,
    );
    expect(guide).toMatch(/`--batch N`, default 100/);
    expect(guide).toContain(`\`CONTEXT_PREFIX_TOKENS\` (${CONTEXT_PREFIX_TOKENS})`);
    expect(guide).not.toMatch(/a path over 200 characters/);
  });
});
describe('URL guard', () => {
  it('does not distinguish unresolved hosts from blocked network destinations', async () => {
    vi.mocked(dns.lookup).mockRejectedValueOnce(new Error('NXDOMAIN'));
    const unknown = await resolvePublic(new URL('https://unresolved.example')).catch((error) =>
      errorBody(error),
    );
    const blocked = await resolvePublic(new URL('http://127.0.0.1')).catch((error) =>
      errorBody(error),
    );
    expect(unknown).toEqual(blocked);
  });
  it('rejects a hostname with mixed public and private DNS answers', async () => {
    vi.mocked(dns.lookup).mockResolvedValue([
      { address: '8.8.8.8', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ] as never);
    await expect(resolvePublic(new URL('https://mixed.example'))).rejects.toMatchObject({
      code: 'blocked_url',
      retryable: false,
    });
  });
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.1.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
    '2002:7f00:1::',
    '2001::1',
    '64:ff9b::a00:1',
    // IPv4-compatible ::/96 and space outside 2000::/3 (CVE-2026-133706)
    '::7f00:1',
    '::127.0.0.1',
    '::a9fe:a9fe',
    '4000::1',
    'fec0::1',
    '[::7f00:1]',
  ])('blocks %s', (ip) => expect(publicAddress(ip)).toBe(false));
  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('accepts global %s', (ip) =>
    expect(publicAddress(ip)).toBe(true),
  );
  it('blocks unsupported schemes, credentials, and private literal URLs', async () => {
    for (const url of [
      'file:///etc/passwd',
      'https://u:p@example.org',
      'http://127.0.0.1',
      'http://[::ffff:127.0.0.1]',
      'http://[::127.0.0.1]/',
      'http://[::169.254.169.254]/latest/meta-data/',
      'http://[4000::1]/',
    ])
      await expect(resolvePublic(new URL(url))).rejects.toBeInstanceOf(ServiceError);
  });
  it('answers a pinned lookup in the shape Node asks for, single or all', async () => {
    let lookup: ((h: string, o: unknown, cb: (...a: unknown[]) => void) => void) | undefined;
    const request = vi.spyOn(https, 'request').mockImplementation(((
      _url: URL,
      options: Record<string, unknown>,
    ) => {
      lookup = options.lookup as typeof lookup;
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => {};
      req.end = () => req.emit('error', new Error('stop'));
      return req;
    }) as never);
    await expect(fetchUrl('https://[2606:4700:4700::1111]/')).rejects.toMatchObject({
      code: 'fetch_failed',
    });
    const single = vi.fn(), all = vi.fn();
    lookup!('x', {}, single);
    lookup!('x', { all: true }, all);
    expect(single).toHaveBeenCalledWith(null, '2606:4700:4700::1111', 6);
    expect(all).toHaveBeenCalledWith(null, [{ address: '2606:4700:4700::1111', family: 6 }]);
    request.mockRestore();
  });
  it('revalidates redirects and pins the approved IP', async () => {
    vi.mocked(dns.lookup).mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as never);
    const request = vi.spyOn(https, 'request').mockImplementation(((
      url: URL,
      options: Record<string, unknown>,
      cb: (r: unknown) => void,
    ) => {
      const lookup = options.lookup as (
        _h: string,
        _o: unknown,
        cb: (e: null, ip: string, family: number) => void,
      ) => void;
      lookup(url.hostname, {}, (_e, ip, family) => {
        expect(ip).toBe('8.8.8.8');
        expect(family).toBe(4);
      });
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter() as EventEmitter & {
          statusCode: number;
          headers: object;
          destroy: () => void;
        };
        res.statusCode = 302;
        res.headers = { location: 'http://169.254.169.254/latest/meta-data/' };
        res.destroy = () => {
          req.emit('close');
        };
        cb(res);
      };
      return req;
    }) as never);
    await expect(fetchUrl('https://public.example/original')).rejects.toMatchObject({
      code: 'blocked_url',
    });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('disables connection pooling and rejects unsupported media types before reading chunks', async () => {
    vi.mocked(dns.lookup).mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as never);
    let destroyed = false;
    let seenAgent: unknown;
    const request = vi.spyOn(https, 'request').mockImplementation(((
      _url: URL,
      options: Record<string, unknown>,
      cb: (r: unknown) => void,
    ) => {
      seenAgent = options.agent;
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter() as EventEmitter & {
          statusCode: number;
          headers: Record<string, string>;
          destroy: () => void;
        };
        res.statusCode = 200;
        res.headers = { 'content-type': 'application/octet-stream' };
        res.destroy = () => {
          destroyed = true;
          req.emit('close');
        };
        cb(res);
      };
      return req;
    }) as never);
    await expect(fetchUrl('https://public.example/binary.bin')).rejects.toMatchObject({
      code: 'unsupported_type',
    });
    expect(seenAgent).toBe(false);
    expect(destroyed).toBe(true);
    request.mockRestore();
  });
});
describe('adaptive result count', () => {
  const rows = (scores: number[], keys?: string[]) =>
    scores.map((score, i) => ({ key: keys?.[i] ?? `p${i}`, score, item: i }));
  it('keeps at least 3, stops at the margin and caps at 12', () => {
    expect(adaptiveCut(rows([0.9, 0.5, 0.4, 0.3])).kept.map((x) => x.item)).toEqual([0, 1, 2]);
    expect(adaptiveCut(rows([0.9, 0.88, 0.86, 0.85, 0.8, 0.84])).kept).toHaveLength(4);
    expect(adaptiveCut(rows(Array(30).fill(0.9))).kept).toHaveLength(12);
  });
  it('keeps at most 2 chunks of one page and looks at 20 candidates', () => {
    const r = adaptiveCut(rows(Array(25).fill(0.9), Array(25).fill('same')));
    expect(r.kept.map((x) => x.item)).toEqual([0, 1]);
    expect(r.omitted).toBe(18);
  });
});
describe('ranking, tokens and errors', () => {
  it('logs internal errors by category and code without tokens or passage/message text', () => {
    const output = captureLog();
    try {
      errorBody(
        Object.assign(
          new Error(
            'rtv_sensitive_token passage from a private document\n    at forged passage from a private document:1:2',
          ),
          { code: 'ECONNRESET' },
        ),
      );
      expect(output.lines()).toMatchObject([
        {
          level: 'error',
          msg: 'internal_error',
          service: 'retriever',
          context: 'service',
          err: { category: 'system', code: 'ECONNRESET', type: 'Error' },
        },
      ]);
      expect(output.raw().join('')).not.toContain('rtv_sensitive_token');
      expect(output.raw().join('')).not.toContain('passage from');
    } finally {
      output.restore();
    }
  });
  it('hashes extracted pages canonically after a JSONB roundtrip', () => {
    expect(contentHash([{ text: 'quartz', page: null }], 'text')).toBe(
      contentHash([{ page: null, text: 'quartz' }], 'text'),
    );
    expect(contentHash([{ text: 'quartz', page: null }], 'text')).not.toBe(
      contentHash([{ text: 'quartz', page: null }], 'markdown'),
    );
  });
  it('allows the deterministic hash only in tests and forbids it in production', async () => {
    const { embed } = await import('../src/lib/server/embedder');
    const prior = process.env.EMBEDDER,
      mode = process.env.NODE_ENV;
    try {
      process.env.EMBEDDER = 'hash';
      process.env.NODE_ENV = 'test';
      const first = await embed('quartz violet');
      expect(first).toEqual(await embed('quartz violet'));
      expect(first).toHaveLength(384);
      expect(Math.hypot(...first)).toBeCloseTo(1);
      process.env.NODE_ENV = 'production';
      await expect(embed('quartz')).rejects.toThrow('unit tests');
    } finally {
      if (prior === undefined) delete process.env.EMBEDDER;
      else process.env.EMBEDDER = prior;
      process.env.NODE_ENV = mode;
    }
  });
  it('reports a scanned twelve-page PDF as a permanent failure', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 12; i++) pdf.addPage();
    await expect(
      parseDocument(Buffer.from(await pdf.save()), 'application/pdf'),
    ).rejects.toMatchObject({
      code: 'parse_failed',
      message: 'PDF has no extractable text (scanned image?) on any of 12 pages',
      retryable: false,
    });
  });
  it('extracts HTML title and headings from the readable main content', async () => {
    const text =
      'The fictional reed protocol sends a copper receipt after every accepted frame. '.repeat(20);
    const result = await parseDocument(
      Buffer.from(
        '<html><head><title>Reed protocol</title></head><body><article><h1>Reed protocol</h1><h2>Receipts</h2><p>' +
          text +
          '</p></article></body></html>',
      ),
      'text/html',
    );
    expect(result.title).toBe('Reed protocol');
    expect(result.pages[0].text).toContain('## Receipts');
    expect(result.pages[0].text).toContain('copper receipt');
  });
  it('fuses ranks rather than incomparable raw scores', () => {
    const scores = rrf([
      ['a', 'b'],
      ['b', 'c'],
    ]);
    expect(scores.get('b')).toBeCloseTo(1 / 62 + 1 / 61);
    expect(scores.get('b')!).toBeGreaterThan(scores.get('a')!);
  });
  it('generates a 32-byte opaque token and stores only a stable SHA256', () => {
    const token = newToken();
    expect(token).toMatch(/^rtv_[\w-]{43}$/);
    expect(hashToken(token)).toHaveLength(64);
    expect(hashToken(token)).toBe(hashToken(token));
    expect(hashToken(newToken())).not.toBe(hashToken(token));
  });
  it('maps internal errors without leaking details', () => {
    expect(errorBody(new Error('secret SQL'))).toEqual({
      code: 'internal',
      message: 'Internal service error; retry later',
      retryable: true,
    });
    expect(errorBody(notFound())).toEqual({
      code: 'not_found',
      message: 'Not found',
      retryable: false,
    });
  });
  it('refuses unsafe integration databases even with skip enabled', () => {
    const saved = process.env.TEST_DATABASE_URL;
    process.env.TEST_DATABASE_URL = 'postgres://localhost/production';
    expect(() => requireTestDatabase()).toThrow('_test');
    if (saved) process.env.TEST_DATABASE_URL = saved;
    else delete process.env.TEST_DATABASE_URL;
  });
  it('rejects empty, binary and invalid PDFs with permanent readable errors', async () => {
    await expect(parseDocument(Buffer.from(''), 'text/plain')).rejects.toMatchObject({
      code: 'parse_failed',
      retryable: false,
    });
    await expect(parseDocument(Buffer.from('bad pdf'), 'application/pdf')).rejects.toMatchObject({
      code: 'parse_failed',
    });
  });
});

describe('usage records', () => {
  it('keeps safe parameters only and the effective search mode', async () => {
    const { describe: row, safeUrl } = await import('../src/lib/server/usage');
    expect(safeUrl('https://u:p@example.com:8443/a?t=1#f')).toBe('https://example.com:8443/a');
    expect(safeUrl('not a url')).toBeNull();
    expect(safeUrl('data:text/plain,secret body')).toBeNull();
    expect(safeUrl('file:///etc/passwd')).toBeNull();
    const r = row(
      'ingest_text',
      {
        collection: 'c',
        title: 'secret title',
        text: 'body',
        external_key: 'k',
        format: 'markdown',
      },
      null,
    );
    expect(r.params).toEqual({ collection: 'c', format: 'markdown', text_chars: 4 });
    expect(row('search', { query: 'q' }, { results: [], no_match: true }).params).toEqual({
      mode: 'hybrid',
    });
    expect(
      row('fetch', { citation_id: 'x' }, { citation_id: 'x', collection: 'docs' }).collections,
    ).toEqual(['docs']);
  });
  it('drops events beyond the backlog instead of queueing without bound', async () => {
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgres://nobody@127.0.0.1:1/none_test';
    const log = captureLog();
    const { recordUsage, usageStats, closeUsage, writer, MAX_PENDING } =
      await import('../src/lib/server/usage');
    try {
      for (let i = 0; i < MAX_PENDING + 50; i++)
        recordUsage({ principal: 'p', surface: 'mcp', tool: 'search', ok: true, latency_ms: 1 });
      expect(usageStats()).toEqual({ pending: MAX_PENDING, dropped: 50 });
      expect(log.lines()).toContainEqual(
        expect.objectContaining({ level: 'error', msg: 'usage_dropped', dropped: 1 }),
      );
      // An idle-connection error surfaces on the pool, not as an uncaught exception.
      expect(() => writer().emit('error', new Error('terminated'))).not.toThrow();
    } finally {
      log.restore();
      await closeUsage();
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
    expect(usageStats().pending).toBe(0);
  });
  it('stops pruning between batches once stopped', async () => {
    const db = await import('../src/lib/server/db');
    let calls = 0;
    const spy = vi.spyOn(db.pool, 'query').mockImplementation((async () => {
      calls++;
      return { rowCount: 5000 };
    }) as never);
    const { pruneUsage } = await import('../src/lib/server/usage');
    try {
      // Full batches would go on to maxBatches; the stop check ends it after the first.
      expect(await pruneUsage(180, 100, () => calls >= 1)).toBe(5000);
      expect(calls).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('late-interaction rerank', () => {
  const prior = process.env.EMBEDDER;
  afterEach(() => {
    if (prior === undefined) delete process.env.EMBEDDER;
    else process.env.EMBEDDER = prior;
  });
  it('encodes a repeat query once, shares a concurrent identical miss and evicts the oldest', async () => {
    process.env.EMBEDDER = 'hash';
    const n = queryEncodings();
    const first = await queryVectors('copper gate');
    expect(await queryVectors('copper gate')).toBe(first);
    expect(queryEncodings()).toBe(n + 1);
    const [a, b] = await Promise.all([queryVectors('iron latch'), queryVectors('iron latch')]);
    expect(a).toBe(b);
    expect(queryEncodings()).toBe(n + 2);
    for (let i = 0; i < RERANK.cached; i++) await queryVectors(`fill ${i}`);
    const m = queryEncodings();
    await queryVectors('copper gate');
    expect(queryEncodings()).toBe(m + 1);
  });
  it('stores int8 vectors and scores MaxSim: matching words beat others, about 1 at most', async () => {
    process.env.EMBEDDER = 'hash';
    const [gate, wheel, empty] = await encodeDocuments(['copper gate log', 'brass wheel', '']);
    expect(gate.length).toBe(3 * RERANK.dim);
    expect(empty.length).toBe(0);
    const q = await queryVectors('copper gate');
    const s = lateScore(q, gate);
    expect(s).toBeGreaterThan(lateScore(q, wheel));
    expect(s).toBeGreaterThan(0.99);
    // int8 rounding can lift a perfect match a little above 1.
    expect(s).toBeLessThanOrEqual(1.01);
    // Nothing stored, or a length that is not whole vectors, scores 0 rather than throwing.
    expect(lateScore(q, empty)).toBe(0);
    expect(lateScore(q, gate.subarray(1))).toBe(0);
  });
});
