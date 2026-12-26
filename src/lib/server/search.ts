import type { PoolClient } from 'pg';
import { pool, transaction } from './db';
import { collectionAccess, sourceAccess, type Principal } from './auth';
import { embed, modelName } from './embedder';
import { citation, parseCitation } from './chunker';
import { CHUNKER_VERSION, CONTENT_TRUST, LIMITS, EMBEDDING_VERSION, config } from './config';
import { isLowConfidence } from './confidence';
import { logInternal, notFound, ServiceError } from './errors';
import { adaptiveCut } from './adaptive';
import { rerankHead } from './rerank-head';
import { normalizeProject, projectSql } from './project';
import { RECORD_COLUMNS, recordView } from './records';
import { RERANK, RERANK_MODEL, lateScore, queryVectors, tokenVersion } from './reranker';
import { embedV4, rerankModel, rerankV4, V4_DIMENSIONS } from './openrouter';
import { v4Backend, v4Index, v4Sql, v4Thresholds } from './search-v4';
export function rrf(legs: string[][], k = 60) {
  const scores = new Map<string, number>();
  for (const leg of legs)
    leg.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1)));
  return scores;
}
export type SearchInput = {
  query: string;
  collections?: string[];
  top_k?: number;
  mode?: 'hybrid' | 'semantic' | 'keyword';
  min_score?: number;
  /** Reorder the best RERANK.candidates chunks by late interaction (reranker.ts); default on. */
  rerank?: boolean;
  /** Only sources from this repository (`group/repo`), see project.ts. */
  project?: string;
  /** Only records with one of these scopes (records.ts, retriever#34). */
  scopes?: string[];
  /** Also return superseded records; by default search leaves them out. */
  include_superseded?: boolean;
  /** Internal (docs site): filter out low-confidence hits before applying the result count. */
  confident_only?: boolean;
};
// Keyword leg (#32): chunks holding every query word. In keyword mode only, when no chunk does, chunks
// holding any word, ranked on that match. Hybrid keeps all-words only, since any-word legs cut hybrid "found"
// 96.7% -> 84.4% (always on, 13 Dec) and 95.3% -> 85.8% (as this fallback, 18 Dec); see eval/golden.
const keywordRank = (r: Record<string, unknown>) =>
  Number(r.keyword_weighted) || Number(r.keyword_any);
export const SEARCH_SQL = `WITH visible AS NOT MATERIALIZED (
 SELECT ch.*,s.title,s.origin,s.updated_at AS source_updated_at,v.fetched_at,${RECORD_COLUMNS},
  1-(ch.embedding <=> $2::vector) AS semantic,
  ts_rank_cd(ch.tsv,websearch_to_tsquery('english',$3)) AS keyword,
  ts_rank_cd(l.tsv_weighted,websearch_to_tsquery('english',$3)) AS keyword_weighted,
  ts_rank_cd(l.tsv_weighted,NULLIF(replace(plainto_tsquery('english',$3)::text,' & ',' | '),'')::tsquery) AS keyword_any,
  l.tsv_weighted
 FROM chunk ch JOIN source s ON s.id=ch.source_id AND ch.version=s.current_version
 JOIN chunk_lexeme l ON l.chunk_id=ch.id
 JOIN source_version v ON v.source_id=s.id AND v.version=s.current_version
 JOIN "grant" g ON g.collection_id=s.collection_id AND g.principal_id=$5
 WHERE s.collection_id=ANY($1::uuid[]) AND s.deleted_at IS NULL AND v.status='ready' AND v.embedding_model=$4 AND v.embedding_version=$7
  AND ($8::text IS NULL OR ${projectSql('s.origin')}=$8)
  AND ($9::boolean OR s.record_status='active') AND ($10::text[] IS NULL OR s.record_scope=ANY($10::text[]))
 ), semantic AS (SELECT * FROM visible ORDER BY embedding <=> $2::vector LIMIT 50),
 keyword_all AS (SELECT * FROM visible WHERE tsv_weighted @@ websearch_to_tsquery('english',$3) ORDER BY keyword_weighted DESC,id LIMIT 50),
 keyword_any AS (SELECT * FROM visible WHERE $6='keyword' AND NOT EXISTS (SELECT 1 FROM keyword_all)
  AND tsv_weighted @@ NULLIF(replace(plainto_tsquery('english',$3)::text,' & ',' | '),'')::tsquery ORDER BY keyword_any DESC,id LIMIT 50),
 keyword AS (SELECT * FROM keyword_all UNION ALL SELECT * FROM keyword_any)
 SELECT 'semantic' AS leg,* FROM semantic WHERE $6<>'keyword' UNION ALL SELECT 'keyword' AS leg,* FROM keyword WHERE $6<>'semantic'`;
// Internal diagnostics seam, never exposed by HTTP/MCP. Observers see query shape,
// counts and the same transaction, so regressions can prove the service's ANN leg.
export type SearchProbe = {
  beforeScan?: (db: PoolClient) => Promise<void>;
  afterScan?: (
    event: {
      path: 'iterative' | 'exact' | 'small-exact';
      candidates: number;
      sql: string;
      args: unknown[];
    },
    db: PoolClient,
  ) => Promise<void>;
};
export async function search(principal: Principal, input: SearchInput, probe: SearchProbe = {}) {
  const mode = input.mode ?? 'hybrid';
  const collections = input.collections
    ? await Promise.all(
        [...new Set(input.collections)].map((name) => collectionAccess(principal, name)),
      )
    : (
        await pool.query(
          `SELECT c.* FROM collection c JOIN "grant" g ON c.id=g.collection_id
           WHERE g.principal_id=$1 AND c.deleted_at IS NULL ORDER BY c.name`,
          [principal.id],
        )
      ).rows;
  const names = collections.map((c) => c.name as string),
    ids = collections.map((c) => c.id);
  let project: string | null = null;
  if (input.project !== undefined) {
    project = normalizeProject(input.project);
    if (!project)
      throw new ServiceError('invalid_input', 'project must name a repository (e.g. group/repo)');
  }
  const scopes = input.scopes?.length ? [...new Set(input.scopes)] : null;
  const includeSuperseded = input.include_superseded === true;
  // Record hits (e.g. org-knowledge) always carry record metadata since the schema shipped in !69
  // (18 Dec 2026). Non-record hits include record: null only when a record filter was passed.
  const withRecord = input.scopes !== undefined || input.include_superseded !== undefined;
  // A project with no live page in the searched collections answers no_match without a scan,
  // and says so, so an agent can tell "not indexed" from "not written down" (retriever#25).
  const unindexed =
    project !== null &&
    !(
      await pool.query(
        `SELECT 1 FROM source s WHERE s.collection_id=ANY($1::uuid[]) AND s.deleted_at IS NULL AND ${projectSql('s.origin')}=$2 LIMIT 1`,
        [ids, project],
      )
    ).rowCount;
  // Use Voyage 4 while the tier and vector coverage allow it. The first fallback request that
  // needs local inference pays the ONNX load cost. Concurrent requests share each model's load.
  let tier = await v4Backend();
  let vector: number[] | null = null;
  if (tier && mode !== 'keyword' && !unindexed) {
    try {
      [vector] = await embedV4([input.query], 'query', tier);
    } catch (error) {
      logInternal(error, 'v4_query_embed');
      tier = null;
    }
  }
  vector ??=
    mode === 'keyword' || unindexed
      ? new Array(tier ? V4_DIMENSIONS : 384).fill(0)
      : await embed(input.query, true);
  const v4 = tier ? v4Index(tier) : null;
  // Both legs see one SQL snapshot. Every result is current, ready, undeleted,
  // granted and embedded with the active model. Lexical scores remain available
  // in semantic mode to measure no-match without inventing nearest-neighbor evidence.
  const rows = await transaction(async (db) => {
    if (unindexed) return [];
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // pgvector >=0.8: https://github.com/pgvector/pgvector#iterative-index-scans
    await db.query('SET LOCAL hnsw.iterative_scan = strict_order');
    await db.query('SET LOCAL hnsw.ef_search = 200');
    await db.query('SET LOCAL hnsw.max_scan_tuples = 200000');
    await db.query('SET LOCAL hnsw.scan_mem_multiplier = 4');
    const args = [
      ids,
      JSON.stringify(vector),
      input.query,
      v4?.model ?? modelName(),
      principal.id,
      mode,
      v4?.version ?? EMBEDDING_VERSION,
      project,
      includeSuperseded,
      scopes,
    ];
    // Count at most 50 indexed, visible chunks. Avoid traversing a large foreign
    // ANN graph for a tiny corpus, where exact pre-filtering is cheaper.
    const small =
      mode !== 'keyword' &&
      (
        await db.query(
          (v4
            ? (q: string) => v4Sql(q, '$3', '$4')
            : (q: string) => q)(`SELECT count(*)::int AS n FROM (
      SELECT ch.id FROM chunk ch JOIN source s ON s.id=ch.source_id AND ch.version=s.current_version
      JOIN source_version v ON v.source_id=s.id AND v.version=s.current_version
      JOIN "grant" g ON g.collection_id=s.collection_id AND g.principal_id=$2
      WHERE s.collection_id=ANY($1::uuid[]) AND s.deleted_at IS NULL AND v.status='ready'
        AND v.embedding_model=$3 AND v.embedding_version=$4
        AND ($5::text IS NULL OR ${projectSql('s.origin')}=$5)
        AND ($6::boolean OR s.record_status='active') AND ($7::text[] IS NULL OR s.record_scope=ANY($7::text[])) LIMIT 50) visible`),
          [
            ids,
            principal.id,
            v4?.model ?? modelName(),
            v4?.version ?? EMBEDDING_VERSION,
            project,
            includeSuperseded,
            scopes,
          ],
        )
      ).rows[0].n < 50;
    await probe.beforeScan?.(db);
    const iterativeSql = v4 ? v4Sql(SEARCH_SQL, '$4', '$7') : SEARCH_SQL;
    const exactSql = iterativeSql.replace('AS NOT MATERIALIZED', 'AS MATERIALIZED');
    const sql = small ? exactSql : iterativeSql;
    let result = (await db.query(sql, args)).rows;
    const candidates = result.filter((r) => r.leg === 'semantic').length;
    await probe.afterScan?.(
      { path: small ? 'small-exact' : 'iterative', candidates, sql, args },
      db,
    );
    // Finite ANN budgets cannot guarantee 50 matches for arbitrarily tiny tenants.
    // Exact pre-filtered fallback keeps candidate count independent of foreign density.
    if (mode !== 'keyword' && !small && candidates < 50) {
      result = (await db.query(exactSql, args)).rows;
      await probe.afterScan?.(
        {
          path: 'exact',
          candidates: result.filter((r) => r.leg === 'semantic').length,
          sql: exactSql,
          args,
        },
        db,
      );
    }
    return result;
  });
  const semantic = rows.filter((r) => r.leg === 'semantic'),
    keyword = rows.filter((r) => r.leg === 'keyword');
  const key = (r: Record<string, unknown>) => `${r.source_id}@${r.version}:${r.ordinal}`;
  const fused = rrf([semantic.map(key), keyword.map(key)]);
  const unique = [...new Map(rows.map((r) => [key(r), r])).values()];
  const settings = tier ? v4Thresholds() : config();
  const ranked = unique
    .filter((r) => mode !== 'keyword' || keywordRank(r) > 0)
    .map((r) => ({
      r,
      score:
        mode === 'hybrid'
          ? fused.get(key(r))!
          : mode === 'semantic'
            ? Number(r.semantic)
            : keywordRank(r),
    }))
    .filter((r) => r.score >= (input.min_score ?? 0))
    .sort((a, b) => b.score - a.score || Number(a.r.id) - Number(b.r.id));
  // Rerank reorders the best candidates only; the adaptive response keeps exactly the chunks the
  // cosine cut chose (filling the cut's count from a rerank order lost answers it had kept).
  // The head's new order is RRF of its hybrid order and its MaxSim order: MaxSim alone won more
  // top answers but pushed 5% of them out of the top 5 on the golden set.
  const wantRerank = input.rerank ?? true;
  const rerank = new Map<string, number>();
  let order = ranked;
  let reranked = false;
  if (wantRerank && ranked.length > 0) {
    // The head comes from the same per-page pool the adaptive cut keeps from (#32 P1.5), so every
    // chunk a default response keeps is scored; it does not depend on top_k, so a smaller top_k stays
    // a prefix of a larger one. Golden set offline, 20 per-page against the 10 best:
    // R@1 72.5% -> 74.4%, MRR 0.823 -> 0.834, kept chunks scored 84% -> 100%.
    const head = rerankHead(ranked, (x) => `${x.r.source_id}:${x.r.page ?? ''}`, RERANK.candidates);
    const inHead = new Set(head);
    const reorder = (scores: number[]) => {
      head.forEach((x, i) => rerank.set(key(x.r), scores[i]));
      const byScore = head
        .map((x, i) => ({ x, s: scores[i], i }))
        .sort((a, b) => b.s - a.s || a.i - b.i)
        .map((y) => key(y.x.r));
      const f = rrf([head.map((x) => key(x.r)), byScore]);
      order = [
        ...head
          .map((x, i) => ({ x, f: f.get(key(x.r))!, i }))
          .sort((a, b) => b.f - a.f || a.i - b.i)
          .map((y) => y.x),
        ...ranked.filter((x) => !inHead.has(x)),
      ];
      reranked = true;
    };
    try {
      if (tier)
        reorder(
          await rerankV4(
            input.query,
            head.map((x) => String(x.r.text)),
            tier,
          ),
        );
      else {
        const stored = new Map<string, Buffer>(
          (
            await pool.query(
              'SELECT chunk_id::text AS id, vectors FROM chunk_tokens WHERE chunk_id=ANY($1::bigint[]) AND version=$2',
              [head.map((x) => String(x.r.id)), tokenVersion()],
            )
          ).rows.map((t) => [t.id as string, t.vectors as Buffer]),
        );
        // A chunk the worker has not backfilled yet: keep the hybrid order rather than rank a part.
        if (head.every((x) => stored.has(String(x.r.id)))) {
          const q = await queryVectors(input.query);
          reorder(head.map((x) => lateScore(q, stored.get(String(x.r.id))!)));
        }
      }
    } catch (error) {
      // Rerank failure serves the original order and uses the confidence fallback.
      logInternal(error, 'rerank');
      rerank.clear();
    }
  }
  // The weighted index ranks the keyword leg. Confidence uses the chunk text's own keyword score.
  const scoresOf = (r: Record<string, unknown>) => ({
    semantic: mode === 'keyword' ? null : Number(r.semantic),
    keyword: Number(r.keyword),
    rerank: rerank.get(key(r)) ?? null,
    partial: mode === 'keyword' && !(Number(r.keyword_weighted) > 0),
  });
  const below = (r: Record<string, unknown>) => isLowConfidence(scoresOf(r), reranked, settings);
  if (input.confident_only) order = order.filter(({ r }) => !below(r));
  let scored: typeof ranked, omitted: number;
  if (input.top_k === undefined) {
    // The cut uses the original ranking and cosine (keyword mode uses its own rank score).
    const candidates = input.confident_only ? ranked.filter(({ r }) => !below(r)) : ranked;
    const cut = adaptiveCut(
      candidates.map((x) => ({
        key: `${x.r.source_id}:${x.r.page ?? ''}`,
        score: mode === 'keyword' ? x.score : Number(x.r.semantic),
        item: x,
      })),
    );
    // Rerank reorders the chunks the cut kept and never swaps one out: filling the count from the
    // rerank order dropped answers the cut had kept (golden set: 97.2% found against 98.6%).
    const kept = new Set(cut.kept.map((x) => x.item));
    scored = reranked ? order.filter((x) => kept.has(x)) : [...kept];
    omitted = cut.omitted;
  } else {
    scored = order.slice(0, input.top_k);
    omitted = Math.min(order.length, LIMITS.maxTopK) - scored.length;
  }
  const limitLeads =
    scored.length > 0 &&
    (scored.every(({ r }) => below(r)) ||
      (mode !== 'keyword' && scored.every(({ r }) => Number(r.semantic) < settings.SEMANTIC_FLOOR)));
  if (limitLeads && scored.length > 3) {
    omitted += scored.length - 3;
    scored = scored.slice(0, 3);
  }
  const results = scored.map(({ r, score }) => {
    const scores = scoresOf(r);
    return {
      citation_id: citation(r.source_id, r.version, r.ordinal),
      source_id: r.source_id,
      version: r.version,
      title: r.title,
      origin: r.origin,
      locator: {
        page: r.page,
        section: r.heading_path,
        char_start: r.char_start,
        char_end: r.char_end,
      },
      score,
      scores: {
        semantic: scores.semantic,
        keyword: scores.keyword,
        fused: fused.get(key(r)) ?? 0,
        ...(wantRerank ? { rerank: scores.rerank } : {}),
      },
      passage: r.text.slice(0, LIMITS.passage),
      truncated: r.text.length > LIMITS.passage,
      low_confidence: isLowConfidence(scores, reranked, settings),
      fetched_at: r.fetched_at.toISOString(),
      source_updated_at: r.source_updated_at.toISOString(),
      ...(r.external_key && r.record_scope
        ? { record: recordView(r) }
        : withRecord
          ? { record: null }
          : {}),
    };
  });
  return {
    content_trust: CONTENT_TRUST,
    results,
    no_match: results.length === 0,
    low_confidence: results.length > 0 && results.every((r) => r.low_confidence),
    omitted_count: omitted,
    // Only when the caller filtered by project: a client that cached the output schema from before
    // the filter existed rejects any field it does not know (additionalProperties: false).
    ...(project !== null ? { unindexed_project: unindexed ? project : null } : {}),
    note: unindexed
      ? `No page from ${project} is indexed in ${names.join(', ') || 'any granted collection'}; list_collections with projects: true shows indexed_projects.`
      : omitted === 0
        ? null
        : limitLeads
          ? `Chunks omitted: ${omitted}. Search limits this response to three hits.`
          : // With rerank, an omitted chunk may rank above a returned one in the rerank order.
            `${omitted} ${reranked ? '' : 'lower-ranked '}${
              new Intl.PluralRules('en').select(omitted) === 'one' ? 'chunk' : 'chunks'
            } omitted; call search with top_k to see more.`,
    searched_collections: names,
    index: {
      embedding_model: v4?.model ?? modelName(),
      embedding_version: v4?.version ?? EMBEDDING_VERSION,
      chunker_version: CHUNKER_VERSION,
      semantic_floor: settings.SEMANTIC_FLOOR,
      reranker: reranked ? (tier ? rerankModel(tier) : RERANK_MODEL) : null,
    },
  };
}
export async function fetchCitation(principal: Principal, citationId: string, context = 0) {
  const parsed = parseCitation(citationId);
  const s = await sourceAccess(principal, parsed.sourceId);
  if (s.deleted_at || s.current_version !== parsed.version)
    throw new ServiceError('stale_citation', 'Citation is obsolete or source was deleted', false, {
      current_version: s.current_version,
    });
  const r = (
    await pool.query(
      `SELECT ch.*,s.title,s.origin,s.updated_at,v.fetched_at,c.pages
 FROM chunk ch JOIN source s ON s.id=ch.source_id AND s.current_version=ch.version AND s.deleted_at IS NULL
 JOIN source_version v ON v.source_id=ch.source_id AND v.version=ch.version AND v.status='ready'
 JOIN source_content c ON c.source_id=ch.source_id AND c.version=ch.version
 JOIN "grant" g ON g.collection_id=s.collection_id AND g.principal_id=$4
 WHERE ch.source_id=$1 AND ch.version=$2 AND ch.ordinal=$3`,
      [parsed.sourceId, parsed.version, parsed.ordinal, principal.id],
    )
  ).rows[0];
  if (!r) {
    const current = await sourceAccess(principal, parsed.sourceId);
    if (current.deleted_at || current.current_version !== parsed.version)
      throw new ServiceError(
        'stale_citation',
        'Citation is obsolete or source was deleted',
        false,
        { current_version: current.current_version },
      );
    throw notFound();
  }
  const text = r.pages.find((p: { page: number | null }) => p.page === r.page)?.text ?? '';
  const start = Math.max(0, r.char_start - Math.floor(context / 2)),
    end = Math.min(text.length, r.char_end + Math.ceil(context / 2));
  const passage = text.slice(start, Math.min(end, start + LIMITS.passage + LIMITS.context));
  return {
    content_trust: CONTENT_TRUST,
    citation_id: citationId,
    source_id: parsed.sourceId,
    version: parsed.version,
    title: r.title,
    origin: r.origin,
    collection: s.collection,
    passage,
    truncated: passage.length < end - start,
    locator: {
      page: r.page,
      section: r.heading_path,
      char_start: start,
      char_end: start + passage.length,
    },
    fetched_at: r.fetched_at.toISOString(),
    source_updated_at: r.updated_at.toISOString(),
  };
}
