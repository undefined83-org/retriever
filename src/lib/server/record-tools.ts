// MCP tool definitions for keyed knowledge records (upstream-tracker#40).
import { z } from 'zod';
import { LIMITS } from './config';
import {
  RECORD_KEY,
  RECORD_SCOPE,
  getRecord,
  listRecords,
  putRecord,
  supersedeRecord,
} from './records';
import { define, integer, name, nullable, receiptFields, sourceId, str } from './tool-helpers';

const recordKey = str.regex(
  RECORD_KEY,
  'key: 1 to 200 letters, digits or : . _ @ + -, starting with a letter or digit',
);
const recordScope = str.regex(RECORD_SCOPE, 'scope: org, product:<name> or agent:<slug>');
const recordViewSchema = z.object({
  key: str,
  scope: nullable,
  effective_date: nullable,
  source_url: nullable,
  status: z.enum(['active', 'superseded']),
  superseded_by: nullable,
});

export const recordToolDefinitions = {
  get_record: define(
    'Read metadata and status for a keyed record (such as an org-knowledge standing ruling). ' +
      'Requires read access.',
    z.object({
      collection: name,
      key: recordKey,
    }),
    z.object({
      source_id: sourceId,
      current_version: integer,
      record: recordViewSchema,
    }),
    async (p, i) => getRecord(p, i.collection, i.key),
  ),
  list_records: define(
    'List keyed records in a collection, filtered by optional scopes and status (default active). ' +
      'Forward key cursor.',
    z.object({
      collection: name,
      scopes: z
        .array(recordScope)
        .min(1)
        .max(20)
        .optional()
        .describe('Only records with one of these scopes (org, product:<name>, agent:<slug>).'),
      status: z
        .enum(['active', 'superseded', 'all'])
        .default('active')
        .describe('Filter by record status. Defaults to active.'),
      cursor: recordKey.optional().describe('Forward cursor from a previous list_records call.'),
      limit: integer.min(1).max(100).default(25),
    }),
    z.object({
      records: z.array(
        z.object({
          source_id: sourceId,
          title: str,
          current_version: integer,
          updated_at: str,
          record: recordViewSchema,
        }),
      ),
      next_cursor: nullable,
    }),
    async (p, i) =>
      listRecords(p, i.collection, {
        scopes: i.scopes,
        status: i.status,
        cursor: i.cursor,
        limit: i.limit,
      }),
  ),
  upsert_record: define(
    'Create or replace a keyed record with scope, effective date, source URL, and status. ' +
      'Queues ingestion. Requires write access.',
    z.object({
      collection: name,
      key: recordKey,
      title: str.trim().min(1).max(200),
      text: str.min(1).max(LIMITS.text),
      format: z.enum(['markdown', 'text']).default('markdown'),
      scope: recordScope,
      effective_date: z.iso.date(),
      source_url: str.max(2048).url(),
      status: z.enum(['active', 'superseded']).default('active'),
      superseded_by: recordKey.nullable().optional(),
    }),
    z.object({
      ...receiptFields,
      created: z.boolean(),
      record: recordViewSchema,
    }),
    async (p, i) => {
      const { collection, key, ...body } = i;
      const result = await putRecord(p, collection, key, body);
      return { ...result.receipt, created: result.created, record: result.record };
    },
    true,
  ),
  supersede_record: define(
    'Mark an active keyed record as superseded by a newer existing key in the same collection. ' +
      'Requires write access.',
    z.object({
      collection: name,
      key: recordKey,
      superseded_by: recordKey,
    }),
    z.object({
      record: recordViewSchema,
    }),
    async (p, i) => supersedeRecord(p, i.collection, i.key, { superseded_by: i.superseded_by }),
    true,
  ),
};
