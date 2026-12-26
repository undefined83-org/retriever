import { error, redirect } from '@sveltejs/kit';
import { browseCollection } from '#lib/server/knowledge-site';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, parent }) => {
  await parent();
  if (params.collection === 'org-knowledge') redirect(302, '/decisions');
  const data = await browseCollection(params.collection);
  if (!data) error(404, 'Collection not found');
  return data;
};
