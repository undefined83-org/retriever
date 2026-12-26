// Read model for the docs site: every current page of the site's collections,
// grouped by product, read through the disabled `__retriever_docs_site__`
// principal so the same grant checks as MCP apply.
import { config } from './config';
import { pool } from './db';
import { search, type SearchInput } from './search';
import { describe, recordUsage } from './usage';
import { ServiceError } from './errors';
import type { Principal } from './auth';

export const SITE_PRINCIPAL = '__retriever_docs_site__';
export const siteCollections = () => config().DOCS_SITE_COLLECTIONS;

export type PageRef = {
  sourceId: string;
  project: string;
  projectName: string;
  /** Page path inside the project, without extension; '' is the project's home page. */
  path: string;
  /** Folder of the source file inside the docs root. */
  dir: string;
  title: string;
  origin: string;
  updatedAt: string;
};
export type Project = { slug: string; name: string; summary: string; pages: PageRef[] };

const DOC_ROOTS = ['docs/src/content/docs/', 'docs/current/', 'docs/'];

export type ParsedOrigin = {
  project: string;
  /** Page path without extension; '' is the project's home page. */
  path: string;
  /** Folder of the source file, for resolving its relative .md links. */
  dir: string;
};

/** Project slug and page path from a GitLab or GitHub blob URL; null when it is not one. */
export function parseOrigin(origin: string): ParsedOrigin | null {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  const m = u.pathname.match(/^\/(.+?)\/(?:-\/)?blob\/(.+)$/);
  if (!m) return null;
  const project = m[1].split('/').pop()!.toLowerCase();
  let rest: string;
  try {
    rest = m[2].split('/').map(decodeURIComponent).join('/');
  } catch {
    return null;
  }
  // The ref may contain slashes (release/2026.11). The Starlight root is
  // unambiguous wherever it appears; the generic roots count only right after a
  // one-segment ref, else the whole path after that ref is the page.
  let file: string | undefined;
  const i = rest.indexOf('/' + DOC_ROOTS[0]);
  if (i >= 0) file = rest.slice(i + 1 + DOC_ROOTS[0].length);
  const afterRef = rest.slice(rest.indexOf('/') + 1);
  for (const root of DOC_ROOTS.slice(1))
    if (file === undefined && afterRef.startsWith(root)) file = afterRef.slice(root.length);
  file ??= rest.slice(rest.indexOf('/') + 1);
  if (!rest.includes('/') || !/\.mdx?$/i.test(file)) return null;
  const segments = file.replace(/\.mdx?$/i, '').split('/');
  if (segments.some((x) => !x || x === '..' || x === '.' || /[\u0000-\u001f\u007f\\]/.test(x)))
    return null;
  const isIndex = segments[segments.length - 1] === 'index';
  if (isIndex) segments.pop();
  const path = segments.join('/');
  const dir = isIndex ? path : segments.slice(0, -1).join('/');
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(project)) return null;
  return { project, path, dir };
}

/** "AO-Next: Private agents" → ["AO-Next", "Private agents"]. */
export function splitTitle(title: string, fallback: string): [string, string] {
  const i = title.indexOf(': ');
  return i > 0 ? [title.slice(0, i), title.slice(i + 2)] : [fallback, title];
}

/** First prose paragraph after the H1: the description the docs include put there. */
export function summaryOf(markdown: string, max = 260) {
  const blocks = markdown
    .replace(/^#\s.*$/m, '')
    .split(/\r?\n\s*\r?\n/)
    .map((b) => b.trim())
    .filter((b) => b && !/^(#|```|:::|<|[-*|>]\s|\d+\.\s|!\[|import\s|export\s)/.test(b));
  const text = (blocks[0] ?? '')
    .replace(/\s+/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '');
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
}

let principalId: Promise<string> | undefined;
/**
 * The site's read-only principal. It must be the disabled one migration 003
 * made; a same-named principal that can sign in is refused.
 */
export async function sitePrincipal(): Promise<Principal> {
  principalId ??= (async () => {
    const r = await pool.query('SELECT id,disabled_at FROM principal WHERE name=$1', [
      SITE_PRINCIPAL,
    ]);
    if (!r.rows[0]) throw new Error('docs site principal missing: run migrations');
    if (!r.rows[0].disabled_at) throw new Error('docs site principal must be disabled');
    return r.rows[0].id as string;
  })().catch((e) => {
    principalId = undefined;
    throw e;
  });
  return { id: await principalId, name: SITE_PRINCIPAL, token: '' };
}

/**
 * Read grants on every configured collection that exists now, so a collection
 * created later shows up at the next catalogue refresh; returns their names.
 */
async function grantSiteCollections(p: Principal): Promise<string[]> {
  await pool.query(
    `INSERT INTO "grant"(principal_id,collection_id,role)
     SELECT $1,c.id,'read' FROM collection c WHERE c.name=ANY($2::text[]) AND c.deleted_at IS NULL
     ORDER BY c.id FOR KEY SHARE OF c
     ON CONFLICT (principal_id,collection_id) DO NOTHING`,
    [p.id, siteCollections()],
  );
  return readableSiteCollections(p);
}

/** Configured collections the site principal can read right now. */
async function readableSiteCollections(p: Principal): Promise<string[]> {
  const r = await pool.query(
    `SELECT c.name FROM collection c JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1
     WHERE c.name=ANY($2::text[]) AND c.deleted_at IS NULL ORDER BY c.name`,
    [p.id, siteCollections()],
  );
  return r.rows.map((x) => x.name as string);
}

/** Test seam: forget the cached principal. */
export const resetSitePrincipal = () => {
  principalId = undefined;
};

type Row = {
  id: string;
  title: string;
  origin: string;
  updated_at: Date;
  head: string;
};

export type Catalogue = {
  projects: Project[];
  pageCount: number;
  syncedAt: string | null;
};

let cached: { at: number; value: Promise<Catalogue> } | undefined;
/** Every readable current page, grouped by project; shared for 30 s (docs sync is the only writer). */
export function catalogue(now = Date.now()): Promise<Catalogue> {
  if (!cached || now - cached.at > 30_000) {
    const value = loadCatalogue();
    cached = { at: now, value };
    value.catch(() => {
      if (cached?.value === value) cached = undefined;
    });
  }
  return cached.value;
}
/** Test seam: drop the cached catalogue. */
export const resetCatalogue = () => {
  cached = undefined;
};

async function loadCatalogue(): Promise<Catalogue> {
  const p = await sitePrincipal();
  const collections = await grantSiteCollections(p);
  if (!collections.length) return { projects: [], pageCount: 0, syncedAt: null };
  const rows: Row[] = (
    await pool.query(
      `SELECT s.id,s.title,s.origin,s.updated_at,left(c.pages->0->>'text',2000) AS head
       FROM source s
       JOIN "grant" g ON g.collection_id=s.collection_id AND g.principal_id=$1
       JOIN collection col ON col.id=s.collection_id AND col.name=ANY($2::text[]) AND col.deleted_at IS NULL
       JOIN source_version v ON v.source_id=s.id AND v.version=s.current_version AND v.status='ready'
       JOIN source_content c ON c.source_id=s.id AND c.version=s.current_version
       WHERE s.deleted_at IS NULL AND s.current_version>0 AND s.kind IN ('markdown','text')
       ORDER BY s.title`,
      [p.id, collections],
    )
  ).rows;
  const projects = new Map<string, Project & { summarySource?: string; home?: boolean }>();
  let syncedAt = 0;
  for (const r of rows) {
    const parsed = parseOrigin(r.origin);
    if (!parsed) continue;
    const [name, title] = splitTitle(r.title, parsed.project);
    let project = projects.get(parsed.project);
    if (!project) {
      project = { slug: parsed.project, name, summary: '', pages: [] };
      projects.set(parsed.project, project);
    }
    if (project.pages.some((x) => x.path === parsed.path)) continue;
    project.pages.push({
      sourceId: r.id,
      project: parsed.project,
      projectName: name,
      path: parsed.path,
      dir: parsed.dir,
      title,
      origin: r.origin,
      updatedAt: r.updated_at.toISOString(),
    });
    const isHome =
      parsed.path === '' || /^getting-started\/(overview|introduction)$/.test(parsed.path);
    if (!project.home && (isHome || !project.summarySource)) {
      const s = summaryOf(r.head ?? '');
      if (s) {
        project.summarySource = s;
        project.home = isHome;
      }
    }
    syncedAt = Math.max(syncedAt, r.updated_at.getTime());
  }
  const list = [...projects.values()]
    .map(({ summarySource, home: _home, ...p }) => ({
      ...p,
      summary: summarySource ?? '',
      pages: p.pages.sort(
        (a, b) => Number(b.path === '') - Number(a.path === '') || a.path.localeCompare(b.path),
      ),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  return {
    projects: list,
    pageCount: list.reduce((n, p) => n + p.pages.length, 0),
    syncedAt: syncedAt ? new Date(syncedAt).toISOString() : null,
  };
}

/** The markdown of one page, or null when it is not readable on the site. */
export async function pageText(sourceId: string): Promise<string | null> {
  const p = await sitePrincipal();
  const r = await pool.query(
    `SELECT c.pages FROM source s
     JOIN "grant" g ON g.collection_id=s.collection_id AND g.principal_id=$2
     JOIN collection col ON col.id=s.collection_id AND col.name=ANY($3::text[])
     JOIN source_content c ON c.source_id=s.id AND c.version=s.current_version
     WHERE s.id=$1 AND s.deleted_at IS NULL`,
    [sourceId, p.id, siteCollections()],
  );
  if (!r.rows[0]) return null;
  return (r.rows[0].pages as { text: string }[]).map((x) => x.text).join('\n\n');
}

export type SiteHit = {
  href: string;
  project: string;
  title: string;
  section: string[];
  passage: string;
};

/** Search the site collections as the site principal; hits map to site pages. */
/** Hits the search page lists at most. */
export const SITE_HITS = 20;

export async function siteSearch(
  query: string,
  mode: SearchInput['mode'],
  pages: PageRef[],
): Promise<SiteHit[]> {
  const p = await sitePrincipal();
  const started = performance.now();
  // Search applies the site's confidence filter before the result count.
  const input = { query, mode, collections: [] as string[], top_k: SITE_HITS, confident_only: true };
  // One usage row per site search: retrieval figures from search, `shown_hits` for what the page lists.
  const usage = (r: unknown, hits: SiteHit[] | null, error_code: string | null = null) => {
    const row = describe('search', input, r);
    recordUsage({
      ...row,
      ...(r === null && !error_code ? { result_count: 0, no_match: true } : {}),
      params: { ...row.params, shown_hits: hits?.length ?? 0 },
      principal: p.name,
      surface: 'site',
      ok: !error_code,
      error_code,
      latency_ms: performance.now() - started,
    });
  };
  let hits: SiteHit[] = [];
  try {
    // Not the cached catalogue's list: a grant revoked since would fail the search.
    input.collections = await readableSiteCollections(p);
    if (!input.collections.length) {
      usage(null, hits);
      return hits;
    }
    const r = await search(p, input);
    hits = siteHits(r, pages);
    usage(r, hits);
    return hits;
  } catch (e) {
    usage(null, null, e instanceof ServiceError ? e.code : 'internal');
    throw e;
  }
}

function siteHits(r: Awaited<ReturnType<typeof search>>, pages: PageRef[]): SiteHit[] {
  const bySource = new Map(pages.map((x) => [x.sourceId, x]));
  const seen = new Set<string>();
  const hits: SiteHit[] = [];
  for (const x of r.results) {
    if (x.low_confidence) continue;
    const page = bySource.get(x.source_id);
    if (!page) continue;
    const section = (x.locator.section as string[] | null) ?? [];
    const key = page.sourceId + '#' + section.join('/');
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({
      href: pageHref(page) + (section.length ? '#' + slugify(section[section.length - 1]) : ''),
      project: page.projectName,
      title: page.title,
      section: section.slice(1),
      passage: snippet(x.passage),
    });
  }
  return hits;
}

/** Readable plain text from a markdown passage, clipped at a word boundary. */
export function snippet(markdown: string, max = 240) {
  const text = markdown
    .split('\n')
    .filter((line) => !/^\s*(```|#+\s|\|?[\s:|-]+\|[\s:|-]*$)/.test(line))
    .map((line) =>
      line
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\*\*|__|`/g, '')
        .trim()
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((cell) => cell.trim())
        .join(' · '),
    )
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  const space = cut.lastIndexOf(' ');
  return (
    (space > max * 0.6 ? cut.slice(0, space) : cut.slice(0, max)).replace(/[\s·,;:]+$/, '') + '…'
  );
}

export const pageHref = (p: Pick<PageRef, 'project' | 'path'>) =>
  `/p/${p.project}/${p.path ? p.path.split('/').map(encodeURIComponent).join('/') + '/' : ''}`;

/** GitHub-style heading anchor, shared by the renderer and search links. */
export function slugify(text: string) {
  return (
    text
      .toLowerCase()
      .replace(/<[^>]*>/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s+/g, '-') || 'section'
  );
}
