// GET /api/collections/{collection}/records (upstream-tracker#40): list keyed records in a
// collection with optional scope, status (active | superseded | all), cursor, and limit filters.
import { json, type RequestHandler } from '@sveltejs/kit';
import { listRecords } from '#lib/server/records';
import { restCall } from '#lib/server/rest';
import { ServiceError } from '#lib/server/errors';

function parseLimit(raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100)
    throw new ServiceError('invalid_input', 'limit: integer between 1 and 100');
  return n;
}

function parseStatus(raw: string | null): 'active' | 'superseded' | 'all' | undefined {
  if (raw === null || raw === '') return undefined;
  if (raw === 'active' || raw === 'superseded' || raw === 'all') return raw;
  throw new ServiceError('invalid_input', 'status: must be active, superseded, or all');
}

function parseScopes(url: URL): string[] | undefined {
  const all = url.searchParams
    .getAll('scope')
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter(Boolean);
  return all.length ? all : undefined;
}

export const GET: RequestHandler = ({ request, params, url }) =>
  restCall(request, false, async (principal) =>
    json(
      await listRecords(principal, params.collection ?? '', {
        scopes: parseScopes(url),
        status: parseStatus(url.searchParams.get('status')),
        cursor: url.searchParams.get('cursor') ?? undefined,
        limit: parseLimit(url.searchParams.get('limit')),
      }),
    ),
  );
