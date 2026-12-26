// Self-service reader principals for NextAO agents (upstream#1251). A principal with the
// `provision` scope creates or rotates `product-docs-reader-{agent}`, which reads the shared docs
// collections. The plain token is returned once and only stored as its SHA-256.
import { hashToken, newToken, type Principal } from './auth';
import type { PoolClient } from 'pg';
import { transaction } from './db';
import { ServiceError } from './errors';
import { log } from './log';

export const READER_COLLECTIONS = ['product-docs', 'infra-runbooks', 'org-skills', 'org-knowledge'] as const;
export const AGENT_NAME = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
export const readerName = (agent: string) => `product-docs-reader-${agent}`;

export type ProvisionResult =
  | { principal: string; exists: true }
  | { principal: string; token: string; created: boolean; rotated: boolean; collections: string[] };

export async function provisionReader(by: Principal, agent: string, rotate: boolean): Promise<ProvisionResult> {
  if (!by.scopes?.includes('provision')) throw new ServiceError('forbidden', 'The provision scope is required');
  if (agent.length < 2 || !AGENT_NAME.test(agent))
    throw new ServiceError('invalid_input', 'agent: 2 to 48 lowercase letters, digits or hyphens, not starting or ending with a hyphen');
  const name = readerName(agent);
  const result = await transaction(async (db): Promise<ProvisionResult> => {
    const found = (
      await db.query<{ id: string; disabled_at: Date | null; scopes: string[] }>(
        'SELECT id,disabled_at,scopes FROM principal WHERE name=$1 FOR UPDATE',
        [name],
      )
    ).rows[0];
    // A reader never carries a service scope: refuse rather than hand out a provisioner's token.
    if (found?.scopes.length) throw new ServiceError('forbidden', 'That principal is not a reader');
    // Nor any write grant or grant outside the shared reader collections: the endpoint must not
    // mint or rotate a token that can mutate a collection or read a restricted one.
    if (
      found &&
      (
        await db.query(
          `SELECT 1 FROM "grant" g JOIN collection c ON c.id=g.collection_id
           WHERE g.principal_id=$1 AND (g.role<>'read' OR NOT (c.name=ANY($2::text[])))`,
          [found.id, READER_COLLECTIONS],
        )
      ).rowCount
    )
      throw new ServiceError('forbidden', 'That principal is not a reader');
    const present = await db.query(
      'SELECT id FROM collection WHERE name=ANY($1::text[]) AND deleted_at IS NULL ORDER BY id FOR KEY SHARE',
      [READER_COLLECTIONS],
    );
    if (present.rowCount !== READER_COLLECTIONS.length) throw new ServiceError('not_found', 'A reader collection is missing');
    // An existing reader still gets a collection added to the list since it was made (retriever#34).
    if (found && !found.disabled_at && !rotate) {
      await grantReader(db, found.id);
      return { principal: name, exists: true };
    }
    const token = newToken();
    const id = found
      ? (await db.query('UPDATE principal SET token_sha256=$2,disabled_at=NULL WHERE id=$1 RETURNING id', [found.id, hashToken(token)]))
          .rows[0].id
      : (await db.query('INSERT INTO principal(name,token_sha256) VALUES($1,$2) RETURNING id', [name, hashToken(token)])).rows[0].id;
    await grantReader(db, id);
    return { principal: name, token, created: !found, rotated: Boolean(found), collections: [...READER_COLLECTIONS] };
  });
  // Audit trail: names and the action only, never the token.
  log.info(
    { by: by.name, agent, principal: name, action: 'token' in result ? (result.created ? 'created' : 'rotated') : 'exists' },
    'reader_provisioned',
  );
  return result;
}
async function grantReader(db: Pick<PoolClient, 'query'>, principalId: string) {
  await db.query(
    `INSERT INTO "grant"(principal_id,collection_id,role)
     SELECT $1,c.id,'read' FROM collection c WHERE c.name=ANY($2::text[]) AND c.deleted_at IS NULL
     ON CONFLICT (principal_id,collection_id) DO NOTHING`,
    [principalId, READER_COLLECTIONS],
  );
}
