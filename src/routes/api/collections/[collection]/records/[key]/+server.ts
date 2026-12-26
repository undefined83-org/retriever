// PUT and GET /api/collections/{collection}/records/{key} (undefined83-org/retriever#34): write a record by its
// key with scope, effective date, link and status, or read its metadata back. PUT needs a write grant
// on the collection and answers 201 on create, 200 on replace; GET needs read.
import { json, type RequestHandler } from '@sveltejs/kit';
import { getRecord, putRecord } from '#lib/server/records';
import { jsonBody, restCall } from '#lib/server/rest';

export const PUT: RequestHandler = ({ request, params }) =>
  restCall(request, true, async (principal) => {
    const result = await putRecord(principal, params.collection ?? '', params.key ?? '', await jsonBody(request));
    return json({ ...result.receipt, record: result.record }, { status: result.created ? 201 : 200 });
  });

export const GET: RequestHandler = ({ request, params }) =>
  restCall(request, false, async (principal) => json(await getRecord(principal, params.collection ?? '', params.key ?? '')));
