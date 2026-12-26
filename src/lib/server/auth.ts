import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool } from './db';
import { config } from './config';
import { notFound, ServiceError } from './errors';
export type Principal = { id: string; name: string; token: string; scopes?: string[] };
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const newToken = () => 'rtv_' + randomBytes(32).toString('base64url');
export async function authenticate(token?: string | null): Promise<Principal | null> {
  if (!token || !/^rtv_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const hash = hashToken(token);
  const row = (
    await pool.query(
      'SELECT id,name,token_sha256,scopes FROM principal WHERE token_sha256=$1 AND disabled_at IS NULL',
      [hash],
    )
  ).rows[0];
  return row && timingSafeEqual(Buffer.from(hash), Buffer.from(row.token_sha256))
    ? { id: row.id, name: row.name, token, scopes: row.scopes }
    : null;
}
// Mutations lock the active collection before touching sources, so they serialize with collection deletion.
export async function collectionAccess(
  principal: Principal,
  name: string,
  write = false,
  db?: PoolClient,
) {
  const row = (
    await (db ?? pool).query(
      `SELECT c.*,g.role FROM collection c JOIN "grant" g ON g.collection_id=c.id
       WHERE g.principal_id=$1 AND c.name=$2 AND c.deleted_at IS NULL${write && db ? ' FOR KEY SHARE OF c' : ''}`,
      [principal.id, name],
    )
  ).rows[0];
  if (!row) throw notFound();
  if (write && row.role !== 'write') throw new ServiceError('forbidden', 'Write access required');
  return row;
}
export async function sourceAccess(
  principal: Principal,
  id: string,
  write = false,
  db?: PoolClient,
) {
  const row = (
    await (db ?? pool).query(
      `SELECT s.*,c.name AS collection,g.role FROM source s JOIN collection c ON c.id=s.collection_id
       JOIN "grant" g ON g.collection_id=c.id WHERE s.id=$1 AND g.principal_id=$2 AND c.deleted_at IS NULL
       ${write && db ? 'FOR KEY SHARE OF c' : ''}`,
      [id, principal.id],
    )
  ).rows[0];
  if (!row) throw notFound();
  if (write && row.role !== 'write') throw new ServiceError('forbidden', 'Write access required');
  return row;
}
/** Per-minute token capacity for a principal: batch CI sync principals use the sync tier. */
export function rateLimitCapacity(principal: Pick<Principal, 'name'>, mutation: boolean): number {
  const cfg = config();
  const isSync = cfg.RATE_LIMIT_SYNC_PRINCIPALS.includes(principal.name);
  if (mutation) return isSync ? cfg.RATE_LIMIT_SYNC_WRITES_PER_MIN : cfg.RATE_LIMIT_WRITES_PER_MIN;
  return isSync ? cfg.RATE_LIMIT_SYNC_READS_PER_MIN : cfg.RATE_LIMIT_READS_PER_MIN;
}
/**
 * Token bucket per principal and kind (default 60 reads/min, 20 mutations/min; higher tier for
 * RATE_LIMIT_SYNC_PRINCIPALS), kept in Postgres so every API pod draws from one budget (retriever#6).
 * One upsert refills, decides and spends under the row lock, so requests on two pods cannot both
 * take the last token. `at_ms` never moves back, so a pod whose clock lags refills nothing rather
 * than double-counting.
 */
export async function rateLimit(
  principal: Principal,
  mutation: boolean,
  now = Date.now(),
  db: Pick<PoolClient, 'query'> = pool,
) {
  const capacity = rateLimitCapacity(principal, mutation);
  const refilled = 'LEAST($2::float8, b.tokens + GREATEST(0, $3::bigint - b.at_ms) * $2::float8 / 60000)';
  const { tokens, allowed } = (
    await db.query<{ tokens: number; allowed: boolean }>(
      `INSERT INTO rate_bucket AS b (key, tokens, at_ms, allowed) VALUES ($1, $2::float8 - 1, $3, true)
       ON CONFLICT (key) DO UPDATE SET
         tokens = CASE WHEN ${refilled} >= 1 THEN ${refilled} - 1 ELSE ${refilled} END,
         at_ms = GREATEST(b.at_ms, $3::bigint),
         allowed = ${refilled} >= 1
       RETURNING b.tokens, b.allowed`,
      [principal.id + ':' + mutation, capacity, now],
    )
  ).rows[0];
  if (!allowed)
    throw new ServiceError('rate_limited', 'Request rate limit reached', true, {
      retry_after_seconds: Math.ceil(((1 - tokens) * 60) / capacity),
    });
}
