import { catalogue } from '#lib/server/docs-site';
import { knowledgeSearch } from '#lib/server/knowledge-site';
import type { PageServerLoad } from './$types';

const MODES = { auto: 'hybrid', keyword: 'keyword', semantic: 'semantic' } as const;
export type Mode = keyof typeof MODES;

export const load: PageServerLoad = async ({ url, parent }) => {
  await parent();
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 500);
  const m = url.searchParams.get('mode');
  const mode: Mode = m === 'keyword' || m === 'semantic' ? m : 'auto';
  const col = (url.searchParams.get('col') ?? 'all').trim() || 'all';
  if (!q) return { q, mode, col, hits: [] };
  const c = await catalogue();
  const pages = c.projects.flatMap((p) => p.pages);
  return { q, mode, col, hits: await knowledgeSearch(q, MODES[mode], col, pages) };
};
