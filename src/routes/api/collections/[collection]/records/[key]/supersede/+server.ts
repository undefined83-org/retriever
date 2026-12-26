// POST /api/collections/{collection}/records/{key}/supersede (undefined83-org/retriever#34): mark a record
// superseded by another record of the same collection. Needs a write grant; repeating it is a no-op.
import { json, type RequestHandler } from '@sveltejs/kit';
import { supersedeRecord } from '#lib/server/records';
import { jsonBody, restCall } from '#lib/server/rest';

export const POST: RequestHandler = ({ request, params }) =>
  restCall(request, true, async (principal) =>
    json(await supersedeRecord(principal, params.collection ?? '', params.key ?? '', await jsonBody(request))),
  );
