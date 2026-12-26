import { json, type RequestHandler } from '@sveltejs/kit';
import { deleteCollection } from '#lib/server/admin';
import { restCall } from '#lib/server/rest';

export const DELETE: RequestHandler = async ({ request, params, url }) =>
  restCall(
    request,
    true,
    async (principal) => {
      const collection = params.collection ?? '';
      const confirmations = url.searchParams.getAll('confirm');
      if (!collection || confirmations.length !== 1 || confirmations[0] !== collection)
        return json({ code: 'conflict', message: 'confirm must match the collection name' }, { status: 409 });
      return json(await deleteCollection(principal, collection));
    },
    'admin',
  );
