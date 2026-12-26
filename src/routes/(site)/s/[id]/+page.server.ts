import { error } from '@sveltejs/kit';
import { sourceDocument } from '#lib/server/knowledge-site';
import { renderPage } from '#lib/server/markdown';
import type { PageServerLoad } from './$types';

export const trailingSlash = 'always';

export const load: PageServerLoad = async ({ params, parent }) => {
  await parent();
  const doc = await sourceDocument(params.id);
  if (!doc) error(404, 'Source not found');
  const rendered = renderPage(doc.text, doc.collection, doc.sourceId, '');
  return {
    ...doc,
    renderedTitle: rendered.title || doc.title,
    html: rendered.html,
    headings: rendered.headings.filter((h) => h.depth === 2),
  };
};
