import { searchQualityReport } from '#lib/server/ops-site';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ parent }) => {
  await parent();
  return searchQualityReport(7);
};
