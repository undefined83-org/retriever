import { fail, type Actions } from '@sveltejs/kit';
import { sourcesAndJobsReport, triggerSiteUrlRefresh } from '#lib/server/ops-site';
import { siteSession } from '#lib/server/site-auth';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ parent }) => {
  await parent();
  return sourcesAndJobsReport();
};

export const actions: Actions = {
  refresh: async ({ request }) => {
    if (!(await siteSession(request))) return fail(401, { error: 'Sign in required' });
    const form = await request.formData();
    const sourceId = String(form.get('source_id') ?? '').trim();
    if (!sourceId) return fail(400, { error: 'Missing source_id' });
    const queued = await triggerSiteUrlRefresh(sourceId);
    if (!queued) return fail(404, { error: 'URL source not found' });
    return { queued: sourceId };
  },
};
