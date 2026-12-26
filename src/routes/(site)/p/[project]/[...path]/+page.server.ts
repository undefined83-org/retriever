import { error } from '@sveltejs/kit';
import { catalogue } from '#lib/server/docs-site';
import { pageText } from '#lib/server/docs-site';
import { renderPage } from '#lib/server/markdown';
import type { PageServerLoad } from './$types';

export const trailingSlash = 'always';

export const load: PageServerLoad = async ({ params, parent }) => {
  await parent();
  const path = params.path.replace(/\/$/, '');
  const project = (await catalogue()).projects.find((p) => p.slug === params.project);
  const page = project?.pages.find((p) => p.path === path);
  if (!project || !page) error(404, 'Page not found');
  const text = await pageText(page.sourceId);
  if (text === null) error(404, 'Page not found');
  const r = renderPage(text, project.slug, page.path, page.dir);
  return {
    project: { slug: project.slug, name: project.name },
    path,
    title: r.title || page.title,
    html: r.html,
    headings: r.headings.filter((h) => h.depth === 2),
    diagrams: r.diagrams,
    updatedAt: page.updatedAt,
  };
};
