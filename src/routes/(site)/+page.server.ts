import { catalogue } from '#lib/server/docs-site';
import {
  decisionsBrowse,
  featuredKnowledge,
  knowledgeSearch,
} from '#lib/server/knowledge-site';
import { searchQualityReport } from '#lib/server/ops-site';
import type { PageServerLoad } from './$types';

const MODES = { auto: 'hybrid', keyword: 'keyword', semantic: 'semantic' } as const;
export type SiteMode = keyof typeof MODES;

export const load: PageServerLoad = async ({ url, parent }) => {
  await parent();
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 500);
  const rawMode = url.searchParams.get('mode');
  const mode: SiteMode = rawMode === 'keyword' || rawMode === 'semantic' ? rawMode : 'auto';
  const col = (url.searchParams.get('col') ?? 'all').trim() || 'all';
  const cat = await catalogue();
  const pages = cat.projects.flatMap((p) => p.pages);

  const [hits, decisions, quality] = await Promise.all([
    q ? knowledgeSearch(q, MODES[mode], col, pages) : featuredKnowledge(col, pages),
    decisionsBrowse('all', false),
    searchQualityReport(7),
  ]);

  return {
    q,
    mode,
    col,
    hits,
    recentDecisions: decisions.items.slice(0, 2),
    activeDecisionCount: decisions.activeCount,
    quality: {
      confidentPct: quality.confidentPct,
      latestMiss: quality.weakQueries[0]?.query ?? null,
    },
  };
};
