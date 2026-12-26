import { beforeAll, describe, expect, it } from 'vitest';
import { requireTestDatabase } from './database';
import { COPY } from '../src/lib/site/messages';

const database = requireTestDatabase();
const { collectionHref, collectionInfo } = await import('../src/lib/server/knowledge-site');
const { formatCadence } = await import('../src/lib/server/ops-site');

describe('knowledge site helpers (watchdog#40)', () => {
  it('maps collection ids to friendly labels and routes', () => {
    expect(collectionHref('product-docs')).toBe('/c/product-docs');
    expect(collectionHref('org-knowledge')).toBe('/decisions');
    expect(collectionInfo('infra-runbooks')).toMatchObject({
      label: 'Infra Runbooks',
      short: 'Runbooks',
    });
    expect(collectionInfo('custom-col').label).toBe('custom-col');
  });

  it('formats scheduled URL refresh cadences cleanly', () => {
    expect(formatCadence(86400)).toBe('every 1 d');
    expect(formatCadence(259200)).toBe('every 3 d');
    expect(formatCadence(3600)).toBe('every 1 h');
    expect(formatCadence(21600)).toBe('every 6 h');
    expect(formatCadence(5400)).toBe('every 90 m');
  });

  it('defines non-empty UI copy strings for all shell and ops labels', () => {
    for (const [k, v] of Object.entries(COPY)) {
      expect(v.trim().length, k).toBeGreaterThan(0);
    }
  });
});

const dbSuite = database ? describe.sequential : describe.skip;

dbSuite('knowledge site Postgres read models (watchdog#40)', () => {
  beforeAll(async () => {
    const { migrate } = await import('../src/lib/server/migrations');
    const { installJobs } = await import('../src/lib/server/jobs');
    await migrate();
    await installJobs();
  });

  it('summarizes collections, decisions, quality, and scheduled URLs via sitePrincipal', async () => {
    const { pool } = await import('../src/lib/server/db');
    const { SITE_PRINCIPAL, resetSitePrincipal, resetCatalogue } = await import(
      '../src/lib/server/docs-site'
    );
    const {
      browseCollection,
      decisionsBrowse,
      featuredKnowledge,
      siteOverview,
      sourceDocument,
    } = await import('../src/lib/server/knowledge-site');
    const { searchQualityReport, sourcesAndJobsReport, triggerSiteUrlRefresh } = await import(
      '../src/lib/server/ops-site'
    );

    resetSitePrincipal();
    resetCatalogue();
    await pool.query('TRUNCATE collection, source, job, usage_event CASCADE');
    await pool.query(
      `INSERT INTO principal(name, token_sha256, disabled_at)
       VALUES ($1, encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex'), now())
       ON CONFLICT (name) DO NOTHING`,
      [SITE_PRINCIPAL],
    );
    for (const col of ['product-docs', 'infra-runbooks', 'org-skills', 'org-knowledge']) {
      await pool.query('INSERT INTO collection(name) VALUES($1) ON CONFLICT DO NOTHING', [col]);
    }
    const cols = new Map(
      (await pool.query('SELECT id, name FROM collection')).rows.map((r) => [
        r.name as string,
        r.id as string,
      ]),
    );
    const runbookId = (
      await pool.query(
        `INSERT INTO source(id, collection_id, kind, title, origin, current_version,
                            refresh_interval_seconds, last_refresh_at)
         VALUES('src_test_runbook', $1, 'url', 'Flux Marge Queue', 'https://example.com/marge', 1, 3600, now())
         RETURNING id`,
        [cols.get('infra-runbooks')],
      )
    ).rows[0].id as string;
    await pool.query(
      `INSERT INTO source_version(source_id, version, content_sha256, bytes,
                                  parser, parser_version, chunker_version,
                                  embedding_model, embedding_version, status)
       VALUES($1, 1, 'abc', 32, 'markdown', '1', '1', 'test', '1', 'ready')`,
      [runbookId],
    );
    await pool.query(
      `INSERT INTO source_content(source_id, version, pages, format)
       VALUES($1, 1, '[{"text":"# Flux Marge Queue\\n\\nBatching rules."}]'::jsonb, 'markdown')`,
      [runbookId],
    );
    const decId = (
      await pool.query(
        `INSERT INTO source(id, collection_id, kind, title, origin, current_version,
                            external_key, record_scope, record_effective_date, record_status)
         VALUES('src_test_decision', $1, 'markdown', 'No Fable Models', 'record:no-fable', 1,
                'no-fable', 'org', '2026-12-23', 'active')
         RETURNING id`,
        [cols.get('org-knowledge')],
      )
    ).rows[0].id as string;
    await pool.query(
      `INSERT INTO source_version(source_id, version, content_sha256, bytes,
                                  parser, parser_version, chunker_version,
                                  embedding_model, embedding_version, status)
       VALUES($1, 1, 'def', 44, 'markdown', '1', '1', 'test', '1', 'ready')`,
      [decId],
    );
    await pool.query(
      `INSERT INTO source_content(source_id, version, pages, format)
       VALUES($1, 1, '[{"text":"# No Fable Models\\n\\nStanding operator directive."}]'::jsonb, 'markdown')`,
      [decId],
    );
    await pool.query(
      `INSERT INTO usage_event(principal, surface, tool, ok, latency_ms, collections, query, no_match)
       VALUES('agent-a', 'mcp', 'search', true, 120, ARRAY['product-docs'], 'missing topic', true)`,
    );

    const overview = await siteOverview();
    expect(overview.totalSources).toBe(2);
    expect(overview.weakCount).toBe(1);
    expect(overview.collections.map((c) => c.id)).toEqual([
      'product-docs',
      'infra-runbooks',
      'org-skills',
      'org-knowledge',
    ]);

    const featured = await featuredKnowledge('all', []);
    expect(featured.length).toBe(2);

    const runbooks = await browseCollection('infra-runbooks');
    expect(runbooks?.groups).toHaveLength(1);
    expect(runbooks?.groups[0]?.items[0]?.href).toBe(`/s/${runbookId}/`);

    const doc = await sourceDocument(decId);
    expect(doc?.record?.key).toBe('no-fable');
    expect(doc?.record?.scope).toBe('org');

    const decs = await decisionsBrowse('org', false);
    expect(decs.activeCount).toBe(1);
    expect(decs.items[0]?.key).toBe('no-fable');

    const quality = await searchQualityReport(7);
    expect(quality.totalSearches).toBe(1);
    expect(quality.noMatchCount).toBe(1);
    expect(quality.weakQueries[0]?.query).toBe('missing topic');

    const ops = await sourcesAndJobsReport();
    expect(ops.scheduledUrls).toHaveLength(1);
    expect(ops.scheduledUrls[0]?.status).toBe('ok');

    const queued = await triggerSiteUrlRefresh(runbookId);
    expect(queued).toBe(true);
    const opsAfter = await sourcesAndJobsReport();
    expect(opsAfter.recentJobs.some((j) => j.kind === 'refresh')).toBe(true);
  });
});
