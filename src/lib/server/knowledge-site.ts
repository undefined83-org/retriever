// Unified knowledge site read models for the Search-First Knowledge Rail (upstream-tracker#40).
// Every read runs through the disabled `__retriever_docs_site__` principal and its collection grants.
import { pool } from './db';
import {
  catalogue,
  pageHref,
  parseOrigin,
  siteCollections,
  sitePrincipal,
  slugify,
  snippet,
  splitTitle,
  summaryOf,
  type PageRef,
} from './docs-site';
import { ServiceError } from './errors';
import { listRecords, RECORD_COLUMNS } from './records';
import { search, type SearchInput } from './search';
import { describe, recordUsage } from './usage';
import { ago } from '#lib/site/tree';

export type CollectionMeta = {
  id: string;
  label: string;
  short: string;
  description: string;
  href: string;
  count: number;
  updatedAt: string | null;
  updatedAgo: string;
};

export type KnowledgeHit = {
  sourceId: string;
  href: string;
  collection: string;
  where: string;
  title: string;
  passage: string;
  score: string | null;
  updatedAgo: string;
  record: { scope: string; status: string; effectiveDate: string | null } | null;
};

export type CollectionGroup = {
  slug: string;
  name: string;
  summary: string;
  count: number;
  href: string;
  items: { id: string; title: string; href: string; updatedAgo: string }[];
};

export type SourceDoc = {
  sourceId: string;
  collection: string;
  collectionLabel: string;
  collectionHref: string;
  title: string;
  origin: string | null;
  updatedAt: string;
  updatedAgo: string;
  text: string;
  record: {
    key: string;
    scope: string;
    status: string;
    effectiveDate: string | null;
    sourceUrl: string | null;
    supersededBy: string | null;
  } | null;
};

const COLLECTION_INFO: Record<string, { label: string; short: string; description: string }> = {
  'product-docs': {
    label: 'Product Docs',
    short: 'Docs',
    description: 'User, developer, and operations documentation synced from every product repository.',
  },
  'infra-runbooks': {
    label: 'Infra Runbooks',
    short: 'Runbooks',
    description: 'Cluster operations, GitOps workflows, Flux/Marge behavior, and platform runbooks.',
  },
  'org-skills': {
    label: 'Org Skills',
    short: 'Skills',
    description: 'Reusable engineering standards, checklists, and guardrails shared across agents.',
  },
  'org-knowledge': {
    label: 'Standing Decisions',
    short: 'Decisions',
    description: 'Keyed standing operator rulings and scoped decisions with effective dates.',
  },
};

export function collectionHref(id: string): string {
  return id === 'org-knowledge' ? '/decisions' : `/c/${encodeURIComponent(id)}`;
}

export function collectionInfo(id: string): { label: string; short: string; description: string } {
  return (
    COLLECTION_INFO[id] ?? {
      label: id,
      short: id,
      description: 'Indexed sources in this collection.',
    }
  );
}

export async function ensureReadableSiteCollections() {
  const principal = await sitePrincipal();
  const configured = siteCollections();
  if (!configured.length) return { principal, names: [] as string[] };
  await pool.query(
    `INSERT INTO "grant"(principal_id,collection_id,role)
     SELECT $1,c.id,'read' FROM collection c
     WHERE c.name=ANY($2::text[]) AND c.deleted_at IS NULL
     ORDER BY c.id FOR KEY SHARE OF c
     ON CONFLICT (principal_id,collection_id) DO NOTHING`,
    [principal.id, configured],
  );
  const r = await pool.query(
    `SELECT c.name FROM collection c
     JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1
     WHERE c.name=ANY($2::text[]) AND c.deleted_at IS NULL`,
    [principal.id, configured],
  );
  const readable = new Set(r.rows.map((x) => x.name as string));
  return { principal, names: configured.filter((name) => readable.has(name)) };
}

export async function siteOverview(): Promise<{
  collections: CollectionMeta[];
  totalSources: number;
  syncedAt: string | null;
  syncedAgo: string;
  weakCount: number;
  failingUrlCount: number;
}> {
  const { principal, names } = await ensureReadableSiteCollections();
  if (!names.length) {
    return {
      collections: [],
      totalSources: 0,
      syncedAt: null,
      syncedAgo: 'never',
      weakCount: 0,
      failingUrlCount: 0,
    };
  }
  const [colRes, weakRes, failRes] = await Promise.all([
    pool.query(
      `SELECT c.name, COUNT(s.id)::int AS cnt, MAX(s.updated_at) AS updated_at
       FROM collection c
       JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1
       LEFT JOIN source s ON s.collection_id=c.id AND s.deleted_at IS NULL AND s.current_version>0
       WHERE c.name=ANY($2::text[]) AND c.deleted_at IS NULL
       GROUP BY c.name`,
      [principal.id, names],
    ),
    pool.query(
      `SELECT COUNT(*)::int AS cnt FROM usage_event
       WHERE at >= now() - interval '7 days' AND tool = 'search'
         AND principal <> 'golden-eval' AND (no_match IS TRUE OR low_confidence IS TRUE)`,
    ),
    pool.query(
      `SELECT COUNT(*)::int AS cnt FROM source s
       JOIN collection c ON c.id=s.collection_id AND c.deleted_at IS NULL
       JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1
       WHERE s.deleted_at IS NULL AND s.kind='url'
         AND s.refresh_interval_seconds IS NOT NULL AND s.consecutive_refresh_failures > 0`,
      [principal.id],
    ),
  ]);
  const byName = new Map(
    colRes.rows.map((r) => [
      r.name as string,
      { cnt: Number(r.cnt) || 0, updatedAt: r.updated_at ? (r.updated_at as Date) : null },
    ]),
  );
  let maxMs = 0;
  const collections: CollectionMeta[] = names.map((id) => {
    const info = collectionInfo(id);
    const stats = byName.get(id);
    const ts = stats?.updatedAt ? stats.updatedAt.toISOString() : null;
    if (stats?.updatedAt) maxMs = Math.max(maxMs, stats.updatedAt.getTime());
    return {
      id,
      label: info.label,
      short: info.short,
      description: info.description,
      href: collectionHref(id),
      count: stats?.cnt ?? 0,
      updatedAt: ts,
      updatedAgo: ago(ts),
    };
  });
  const syncedAt = maxMs ? new Date(maxMs).toISOString() : null;
  return {
    collections,
    totalSources: collections.reduce((n, c) => n + c.count, 0),
    syncedAt,
    syncedAgo: ago(syncedAt),
    weakCount: Number(weakRes.rows[0]?.cnt ?? 0),
    failingUrlCount: Number(failRes.rows[0]?.cnt ?? 0),
  };
}

export async function featuredKnowledge(
  collectionFilter: string,
  pages: PageRef[],
): Promise<KnowledgeHit[]> {
  const { principal, names } = await ensureReadableSiteCollections();
  const target =
    collectionFilter !== 'all' && names.includes(collectionFilter) ? [collectionFilter] : names;
  if (!target.length) return [];
  const bySource = new Map(pages.map((p) => [p.sourceId, p]));
  const limit = collectionFilter === 'all' ? 3 : 8;
  const r = await pool.query(
    `SELECT s.id, c.name AS collection, s.title, s.origin, s.updated_at,
            s.record_scope, s.record_status, s.record_effective_date::text AS record_effective_date,
            left(sc.pages->0->>'text', 800) AS head
     FROM source s
     JOIN collection c ON c.id=s.collection_id AND c.name=ANY($2::text[]) AND c.deleted_at IS NULL
     JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1
     JOIN source_content sc ON sc.source_id=s.id AND sc.version=s.current_version
     WHERE s.deleted_at IS NULL AND s.current_version>0
       AND (s.record_status IS NULL OR s.record_status = 'active')
     ORDER BY s.updated_at DESC
     LIMIT $3`,
    [principal.id, target, limit],
  );
  return r.rows.map((row) => {
    const id = row.id as string;
    const col = row.collection as string;
    const page = bySource.get(id);
    const updated = (row.updated_at as Date).toISOString();
    const eff = (row.record_effective_date as string | null) ?? null;
    const scope = (row.record_scope as string | null) ?? null;
    return {
      sourceId: id,
      href: page ? pageHref(page) : `/s/${id}/`,
      collection: col,
      where: page ? `${page.projectName}${page.path ? ` › ${page.path}` : ''}` : col,
      title: page ? page.title : (row.title as string),
      passage: summaryOf((row.head as string) ?? '', 210),
      score: null,
      updatedAgo: ago(updated),
      record: scope
        ? { scope, status: (row.record_status as string) ?? 'active', effectiveDate: eff }
        : null,
    };
  });
}

export async function knowledgeSearch(
  query: string,
  mode: SearchInput['mode'],
  collectionFilter: string,
  pages: PageRef[],
): Promise<KnowledgeHit[]> {
  const { principal, names } = await ensureReadableSiteCollections();
  const target =
    collectionFilter !== 'all' && names.includes(collectionFilter) ? [collectionFilter] : names;
  const started = performance.now();
  const input = { query, mode, collections: target, top_k: 20, confident_only: true };
  const logRow = (res: unknown, shown: number | null, errorCode: string | null = null) => {
    const row = describe('search', input, res);
    recordUsage({
      ...row,
      ...(res === null && !errorCode ? { result_count: 0, no_match: true } : {}),
      params: { ...row.params, shown_hits: shown ?? 0 },
      principal: principal.name,
      surface: 'site',
      ok: !errorCode,
      error_code: errorCode,
      latency_ms: performance.now() - started,
    });
  };
  if (!target.length) {
    logRow(null, 0);
    return [];
  }
  try {
    const res = await search(principal, input);
    const bySource = new Map(pages.map((p) => [p.sourceId, p]));
    const seen = new Set<string>();
    const hits: KnowledgeHit[] = [];
    for (const x of res.results) {
      if (x.low_confidence) continue;
      const page = bySource.get(x.source_id);
      const section = (x.locator.section as string[] | null) ?? [];
      const key = `${x.source_id}#${section.join('/')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const anchor = section.length ? `#${slugify(section[section.length - 1])}` : '';
      const href = page ? `${pageHref(page)}${anchor}` : `/s/${x.source_id}/${anchor}`;
      const score = typeof x.score === 'number' ? x.score.toFixed(2) : null;
      const rawRec = 'record' in x ? x.record : undefined;
      const rec = rawRec?.scope
        ? { scope: rawRec.scope, status: rawRec.status, effectiveDate: rawRec.effective_date }
        : null;
      const colName =
        'collection' in x && typeof x.collection === 'string'
          ? x.collection
          : target.length === 1
            ? target[0]!
            : 'product-docs';
      const where = page
        ? [page.projectName, ...section.slice(1)].join(' › ')
        : [colName, ...section.slice(1)].join(' › ');
      hits.push({
        sourceId: x.source_id,
        href,
        collection: colName,
        where,
        title: page ? page.title : x.title,
        passage: snippet(x.passage, 220),
        score,
        updatedAgo: '',
        record: rec,
      });
    }
    logRow(res, hits.length);
    return hits;
  } catch (e) {
    logRow(null, null, e instanceof ServiceError ? e.code : 'internal');
    throw e;
  }
}

export async function browseCollection(collection: string): Promise<{
  meta: CollectionMeta;
  groups: CollectionGroup[];
} | null> {
  const overview = await siteOverview();
  const meta = overview.collections.find((c) => c.id === collection);
  if (!meta) return null;
  if (collection === 'product-docs') {
    const cat = await catalogue();
    return {
      meta,
      groups: cat.projects.map((p) => {
        const home = p.pages.find((x) => x.path === '') ?? p.pages[0]!;
        return {
          slug: p.slug,
          name: p.name,
          summary: p.summary,
          count: p.pages.length,
          href: pageHref(home),
          items: p.pages.slice(0, 6).map((x) => ({
            id: x.sourceId,
            title: x.title,
            href: pageHref(x),
            updatedAgo: ago(x.updatedAt),
          })),
        };
      }),
    };
  }
  const principal = await sitePrincipal();
  const r = await pool.query(
    `SELECT s.id, s.title, s.origin, s.updated_at, left(sc.pages->0->>'text', 800) AS head
     FROM source s
     JOIN collection c ON c.id=s.collection_id AND c.name=$2 AND c.deleted_at IS NULL
     JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1
     JOIN source_content sc ON sc.source_id=s.id AND sc.version=s.current_version
     WHERE s.deleted_at IS NULL AND s.current_version>0
     ORDER BY s.title`,
    [principal.id, collection],
  );
  const grouped = new Map<string, CollectionGroup>();
  for (const row of r.rows) {
    const id = row.id as string;
    const title = row.title as string;
    const origin = (row.origin as string) ?? '';
    const parsed = parseOrigin(origin);
    const [prefix, cleanTitle] = splitTitle(title, parsed?.project ?? collection);
    const slug = parsed?.project ?? slugify(prefix);
    const name = parsed ? prefix : prefix || meta.label;
    const href = `/s/${id}/`;
    const item = {
      id,
      title: cleanTitle,
      href,
      updatedAgo: ago((row.updated_at as Date).toISOString()),
    };
    let group = grouped.get(slug);
    if (!group) {
      group = {
        slug,
        name,
        summary: summaryOf((row.head as string) ?? '', 180),
        count: 0,
        href,
        items: [],
      };
      grouped.set(slug, group);
    }
    group.count += 1;
    if (group.items.length < 8) group.items.push(item);
  }
  const groups = [...grouped.values()].sort((a, b) =>
    a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }),
  );
  return { meta, groups };
}

export async function sourceDocument(sourceId: string): Promise<SourceDoc | null> {
  const { principal, names } = await ensureReadableSiteCollections();
  if (!names.length) return null;
  const r = await pool.query(
    `SELECT s.id, c.name AS collection, s.title, s.origin, s.updated_at,
            ${RECORD_COLUMNS}, sc.pages
     FROM source s
     JOIN collection c ON c.id=s.collection_id AND c.name=ANY($2::text[]) AND c.deleted_at IS NULL
     JOIN "grant" g ON g.collection_id=c.id AND g.principal_id=$1
     JOIN source_content sc ON sc.source_id=s.id AND sc.version=s.current_version
     WHERE s.id=$3 AND s.deleted_at IS NULL`,
    [principal.id, names, sourceId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const col = row.collection as string;
  const info = collectionInfo(col);
  const updatedAt = (row.updated_at as Date).toISOString();
  const text = ((row.pages as { text: string }[]) ?? []).map((x) => x.text).join('\n\n');
  const key = (row.external_key as string | null) ?? null;
  const scope = (row.record_scope as string | null) ?? null;
  return {
    sourceId: row.id as string,
    collection: col,
    collectionLabel: info.label,
    collectionHref: collectionHref(col),
    title: row.title as string,
    origin: (row.origin as string | null) ?? null,
    updatedAt,
    updatedAgo: ago(updatedAt),
    text,
    record:
      key && scope
        ? {
            key,
            scope,
            status: (row.record_status as string) ?? 'active',
            effectiveDate: (row.record_effective_date as string | null) ?? null,
            sourceUrl: (row.record_source_url as string | null) ?? null,
            supersededBy: (row.record_superseded_by as string | null) ?? null,
          }
        : null,
  };
}

export async function decisionsBrowse(scopeFilter: string, includeSuperseded: boolean) {
  const { principal, names } = await ensureReadableSiteCollections();
  if (!names.includes('org-knowledge')) {
    return { activeCount: 0, supersededCount: 0, items: [] };
  }
  const [counts, listed] = await Promise.all([
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE s.record_status = 'active')::int AS active,
              COUNT(*) FILTER (WHERE s.record_status = 'superseded')::int AS superseded
       FROM source s
       JOIN collection c ON c.id=s.collection_id AND c.name='org-knowledge' AND c.deleted_at IS NULL
       WHERE s.deleted_at IS NULL AND s.external_key IS NOT NULL AND s.record_scope IS NOT NULL`,
    ),
    listRecords(principal, 'org-knowledge', {
      status: includeSuperseded ? 'all' : 'active',
      limit: 100,
    }),
  ]);
  const items = listed.records
    .filter((item) => {
      const s = item.record.scope ?? '';
      if (scopeFilter === 'all') return true;
      if (scopeFilter === 'product') return s.startsWith('product:');
      if (scopeFilter === 'agent') return s.startsWith('agent:');
      return s === scopeFilter;
    })
    .map((item) => ({
      sourceId: item.source_id,
      href: `/s/${item.source_id}/`,
      key: item.record.key,
      title: item.title,
      scope: item.record.scope ?? 'org',
      status: item.record.status,
      effectiveDate: item.record.effective_date,
      supersededBy: item.record.superseded_by,
      updatedAgo: ago(item.updated_at),
    }));
  return {
    activeCount: Number(counts.rows[0]?.active ?? 0),
    supersededCount: Number(counts.rows[0]?.superseded ?? 0),
    items,
  };
}
