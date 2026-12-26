// Every knowledge-site page requires operator or agent sign-in; feeds the unified Knowledge Rail.
import { redirect } from '@sveltejs/kit';
import { catalogue, pageHref } from '#lib/server/docs-site';
import { siteOverview } from '#lib/server/knowledge-site';
import { siteSession } from '#lib/server/site-auth';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ request, url, setHeaders }) => {
  const here = url.pathname + url.search;
  const session = await siteSession(request);
  if (!session) redirect(303, `/auth/login?returnTo=${encodeURIComponent(here)}`);
  setHeaders({ 'cache-control': 'private, no-store' });
  const [c, overview] = await Promise.all([catalogue(), siteOverview()]);
  return {
    collections: overview.collections,
    totalSources: overview.totalSources,
    weakCount: overview.weakCount,
    failingUrlCount: overview.failingUrlCount,
    projects: c.projects.map((p) => ({
      slug: p.slug,
      name: p.name,
      summary: p.summary,
      pages: p.pages.map((x) => ({ path: x.path, title: x.title, href: pageHref(x) })),
    })),
    pageCount: c.pageCount,
    syncedAt: overview.syncedAt ?? c.syncedAt,
    syncedAgo: overview.syncedAgo,
  };
};
