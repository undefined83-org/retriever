import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  lintPage,
  sections,
  main,
  collect,
  CHUNK_CHARS,
  OVERLAP,
  EMBED_CHARS,
} from '../scripts/ci/rag-lint.mjs';
import { toDocument } from '../scripts/ci/docs-sync.mjs';
import { chunkPages } from '../src/lib/server/chunker';
import { LIMITS } from '../src/lib/server/config';

const dir = 'tests/fixtures/rag-lint';
const read = (name: string) => readFileSync(join(dir, name), 'utf8');
/** The heading paths of the chunks of a page, after checking lint sections match them exactly. */
const paths = (page: string) => {
  const cfg = { repo: 'a/b', branch: 'main', dir: 'docs', product: 'P', collection: 'c' };
  const text = toDocument('p.md', page, cfg).text;
  const chunks = chunkPages([{ text, page: null }], 'markdown');
  const kept = sections(text).filter((x) =>
    (x.depth
      ? text.slice(x.start, x.end).replace(/^[^\n]*/, '')
      : text.slice(x.start, x.end)
    ).trim(),
  );
  expect(kept.map((x) => [x.start, x.end, x.path])).toEqual(
    chunks.map((c) => [c.char_start, c.char_end, c.heading_path]),
  );
  return chunks.map((c) => c.heading_path);
};
const rules = (name: string) =>
  lintPage(name, read(name))
    .findings.map((f) => `${f.severity}:${f.rule}`)
    .sort();

describe('rag-lint follows the real ingest and chunker', () => {
  it('uses the chunker limits', () => {
    // The lint ceiling stays above the chunker window (#32), so a passing section never loses more than it did.
    expect(CHUNK_CHARS).toBeGreaterThanOrEqual(LIMITS.chunkChars);
    expect(OVERLAP).toBeGreaterThanOrEqual(LIMITS.overlap);
    expect(EMBED_CHARS).toBeLessThan(CHUNK_CHARS);
  });

  it('splits sections where chunkPages does, with the same heading paths', () => {
    const cfg = { repo: 'a/b', branch: 'main', dir: 'docs', product: 'P', collection: 'c' };
    for (const name of ['clean.md', 'heading-in-code.md', 'duplicate-heading.md', 'extra-h1.md']) {
      const text = toDocument(name, read(name), cfg).text;
      const chunks = chunkPages([{ text, page: null }], 'markdown');
      // Heading-only sections are dropped by the chunker; every chunk is one lint section.
      const kept = sections(text).filter((s) =>
        (s.depth
          ? text.slice(s.start, s.end).replace(/^[^\n]*/, '')
          : text.slice(s.start, s.end)
        ).trim(),
      );
      expect(kept.map((s) => [s.start, s.end, s.path])).toEqual(
        chunks.map((c) => [c.char_start, c.char_end, c.heading_path]),
      );
    }
  });

  it('flags exactly the sections the chunker cuts into several chunks, by UTF-16 length', () => {
    const cfg = { repo: 'a/b', branch: 'main', dir: 'docs', product: 'P', collection: 'c' };
    const pages = [
      read('section-too-long.md'),
      // 1,600 emoji: 1,600 code points but 3,200 UTF-16 units, with no space, so a hard cut.
      `# Lumen queue\n\n## Lumen queue emoji log\n\n${'\u{1F600}'.repeat(1600)}\n\n## Lumen queue exact size\n\n${'x'.repeat(2970)}\n`,
    ];
    for (const raw of pages) {
      const text = toDocument('p.md', raw, cfg).text;
      const chunks = chunkPages([{ text, page: null }], 'markdown');
      const lint = lintPage('p.md', raw).findings.filter((f) => f.rule === 'section-too-long');
      let split = 0;
      for (const s of sections(text)) {
        const mine = chunks.filter((c) => c.char_start >= s.start && c.char_start < s.end);
        if (!mine.length) continue;
        expect(mine[0].char_start).toBe(s.start);
        expect(mine.at(-1)!.char_end).toBe(s.end);
        expect(mine.every((c) => c.heading_path.join('/') === s.path.join('/'))).toBe(true);
        expect(mine.length > 1).toBe(s.end - s.start > LIMITS.chunkChars);
        if (s.end - s.start > CHUNK_CHARS) split++; // the lint ceiling sits above the chunker window (#32)
      }
      expect(split).toBeGreaterThan(0);
      expect(lint).toHaveLength(split);
    }
  });

  it('reads indented and closed headings as the chunker does', () => {
    const text =
      '# Lumen queue\n\nThe Lumen queue runs on Orchid.\n\n   ## Lumen queue limits ##\n\nEach Lumen queue shard holds 40,000 messages.\n\n    ## Lumen code line\n';
    const chunks = chunkPages([{ text, page: null }], 'markdown');
    expect(sections(text).map((s) => [s.start, s.end, s.path])).toEqual(
      chunks.map((c) => [c.char_start, c.char_end, c.heading_path]),
    );
    expect(sections(text)[1].heading).toBe('Lumen queue limits');
  });
});

describe('rag-lint rules', () => {
  it('passes a page written to the standard', () => {
    expect(lintPage('clean.md', read('clean.md')).findings).toEqual([]);
    expect(lintPage('clean.md', read('clean.md')).title).toBe('Lumen queue operations');
  });

  it.each([
    ['missing-title.md', ['error:missing-title']],
    ['title-not-read.md', ['error:title-not-read']],
    ['no-sections.md', ['error:no-sections', 'warning:section-over-embedder']],
    ['section-too-long.md', ['error:section-too-long']],
    ['section-over-embedder.md', ['warning:section-over-embedder']],
    ['empty-section.md', ['error:empty-section']],
    ['pronoun-start.md', ['error:pronoun-start']],
    ['pronoun-start-list.md', ['error:pronoun-start']],
    ['duplicate-heading.md', ['error:duplicate-heading']],
    ['heading-in-code.md', []],
    ['generic-heading.md', ['warning:generic-heading']],
    ['extra-h1.md', ['warning:extra-h1']],
    ['extra-h1-prepended.md', ['error:duplicate-heading', 'warning:extra-h1']],
    ['description-dropped.md', ['warning:description-dropped']],
    ['setext-heading.md', ['warning:setext-heading']],
  ])('%s reports %j', (name, expected) => {
    expect(rules(name)).toEqual(expected);
  });

  it('reports the file line of each finding', () => {
    const at = (name: string, rule: string) =>
      lintPage(name, read(name)).findings.find((f) => f.rule === rule)?.line;
    expect(at('pronoun-start.md', 'pronoun-start')).toBe(3);
    expect(at('duplicate-heading.md', 'duplicate-heading')).toBe(11);
    expect(at('extra-h1-prepended.md', 'duplicate-heading')).toBe(3);
    expect(at('setext-heading.md', 'setext-heading')).toBe(7);
  });

  it('does not flag a subject that merely starts with a pronoun-like word', () => {
    const page =
      '# Lumen queue\n\n## Lumen queue thresholds\n\nThistle mode raises the Lumen queue limit.\n';
    expect(lintPage('t.md', page).findings).toEqual([]);
  });

  it('treats a heading followed by a deeper heading as a parent, not an empty section', () => {
    const page =
      '# Lumen queue\n\n## Lumen queue limits\n\n### Lumen queue shard limit\n\nEach Lumen queue shard holds 40,000 messages.\n';
    expect(lintPage('t.md', page).findings).toEqual([]);
  });
});

describe('rag-lint command', () => {
  const run = (args: string[]) => {
    const out: string[] = [];
    return { code: main(args, (s: string) => out.push(s)), out: out.join('\n') };
  };

  it('fails on errors, passes on warnings only, and keeps them apart', () => {
    expect(run([join(dir, 'clean.md')]).code).toBe(0);
    const warn = run([join(dir, 'generic-heading.md')]);
    expect(warn.code).toBe(0);
    expect(warn.out).toMatch(/warning +generic-heading/);
    expect(warn.out).toMatch(/0 errors in 0 files, 1 warnings/);
    const all = run([dir]);
    expect(all.code).toBe(1);
    expect(all.out).toMatch(/16 files, \d+ errors in 9 files, \d+ warnings/);
  });

  it('walks directories for .md and .mdx pages and rejects bad usage', () => {
    expect(collect([dir])).toHaveLength(16);
    expect(run([]).code).toBe(2);
    expect(run(['tests/fixtures/rag-lint/does-not-exist.md']).code).toBe(2);
  });

  it('runs as npm run rag-lint', () => {
    const out = execFileSync('npm', ['run', '--silent', 'rag-lint', '--', join(dir, 'clean.md')], {
      encoding: 'utf8',
    });
    expect(out).toMatch(/1 files, 0 errors in 0 files, 0 warnings/);
  });
});

describe('rag-lint review fixes (!16)', () => {
  const find = (page: string, rule: string, name = 'p.md') =>
    lintPage(name, page).findings.filter((f) => f.rule === rule);

  it('tracks fences on the ingested text: a closing fence needs only whitespace after it', () => {
    const page =
      '# Lumen queue\n\n## Lumen queue restart\n\nRestart the Lumen queue:\n\n~~~sh\n~~~still code\n# restart\nlumenctl restart\n~~~\n';
    expect(lintPage('p.md', page).findings).toEqual([]);
    expect(paths(page)).toEqual([['Lumen queue', 'Lumen queue restart']]);
  });

  it('sees a fence that a front matter description opens in the ingested text', () => {
    const page =
      '---\ntitle: Lumen queue\ndescription: ~~~sh\n---\n\nThe Lumen queue runs on Orchid.\n\n## Lumen queue restart\n\nRestart the Lumen queue with lumenctl.\n';
    // The unclosed fence runs to the end of the page, so "## Lumen queue restart" is code there.
    expect(paths(page)).toEqual([['Lumen queue']]);
  });

  it('maps findings to source lines through MDX imports and CRLF line ends', () => {
    const mdx =
      'import { Aside } from "x";\n\n# Lumen queue\n\n## Lumen queue restart\n\nIt restarts.\n';
    expect(find(mdx, 'pronoun-start', 'p.mdx').map((f) => f.line)).toEqual([5]);
    const crlf = mdx.replace(/\n/g, '\r\n');
    expect(find(crlf, 'pronoun-start', 'p.mdx').map((f) => f.line)).toEqual([5]);
  });

  it('uses the title ingest uses: an empty quoted title in a CRLF page falls back to the file name', () => {
    const page = '---\r\ntitle: ""\r\n---\r\n\r\nThe Lumen queue runs on Orchid.\r\n';
    expect(find(page, 'missing-title')).toHaveLength(1);
  });

  it('reads YAML block scalar indicators before unquoting', () => {
    for (const v of ['|2-', '>+', '|-', '>1', '>'])
      expect(
        find(`---\ntitle: ${v}\n  Lumen\n---\n\nThe Lumen queue runs.\n`, 'title-not-read'),
      ).toHaveLength(1);
    expect(find("---\ntitle: '|'\n---\n\nThe Lumen queue runs.\n", 'title-not-read')).toHaveLength(
      0,
    );
    expect(
      find('---\ntitle:\ndescription: Lumen\n---\n\nThe Lumen queue runs.\n', 'title-not-read'),
    ).toHaveLength(1);
  });

  it('counts an indented H1 as the chunker does', () => {
    const page =
      '# Lumen queue\n\nThe Lumen queue runs on Orchid.\n\n  # Lumen workers\n\nLumen workers run jobs.\n';
    expect(find(page, 'extra-h1')).toHaveLength(1);
  });

  it('reads nested list leads, keeps prose that starts with export in a .md page, and keeps IT as a name', () => {
    const page = (body: string) => `# Lumen queue\n\n## Lumen queue restart\n\n${body}\n`;
    expect(find(page('- - It restarts.'), 'pronoun-start')).toHaveLength(1);
    expect(find(page('1. - [ ] **This** restarts.'), 'pronoun-start')).toHaveLength(1);
    expect(
      find(page('export jobs before restart.\n\nIt keeps going.'), 'pronoun-start'),
    ).toHaveLength(0);
    expect(
      find(page('Export jobs before restart.\n\nIt keeps going.'), 'pronoun-start'),
    ).toHaveLength(0);
    expect(find(page('IT Operations owns the Lumen queue.'), 'pronoun-start')).toHaveLength(0);
  });

  it('compares headings in NFC without folding accents', () => {
    const page = (a: string, b: string) =>
      `# Lumen\n\n## ${a}\n\nLumen text one.\n\n## ${b}\n\nLumen text two.\n`;
    expect(find(page('Cafe', 'Cafe\u0301'), 'duplicate-heading')).toHaveLength(0);
    expect(find(page('Caf\u00e9', 'Cafe\u0301'), 'duplicate-heading')).toHaveLength(1);
    // q with a dot above has no precomposed form; the mark must still tell the headings apart.
    expect(find(page('Lumen q', 'Lumen q\u0307'), 'duplicate-heading')).toHaveLength(0);
  });

  it('reports setext headings only under a paragraph', () => {
    const code =
      '# Lumen queue\n\n## Lumen queue restart\n\nThe Lumen queue restarts with:\n\n    lumenctl restart\n---\n';
    expect(find(code, 'setext-heading')).toHaveLength(0);
    const list = '# Lumen queue\n\n## Lumen queue restart\n\n- Lumen restarts\n---\n';
    expect(find(list, 'setext-heading')).toHaveLength(0);
    const lazy = '# Lumen queue\n\n## Lumen queue restart\n\nThe Lumen queue\n    restarts\n---\n';
    expect(find(lazy, 'setext-heading')).toHaveLength(1);
  });

  it('calls the 1,600-character embedder limit advisory wherever it is stated', () => {
    expect(find(read('section-over-embedder.md'), 'section-over-embedder')[0].message).toMatch(
      /advisory/,
    );
    const doc = readFileSync('RAG-CONTENT.md', 'utf8');
    for (const line of doc
      .split('\n')
      .filter((l) => l.includes('1,600') && !l.includes('Chunker v2')))
      expect(line).toMatch(/advisory/);
  });

  it('documents the chunker details and the markdown format for direct ingest', () => {
    const doc = readFileSync('RAG-CONTENT.md', 'utf8');
    for (const fact of [
      'UTF-16',
      '1,050 units',
      '225 units',
      'whitespace after its own heading line',
      'format: "markdown"',
    ])
      expect(doc).toContain(fact);
    const agent = readFileSync('src/lib/docs/agent-docs.md', 'utf8');
    for (const fact of [
      'UTF-16',
      'with `"format":"markdown"`',
      '`"format":"text"` headings are ignored',
      'whitespace after its own heading line is dropped',
    ])
      expect(agent).toContain(fact);
  });
});

describe('rag-lint process exit codes', () => {
  const cli = (args: string[]) =>
    spawnSync(process.execPath, ['scripts/ci/rag-lint.mjs', ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });

  it('exits 0 on warnings only, 1 on errors and 2 on bad usage', () => {
    const warn = cli([join(dir, 'generic-heading.md')]);
    expect([warn.status, /0 errors in 0 files, 1 warnings/.test(warn.stdout)]).toEqual([0, true]);
    expect(cli([join(dir, 'pronoun-start.md')]).status).toBe(1);
    expect(cli([]).status).toBe(2);
    expect(cli([join(dir, 'missing.md')]).status).toBe(2);
  });

  it('prints the whole report, summary included, through a pipe before exiting', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'rag-lint-'));
    try {
      const file = join(tmp, 'big.md');
      const body = Array.from(
        { length: 5000 },
        (_, i) => `## Lumen queue part ${i}\n\nIt is part ${i}.\n`,
      ).join('\n');
      writeFileSync(file, `# Lumen queue\n\n${body}`);
      const r = cli([file]);
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/rag-lint: 1 files, 5000 errors in 1 files, 0 warnings\.\n$/);
      // A slow reader fills the pipe, so writes queue; process.exit() would drop them.
      const slow = spawnSync(
        'sh',
        [
          '-c',
          '{ "$0" scripts/ci/rag-lint.mjs "$1"; echo "exit=$?" >&2; } | { sleep 1; tail -n 1; }',
          process.execPath,
          file,
        ],
        { encoding: 'utf8' },
      );
      expect(slow.stderr).toContain('exit=1');
      expect(slow.stdout).toBe('rag-lint: 1 files, 5000 errors in 1 files, 0 warnings.\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('rag-lint re-review fixes (!16, 7175042)', () => {
  const H = '# Lumen queue\n\n## Lumen queue restart\n\nThe Lumen queue restarts.\n\n';
  const find = (page: string, rule: string) =>
    lintPage('p.md', page).findings.filter((f) => f.rule === rule);

  it('does not start a section at a lone # or a # comment in code', () => {
    const page = H + '```sh\n#\nShell comment\n# restart\nlumenctl restart\n```\n';
    expect(lintPage('p.md', page).findings).toEqual([]);
    expect(paths(page)).toEqual([['Lumen queue', 'Lumen queue restart']]);
  });

  it('ends an unclosed list fence with its list, and reads bare CR line endings', () => {
    const rulesOf = (page: string) =>
      lintPage('p.md', page).findings.map((f) => `${f.line}:${f.rule}`);
    expect(rulesOf('# Title\n\n- ~~~sh\n  # comment\n\n## Real\n\nIt works.\n')).toContain(
      '6:pronoun-start',
    );
    const cr = lintPage(
      'p.md',
      '# Title\r\rTitle text.\r\r## A\r\rFirst A text.\r\r## A\r\rSecond A text.\r',
    ).findings;
    expect(cr.map((f) => `${f.line}:${f.rule}`)).toEqual(['9:duplicate-heading']);
  });

  it('knows fences opened on a list item line or inside a list item', () => {
    for (const code of [
      '- ```sh\n  # Shell comment\n  lumenctl restart\n  ```\n',
      '- Restart the Lumen queue:\n  ```sh\n  # Shell comment\n  ```\n',
    ]) {
      expect(lintPage('p.md', H + code).findings).toEqual([]);
      expect(paths(H + code)).toEqual([['Lumen queue', 'Lumen queue restart']]);
    }
    // The list fence closes at its own indent, so a later heading is a real heading again.
    const closed =
      H +
      '- ```sh\n  lumenctl restart\n  ```\n\n## Lumen queue shards\n\nThe Lumen queue has shards.\n';
    expect(lintPage('p.md', closed).findings).toEqual([]);
    const ordered =
      H +
      '10. ```sh\n    lumenctl restart\n    ```\n\n## Lumen queue shards\n\nThe Lumen queue has shards.\n';
    expect(lintPage('p.md', ordered).findings).toEqual([]);
  });

  it('accepts a setext underline only under a paragraph, not in HTML or after a list', () => {
    expect(find(H + '<div>\nLumen content\n---\n</div>\n', 'setext-heading')).toHaveLength(0);
    expect(find(H + 'Queue prerequisites\n- Install Lumen\n---\n', 'setext-heading')).toHaveLength(
      0,
    );
    expect(find(H + 'Lumen queue prerequisites\n---\n', 'setext-heading')).toHaveLength(1);
  });

  it('reads a block scalar indicator followed by a YAML comment', () => {
    expect(
      find(
        '---\ntitle: >- # summary\n  Lumen queue\n---\n\nThe Lumen queue runs.\n',
        'title-not-read',
      ),
    ).toHaveLength(1);
    expect(
      find('---\ntitle: Lumen #1 queue\n---\n\nThe Lumen queue runs.\n', 'title-not-read'),
    ).toHaveLength(0);
  });

  it('counts every depth-one section the chunker makes, and none in code', () => {
    const page =
      '# Lumen\n\nThe Lumen queue runs.\n\n```sh\n# Shell comment\n```\n\n# Second\n\nMore Lumen text.\n';
    const text = toDocument('p.md', page, {
      repo: 'a/b',
      branch: 'main',
      dir: 'docs',
      product: 'P',
      collection: 'c',
    }).text;
    expect(
      chunkPages([{ text, page: null }], 'markdown').filter((c) => c.heading_path.length === 1),
    ).toHaveLength(2);
    expect(find(page, 'extra-h1')).toHaveLength(1);
  });

  it('documents that the overlap can repeat the end of a long heading', () => {
    const heading = 'L'.repeat(1400);
    const chunks = chunkPages(
      [{ text: `## ${heading}\n\n${'Lumen queue text. '.repeat(200)}`, page: null }],
      'markdown',
    );
    expect(chunks[0].char_end).toBeGreaterThan(heading.length + 5); // never cut at the blank line after the heading
    expect(chunks[1].char_start).toBe(chunks[0].char_end - LIMITS.overlap);
    expect(chunks[1].text.startsWith('L')).toBe(true);
    expect(readFileSync('RAG-CONTENT.md', 'utf8')).toContain('longer than 1,275 units');
  });
});
