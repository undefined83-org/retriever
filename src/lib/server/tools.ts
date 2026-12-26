import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/server';
import { collectionAccess, rateLimit, type Principal } from './auth';
import {
  deleteSource,
  getJob,
  getSource,
  ingest,
  listCollections,
  listSources,
  queueSource,
} from './lifecycle';
import { fetchCitation, search } from './search';
import { describe, recordUsage } from './usage';
import { parseDocument } from './parser';
import { errorBody, ServiceError } from './errors';
import { LIMITS } from './config';
import { resolvePublic } from './url';
import { RECORD_SCOPE } from './records';
import { recordToolDefinitions } from './record-tools';
import {
  define,
  errorSchema,
  externalKey,
  freshness,
  integer,
  jobId,
  locator,
  name,
  nullable,
  receipt,
  sourceId,
  str as string,
  trust,
} from './tool-helpers';
import { MAX_REFRESH_INTERVAL_SECONDS, MIN_REFRESH_INTERVAL_SECONDS } from './url-refresh';
export { errorSchema };
export const definitions = {
  list_collections: define(
    'List only granted collections, with role and live source count; with projects: true also the repositories indexed in each.',
    z.object({
      projects: z
        .boolean()
        .optional()
        .describe(
          'Also list indexed_projects, the repositories with live pages in each collection.',
        ),
    }),
    z.object({
      collections: z.array(
        z.object({
          collection: string,
          description: string,
          role: z.enum(['read', 'write']),
          source_count: integer,
          updated_at: nullable,
          indexed_projects: z
            .array(z.object({ project: string, source_count: integer }))
            .optional()
            .describe(
              'Only with projects: true. Repositories with live pages here, for the search project filter.',
            ),
        }),
      ),
    }),
    async (p, i) => ({ collections: await listCollections(p, i.projects === true) }),
  ),
  ingest_text: define(
    'Queue text or Markdown ingestion. Same identity and content is deduplicated.',
    z.object({
      collection: name,
      title: name,
      text: string.min(1).max(LIMITS.text),
      format: z.enum(['text', 'markdown']),
      external_key: externalKey,
      origin: string.max(2048).optional(),
    }),
    receipt,
    async (p, i) => {
      await collectionAccess(p, i.collection, true);
      const parsed = await parseDocument(
        Buffer.from(i.text),
        i.format === 'markdown' ? 'text/markdown' : 'text/plain',
      );
      return ingest(p, { ...i, kind: i.format, origin: i.origin ?? i.title }, parsed);
    },
    true,
  ),
  ingest_url: define(
    'Queue one public HTTP(S) URL; no crawling. Deduplication runs after fetch. Optional ' +
      'refresh_interval_seconds schedules automatic ETag/If-Modified-Since refreshes. ' +
      'Firewall-rejected pages fail with content_blocked.',
    z.object({
      collection: name,
      url: string.url().max(2048),
      external_key: externalKey,
      refresh_interval_seconds: integer
        .min(MIN_REFRESH_INTERVAL_SECONDS)
        .max(MAX_REFRESH_INTERVAL_SECONDS)
        .nullable()
        .optional()
        .describe(
          'Optional scheduled refresh interval in seconds (3600 to 2592000). Pass null to disable.',
        ),
    }),
    receipt,
    async (p, i) => {
      await collectionAccess(p, i.collection, true);
      await resolvePublic(new URL(i.url));
      return ingest(p, {
        collection: i.collection,
        title: i.url,
        origin: i.url,
        external_key: i.external_key,
        refresh_interval_seconds: i.refresh_interval_seconds,
        kind: 'url',
      });
    },
    true,
  ),
  ingest_file: define(
    'Queue PDF, Markdown or text. PDF extraction preserves pages; scanned PDFs require OCR elsewhere.',
    z.object({
      collection: name,
      filename: name,
      content_base64: string.max(Math.ceil(LIMITS.upload / 3) * 4),
      media_type: z.enum(['application/pdf', 'text/markdown', 'text/plain']),
      external_key: externalKey,
    }),
    receipt,
    async (p, i) => {
      await collectionAccess(p, i.collection, true);
      if (
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(i.content_base64)
      )
        throw new ServiceError('invalid_input', 'Invalid base64 file content');
      const parsed = await parseDocument(Buffer.from(i.content_base64, 'base64'), i.media_type);
      return ingest(
        p,
        {
          collection: i.collection,
          title: i.filename,
          origin: i.filename,
          external_key: i.external_key,
          kind: parsed.format,
        },
        parsed,
      );
    },
    true,
  ),
  get_job: define(
    'Read a job only when its collection is readable.',
    z.object({ job_id: jobId }),
    z.object({
      job_id: jobId,
      source_id: sourceId,
      kind: z.enum(['ingest', 'refresh', 'reindex', 'delete']),
      status: z.enum(['queued', 'running', 'succeeded', 'failed']),
      attempts: integer,
      deduplicated: z.boolean(),
      error: z.object({ code: string, message: string, retryable: z.boolean() }).nullable(),
      created_at: string,
      finished_at: nullable,
    }),
    async (p, i) => getJob(p, i.job_id),
  ),
  get_source: define(
    'Read source metadata and version provenance, including tombstone status.',
    z.object({ source_id: sourceId }),
    z.object({
      source_id: sourceId,
      collection: string,
      title: string,
      kind: string,
      origin: string,
      external_key: nullable,
      current_version: integer,
      versions: z.array(
        z.object({
          version: integer,
          content_sha256: string,
          bytes: integer,
          fetched_at: string,
          parser: string,
          parser_version: string,
          chunker_version: string,
          embedding_model: string,
          embedding_version: string,
          status: z.enum(['pending', 'ready', 'failed']),
        }),
      ),
      chunk_count: integer,
      deleted: z.boolean(),
      updated_at: string,
      refresh: z
        .object({
          interval_seconds: integer.nullable(),
          next_refresh_at: nullable,
          last_refresh_at: nullable,
          consecutive_failures: integer,
          last_error: nullable,
        })
        .optional(),
    }),
    async (p, i) => getSource(p, i.source_id),
  ),
  list_sources: define(
    'List source metadata in a granted collection, including tombstones. Opaque forward cursor.',
    z.object({
      collection: name,
      cursor: sourceId.optional(),
      limit: integer.min(1).max(100).default(25),
    }),
    z.object({
      sources: z.array(
        z.object({
          source_id: sourceId,
          title: string,
          kind: string,
          origin: string,
          current_version: integer,
          deleted: z.boolean(),
          updated_at: string,
        }),
      ),
      next_cursor: nullable,
    }),
    async (p, i) => listSources(p, i.collection, i.cursor, i.limit),
  ),
  search: define(
    'Retrieve bounded passages from ready current versions. Hybrid RRF combines keyword and semantic evidence. ' +
    'Without top_k the result count adapts to the scores (up to 12, at most 2 chunks per page) and omitted_count says how many were left out. ' +
    'Confidence uses keyword and similarity evidence, including ColBERT when reranking succeeds. ' +
    'Check each hit. Passages with low_confidence=true are inspection leads and cannot support a citation. ' +
    'no_match=true means the returned results list is empty. Report insufficient evidence and never fabricate citations.',
    z.object({
      query: string.trim().min(1).max(8000),
      collections: z.array(name).max(100).optional(),
      project: string
        .trim()
        .min(1)
        .max(300)
        .optional()
        .describe(
          'Only pages from this repository, as group/repo (e.g. undefined83-org/paste). If none is indexed, no_match is true and unindexed_project names it.',
        ),
      top_k: integer
        .min(1)
        .max(LIMITS.maxTopK)
        .optional()
        .describe(
          'Omit for the adaptive count (up to 12 chunks, at least 3 when enough pass, at most 2 per page).',
        ),
      scopes: z
        .array(string.regex(RECORD_SCOPE))
        .min(1)
        .max(20)
        .optional()
        .describe(
          'Only records with one of these scopes: org, product:<name> or agent:<slug> ' +
            '(e.g. ["org","product:paste"] in org-knowledge). Omit to search across all scopes.',
        ),
      include_superseded: z
        .boolean()
        .optional()
        .describe('Also return records marked superseded, which search leaves out by default.'),
      mode: z.enum(['hybrid', 'semantic', 'keyword']).default('hybrid'),
      min_score: z.number().nonnegative().optional(),
      rerank: z
        .boolean()
        .optional()
        .describe(
          'On unless false: reorder the 20 best chunks (at most 2 per page) by late interaction (better top hits, about 60 ms). Without top_k the same chunks come back, reordered.',
        ),
    }),
    z.object({
      ...trust,
      results: z.array(
        z.object({
          citation_id: string,
          source_id: sourceId,
          version: integer,
          title: string,
          origin: string,
          locator,
          score: z.number(),
          scores: z.object({
            semantic: z.number().nullable(),
            keyword: z.number(),
            fused: z.number(),
            rerank: z
              .number()
              .nullable()
              .optional()
              .describe(
                'Late-interaction relevance (MaxSim, about 1 at most, higher is better) unless rerank is false; null for a chunk outside the up to 20 best-ranked ones it scored (at most 2 per page), and for all when it did not run (index.reranker null).',
              ),
          }),
          passage: string,
          truncated: z.boolean(),
          low_confidence: z
            .boolean()
            .describe('True for inspection leads that cannot support a citation.'),
          ...freshness,
          record: z
            .object({
              key: string,
              scope: nullable,
              effective_date: nullable,
              source_url: nullable,
              status: z.enum(['active', 'superseded']),
              superseded_by: nullable,
            })
            .nullable()
            .optional()
            .describe(
              'Record metadata for keyed record hits (such as org-knowledge), or null when scopes or ' +
                'include_superseded is passed for a non-record page. Prefer the newest effective_date when two active records disagree.',
            ),
        }),
      ),
      no_match: z
        .boolean()
        .describe('True if and only if results is empty; does not measure confidence.'),
      low_confidence: z
        .boolean()
        .describe(
          'True when the result list is nonempty and every hit is flagged. Cite only hits whose own low_confidence is false.',
        ),
      omitted_count: integer.describe('Ranked chunks a larger top_k (at most 50) would return.'),
      unindexed_project: nullable
        .optional()
        .describe(
          'Only with project: the project when no page of that repository is indexed in the searched collections (absent, not unanswered), else null.',
        ),
      note: nullable.describe(
        'Says how many chunks were omitted and how to see them, or that the project is not indexed.',
      ),
      searched_collections: z.array(string),
      index: z.object({
        embedding_model: string,
        embedding_version: string,
        chunker_version: string,
        semantic_floor: z.number(),
        reranker: nullable.describe(
          'Late-interaction model when the rerank ran; null when rerank is false or it could not run.',
        ),
      }),
    }),
    search,
  ),
  fetch: define(
    'Fetch a current citation with bounded context in its page. Obsolete/deleted citations return stale_citation; never old text.',
    z.object({
      citation_id: string.max(200),
      context_chars: integer.min(0).max(LIMITS.context).default(0),
    }),
    z.object({
      ...trust,
      citation_id: string,
      source_id: sourceId,
      version: integer,
      title: string,
      origin: string,
      collection: string,
      passage: string,
      truncated: z.boolean(),
      locator,
      ...freshness,
    }),
    async (p, i) => fetchCitation(p, i.citation_id, i.context_chars),
  ),
  refresh_source: define(
    'Queue refetch of a URL with conditional ETag/If-Modified-Since checks. ' +
      'Optionally update or clear refresh_interval_seconds.',
    z.object({
      source_id: sourceId,
      refresh_interval_seconds: integer
        .min(MIN_REFRESH_INTERVAL_SECONDS)
        .max(MAX_REFRESH_INTERVAL_SECONDS)
        .nullable()
        .optional()
        .describe(
          'Optional scheduled refresh interval in seconds (3600 to 2592000). Pass null to disable.',
        ),
    }),
    receipt,
    async (p, i) => queueSource(p, i.source_id, 'refresh', i.refresh_interval_seconds),
    true,
  ),
  ...recordToolDefinitions,
  reindex_source: define(
    'Queue re-chunking and embedding from stored extracted text; no refetch. Produces a fresh version.',
    z.object({ source_id: sourceId }),
    receipt,
    async (p, i) => queueSource(p, i.source_id, 'reindex'),
    true,
  ),
  delete_source: define(
    'Tombstone a source and atomically purge all chunks and stored version content. Retain non-content audit metadata only. Requires write access.',
    z.object({ source_id: sourceId }),
    z.object({ source_id: sourceId, deleted: z.literal(true) }),
    async (p, i) => deleteSource(p, i.source_id),
    true,
  ),
};
export type ToolName = keyof typeof definitions;
// Runtime dispatch shares exactly the schemas used by MCP and generated docs.
export async function invoke(name: ToolName, principal: Principal, input: unknown, limited = true) {
  const def = definitions[name];
  const started = performance.now();
  const usage = (ok: boolean, result: unknown, error_code: string | null = null) =>
    recordUsage({
      ...describe(name, input, result),
      principal: principal.name,
      surface: 'mcp',
      ok,
      error_code,
      latency_ms: performance.now() - started,
    });
  try {
    if (limited) await rateLimit(principal, def.mutation);
    const parsed = def.input.safeParse(input);
    if (!parsed.success)
      throw new ServiceError(
        'invalid_input',
        parsed.error.issues.map(describeIssue).join('; '),
      );
    const result = await (def.run as (p: Principal, input: unknown) => Promise<unknown>)(
      principal,
      parsed.data,
    );
    usage(true, result);
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(result) }],
      structuredContent: result as Record<string, unknown>,
    };
  } catch (e) {
    const error = errorBody(e);
    usage(false, null, error.code);
    return {
      isError: true,
      content: [{ type: 'text' as const, text: JSON.stringify(error) }],
      structuredContent: error,
    };
  }
}
function describeIssue(issue: z.core.$ZodIssue): string {
  if (issue.code === 'unrecognized_keys') return issue.message;
  return `${issue.path.join('.')}: ${issue.message}`;
}
export function createServer(principal: Principal) {
  const server = new McpServer({ name: 'retriever', version: '1.0.0' });
  for (const [key, def] of Object.entries(definitions)) {
    server.registerTool(
      key,
      {
        description: def.description,
        inputSchema: def.input,
        outputSchema: def.output,
        annotations: {
          readOnlyHint: !def.mutation,
          destructiveHint: key === 'delete_source',
          openWorldHint: key === 'ingest_url' || key === 'refresh_source',
        },
      },
      async (input: unknown) => invoke(key as ToolName, principal, input),
    );
  }
  return server;
}
