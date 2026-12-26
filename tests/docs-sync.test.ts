import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listPages, toDocument, sync, originBase, keyBase, withoutExcluded, docsRoot } from '../scripts/ci/docs-sync.mjs';

const cfg = { repo: 'example/product', branch: 'main', dir: 'docs', product: 'Example', collection: 'product-docs' };
const base = originBase(cfg);
const key = (page: string) => keyBase(cfg) + page;

type Src = { source_id: string; origin: string; external_key: string | null };

/**
 * A Retriever stand-in: list_sources pages two at a time, get_source returns each source's key,
 * and jobs finish on their first get_job unless their origin is listed as failing.
 */
function fakeRetriever(existing: Src[], opts: { failing?: string[]; jobStatus?: () => string } = {}) {
  const calls: { name: string; args: Record<string, any> }[] = [];
  const originOf = new Map<string, string>();
  let n = 0;
  const call = async (name: string, args: Record<string, any>) => {
    calls.push({ name, args });
    if (name === 'ingest_text') {
      const id = `job-${++n}`;
      originOf.set(id, args.origin);
      return { job_id: id, status: 'queued', deduplicated: n === 1 };
    }
    if (name === 'get_job') {
      if (opts.failing?.includes(originOf.get(args.job_id)!)) return { status: 'failed', error: { code: 'parse_failed', message: 'bad' } };
      return { status: opts.jobStatus?.() ?? 'succeeded' };
    }
    if (name === 'list_sources') {
      const at = args.cursor ? Number(args.cursor) : 0;
      const slice = existing.slice(at, at + 2).map(({ source_id, origin }) => ({ source_id, origin, deleted: false }));
      return { sources: slice, next_cursor: at + 2 < existing.length ? String(at + 2) : null };
    }
    if (name === 'get_source') {
      const s = existing.find((e) => e.source_id === args.source_id)!;
      return { source_id: s.source_id, origin: s.origin, external_key: s.external_key, deleted: false };
    }
    if (name === 'delete_source') return { deleted: true };
    throw new Error(name);
  };
  return { call, calls, deletes: () => calls.filter((c) => c.name === 'delete_source').map((c) => c.args.source_id) };
}

const pages = ['index.md', 'guide/booking.mdx'];
const read = (p: string) => (p === 'index.md' ? '---\ntitle: "Overview"\ndescription: What it is\n---\nBody.' : "import X from 'x';\n# Booking\nSteps.");
const noSleep = async () => {};

describe('GitHub docs sync', () => {
  it('builds GitHub links and branch-free keys that cannot collide with GitLab products', () => {
    const doc = toDocument('index.md', read('index.md'), cfg);
    expect(doc.origin).toBe('https://github.com/example/product/blob/main/docs/index.md');
    expect(doc.external_key).toBe('github.com/example/product/docs/index.md');
    expect(doc.title).toBe('Example: Overview');
    expect(doc.text).toBe('# Overview\n\nWhat it is\n\nBody.');
    const mdx = toDocument('guide/booking.mdx', read('guide/booking.mdx'), cfg);
    expect(mdx.title).toBe('Example: Booking');
    expect(mdx.text).toBe('# Booking\nSteps.');
  });
  it('encodes page names in the origin and keeps the key', () => {
    const doc = toDocument('a#b.md', '# T', cfg);
    expect(doc.origin).toBe(base + 'a%23b.md');
    expect(doc.external_key).toBe(key('a#b.md'));
  });

  it('deletes only its own gone pages, on any branch, across list pages, after every page is searchable', async () => {
    const r = fakeRetriever([
      { source_id: 'keep', origin: base + 'index.md', external_key: key('index.md') },
      { source_id: 'other-product', origin: 'https://gitlab.example/example/x/-/blob/main/docs/src/content/docs/old.md', external_key: 'example/x/old.md' },
      { source_id: 'other-dir', origin: 'https://github.com/example/product/blob/main/other/old.md', external_key: 'github.com/example/product/other/old.md' },
      { source_id: 'gone', origin: base + 'old.md', external_key: key('old.md') },
      { source_id: 'gone-release', origin: 'https://github.com/example/product/blob/release/docs/older.md', external_key: key('older.md') },
      { source_id: 'gone-slash-branch', origin: 'https://github.com/example/product/blob/release/2026.11/docs/oldest.md', external_key: key('oldest.md') },
      { source_id: 'kept-other-branch', origin: 'https://github.com/example/product/blob/dev/docs/index.md', external_key: key('index.md') },
      { source_id: 'foreign-key', origin: base + 'stray.md', external_key: 'someone-else/stray.md' },
      { source_id: 'no-key', origin: base + 'loose.md', external_key: null },
    ]);
    const out = await sync({ pages, read, call: r.call, cfg, sleep: noSleep });
    expect(out).toEqual({ sent: 2, fresh: 1, deleted: 3, failures: [] });
    expect(r.deletes()).toEqual(['gone', 'gone-release', 'gone-slash-branch']);
    expect(r.calls.filter((c) => c.name === 'list_sources')).toHaveLength(5);
    const names = r.calls.map((c) => c.name);
    expect(names.indexOf('list_sources')).toBeGreaterThan(names.lastIndexOf('get_job'));
  });

  it('removes nothing when any page fails', async () => {
    const r = fakeRetriever([{ source_id: 'gone', origin: base + 'old.md', external_key: key('old.md') }], { failing: [base + 'guide/booking.mdx'] });
    const out = await sync({ pages, read, call: r.call, cfg, sleep: noSleep });
    expect(out.failures).toEqual(['guide/booking.mdx: ingest failed: parse_failed bad']);
    expect(r.calls.some((c) => c.name === 'list_sources' || c.name === 'delete_source')).toBe(false);
  });

  it('removes nothing when ingest jobs are still running at the deadline', async () => {
    const r = fakeRetriever([{ source_id: 'gone', origin: base + 'old.md', external_key: key('old.md') }], { jobStatus: () => 'running' });
    const out = await sync({ pages, read, call: r.call, cfg, sleep: noSleep, timeoutMs: 0 });
    expect(out.failures).toHaveLength(2);
    expect(r.calls.some((c) => c.name === 'get_job' || c.name === 'list_sources')).toBe(false);
  });

  it('fails without sending or removing anything when the docs folder has no pages', async () => {
    const r = fakeRetriever([{ source_id: 'gone', origin: base + 'old.md', external_key: key('old.md') }]);
    const out = await sync({ pages: [], read, call: r.call, cfg, sleep: noSleep });
    expect(out.failures).toHaveLength(1);
    expect(r.calls).toEqual([]);
  });

  it('leaves out excluded pages', () => {
    expect(withoutExcluded(['A.md', 'SECRET.md', 'sub/SECRET.md'], ' SECRET.md ,')).toEqual(['A.md', 'sub/SECRET.md']);
    expect(withoutExcluded(['A.md'], undefined)).toEqual(['A.md']);
  });

  it('lists Markdown pages recursively, skips the 404 page and refuses symlinks', () => {
    const root = mkdtempSync(join(tmpdir(), 'docs-sync-'));
    try {
      mkdirSync(join(root, 'a/b'), { recursive: true });
      for (const f of ['index.mdx', '404.md', 'a/page.md', 'a/b/deep.mdx', 'a/image.png']) writeFileSync(join(root, f), '# x');
      expect(listPages(root)).toEqual(['a/b/deep.mdx', 'a/page.md', 'index.mdx']);
      symlinkSync(join(root, 'a/page.md'), join(root, 'a/linked.md'));
      expect(() => listPages(root)).toThrow('a/linked.md is not a regular file or directory');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a docs folder reached through a symlink', () => {
    const co = mkdtempSync(join(tmpdir(), 'docs-root-'));
    try {
      mkdirSync(join(co, 'docs/current'), { recursive: true });
      mkdirSync(join(co, 'elsewhere/current'), { recursive: true });
      expect(docsRoot(co, 'docs/current')).toBe(join(co, 'docs/current'));
      symlinkSync(join(co, 'elsewhere/current'), join(co, 'docs/linked'));
      expect(() => docsRoot(co, 'docs/linked')).toThrow('is not a real directory');
      symlinkSync(join(co, 'elsewhere'), join(co, 'via'));
      expect(() => docsRoot(co, 'via/current')).toThrow('is not a real directory');
      expect(() => docsRoot(co, 'docs/../elsewhere/current')).toThrow('must not contain');
    } finally {
      rmSync(co, { recursive: true, force: true });
    }
  });
});
