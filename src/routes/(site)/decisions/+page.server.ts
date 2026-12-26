import { decisionsBrowse } from '#lib/server/knowledge-site';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, parent }) => {
  await parent();
  const scope = (url.searchParams.get('scope') ?? 'all').trim() || 'all';
  const includeSuperseded = url.searchParams.get('superseded') === '1';
  const data = await decisionsBrowse(scope, includeSuperseded);
  return { scope, includeSuperseded, ...data };
};
