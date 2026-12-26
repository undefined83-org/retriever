// Records: sources written by key with scope, effective date, link and status (undefined83-org/retriever#34).
// The `org-knowledge` collection holds standing operator rulings and shared conventions this way, so
// NextAO can replace a ruling by its own id and mark an older one superseded; search leaves superseded
// records out unless asked. Access is the ordinary collection grant: write to change, read to get.
import { z } from 'zod';
import { collectionAccess, type Principal } from './auth';
import type { PoolClient } from 'pg';
import { pool, transaction } from './db';
import { ServiceError } from './errors';
import { LIMITS } from './config';
import { ingestSource, lockSourceKey, type JobReceipt } from './lifecycle';
import { parseDocument } from './parser';
import { log } from './log';

/** Record keys are path segments, so no slash: e.g. `nextao:decision:<cardId>`. */
export const RECORD_KEY = /^[A-Za-z0-9][A-Za-z0-9:._@+-]{0,199}$/;
export const RECORD_SCOPE = /^(?:org|(?:product|agent):[a-z0-9][a-z0-9-]{0,62})$/;
const key = z.string().regex(RECORD_KEY, 'key: 1 to 200 letters, digits or : . _ @ + -, starting with a letter or digit');
const scope = z.string().regex(RECORD_SCOPE, 'scope: org, product:<name> or agent:<slug>');
const isoDate = z.iso.date();
const httpUrl = z
  .string()
  .max(2048)
  .url()
  .refine((u) => /^https?:\/\//i.test(u), 'source_url: http or https');

export const putRecordBody = z
  .object({
    title: z.string().trim().min(1).max(200),
    text: z.string().min(1).max(LIMITS.text),
    format: z.enum(['markdown', 'text']).default('markdown'),
    scope,
    effective_date: isoDate,
    source_url: httpUrl,
    status: z.enum(['active', 'superseded']).default('active'),
    superseded_by: key.nullable().optional(),
  })
  .strict()
  .refine((b) => b.status === 'superseded' || !b.superseded_by, {
    message: 'superseded_by: only with status superseded',
    path: ['superseded_by'],
  });
export const supersedeBody = z.object({ superseded_by: key }).strict();

export type RecordView = {
  key: string;
  scope: string | null;
  effective_date: string | null;
  source_url: string | null;
  status: 'active' | 'superseded';
  superseded_by: string | null;
};
type RecordRow = {
  external_key: string;
  record_scope: string | null;
  record_effective_date: string | null;
  record_source_url: string | null;
  record_status: 'active' | 'superseded';
  record_superseded_by: string | null;
};
// record_effective_date is read as text (::text) so a date never shifts with the server's time zone.
export const RECORD_COLUMNS = `s.external_key,s.record_scope,s.record_effective_date::text AS record_effective_date,
 s.record_source_url,s.record_status,s.record_superseded_by`;
export const recordView = (r: RecordRow): RecordView => ({
  key: r.external_key,
  scope: r.record_scope,
  effective_date: r.record_effective_date,
  source_url: r.record_source_url,
  status: r.record_status,
  superseded_by: r.record_superseded_by,
});

export function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new ServiceError(
      'invalid_input',
      parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; '),
    );
  return parsed.data;
}
function checkKey(value: string) {
  if (!RECORD_KEY.test(value)) throw new ServiceError('invalid_input', 'key: 1 to 200 letters, digits or : . _ @ + -');
  return value;
}
async function findRecord(
  db: Pick<PoolClient, 'query'>,
  collectionId: string,
  recordKey: string,
  lock = false,
): Promise<(RecordRow & { id: string; current_version: number }) | undefined> {
  return (
    await db.query(
      `SELECT s.id,s.current_version,${RECORD_COLUMNS} FROM source s
       WHERE s.collection_id=$1 AND s.external_key=$2 AND s.deleted_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
      [collectionId, recordKey],
    )
  ).rows[0];
}

export async function putRecord(
  principal: Principal,
  collection: string,
  rawKey: string,
  body: unknown,
): Promise<{ created: boolean; receipt: JobReceipt; record: RecordView }> {
  const recordKey = checkKey(rawKey);
  const input = parseBody(putRecordBody, body);
  const target = await collectionAccess(principal, collection, true);
  if (input.superseded_by) {
    if (input.superseded_by === recordKey) throw new ServiceError('invalid_input', 'superseded_by: not the record itself');
    const next = await findRecord(pool, target.id, input.superseded_by);
    if (!next)
      throw new ServiceError('not_found', 'superseded_by names no record in this collection');
    if (next.record_superseded_by === recordKey)
      throw new ServiceError('invalid_input', 'superseded_by: that record is itself superseded by this one');
  }
  const parsed = await parseDocument(
    Buffer.from(input.text),
    input.format === 'markdown' ? 'text/markdown' : 'text/plain',
  );
  const record = {
    scope: input.scope,
    effective_date: input.effective_date,
    source_url: input.source_url,
    status: input.status,
    superseded_by: input.superseded_by ?? null,
  };
  const { receipt, created } = await ingestSource(
    principal,
    { collection, title: input.title, kind: input.format, origin: input.source_url, external_key: recordKey, record },
    parsed,
  );
  log.info({ by: principal.name, collection, key: recordKey, status: record.status, created }, 'record_put');
  return { created, receipt, record: { key: recordKey, ...record } };
}

export async function supersedeRecord(
  principal: Principal,
  collection: string,
  rawKey: string,
  body: unknown,
): Promise<{ record: RecordView }> {
  const recordKey = checkKey(rawKey);
  const { superseded_by } = parseBody(supersedeBody, body);
  if (superseded_by === recordKey) throw new ServiceError('invalid_input', 'superseded_by: not the record itself');
  const record = await transaction(async (db) => {
    const target = await collectionAccess(principal, collection, true, db);
    // Lock both keys in sorted order so concurrent opposite-direction supersedes neither deadlock
    // nor commit a mutual supersession cycle.
    const pair = [recordKey, superseded_by].sort();
    for (const k of pair) await lockSourceKey(db, target.id, k);
    const locked = (
      await db.query<RecordRow & { id: string; current_version: number }>(
        `SELECT s.id,s.current_version,${RECORD_COLUMNS} FROM source s
         WHERE s.collection_id=$1 AND s.external_key=ANY($2::text[]) AND s.deleted_at IS NULL
         ORDER BY s.external_key FOR UPDATE`,
        [target.id, pair],
      )
    ).rows;
    const old = locked.find((r) => r.external_key === recordKey);
    if (!old) throw new ServiceError('not_found', 'No record with that key in this collection');
    const next = locked.find((r) => r.external_key === superseded_by);
    if (!next) throw new ServiceError('not_found', 'superseded_by names no record in this collection');
    // Two records superseding each other would both drop out of search.
    if (next.record_superseded_by === recordKey)
      throw new ServiceError('invalid_input', 'superseded_by: that record is itself superseded by this one');
    if (old.record_status === 'superseded' && old.record_superseded_by === superseded_by) return recordView(old);
    const updated = (
      await db.query(
        `UPDATE source s SET record_status='superseded',record_superseded_by=$2,updated_at=now() WHERE s.id=$1
         RETURNING ${RECORD_COLUMNS}`,
        [old.id, superseded_by],
      )
    ).rows[0];
    return recordView(updated);
  });
  log.info({ by: principal.name, collection, key: recordKey, superseded_by }, 'record_superseded');
  return { record };
}

export async function getRecord(principal: Principal, collection: string, rawKey: string) {
  const recordKey = checkKey(rawKey);
  const target = await collectionAccess(principal, collection);
  const row = await findRecord(pool, target.id, recordKey);
  if (!row) throw new ServiceError('not_found', 'No record with that key in this collection');
  return { source_id: row.id, current_version: row.current_version, record: recordView(row) };
}

export type ListRecordsOptions = {
  scopes?: string[];
  status?: 'active' | 'superseded' | 'all';
  cursor?: string;
  limit?: number;
};

export async function listRecords(
  principal: Principal,
  collection: string,
  options: ListRecordsOptions = {},
) {
  const target = await collectionAccess(principal, collection);
  const limit = options.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new ServiceError('invalid_input', 'limit: integer between 1 and 100');
  const status = options.status ?? 'active';
  if (status !== 'active' && status !== 'superseded' && status !== 'all')
    throw new ServiceError('invalid_input', 'status: must be active, superseded, or all');
  const cursor = options.cursor ? checkKey(options.cursor) : null;
  let scopes: string[] | null = null;
  if (options.scopes?.length) {
    if (options.scopes.length > 20)
      throw new ServiceError('invalid_input', 'scopes: at most 20 scopes');
    for (const s of options.scopes) {
      if (!RECORD_SCOPE.test(s))
        throw new ServiceError('invalid_input', 'scope: org, product:<name> or agent:<slug>');
    }
    scopes = options.scopes;
  }
  const rows = (
    await pool.query<
      RecordRow & { id: string; title: string; current_version: number; updated_at: Date }
    >(
      `SELECT s.id, s.title, s.current_version, s.updated_at, ${RECORD_COLUMNS}
       FROM source s
       WHERE s.collection_id = $1
         AND s.deleted_at IS NULL
         AND s.external_key IS NOT NULL
         AND s.record_scope IS NOT NULL
         AND ($2::text[] IS NULL OR s.record_scope = ANY($2::text[]))
         AND ($3::text = 'all' OR s.record_status = $3)
         AND ($4::text IS NULL OR s.external_key > $4)
       ORDER BY s.external_key ASC
       LIMIT $5`,
      [target.id, scopes, status, cursor, limit + 1],
    )
  ).rows;
  const page = rows.slice(0, limit);
  return {
    records: page.map((r) => ({
      source_id: r.id,
      title: r.title,
      current_version: r.current_version,
      updated_at: r.updated_at.toISOString(),
      record: recordView(r),
    })),
    next_cursor: rows.length > limit ? page[page.length - 1]!.external_key : null,
  };
}
