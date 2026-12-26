import { fail, redirect, type Actions, type ServerLoad } from '@sveltejs/kit';
import { authenticate } from '#lib/server/auth';
import { origin } from '#lib/server/config';
import { listCollections, listSources } from '#lib/server/lifecycle';
import { pool } from '#lib/server/db';
export const load: ServerLoad = async ({ cookies }) => {
  const p = await authenticate(cookies.get('retriever_session'));
  if (!p) return { principal: null, collections: [], sources: [], jobs: [] };
  const collections = await listCollections(p);
  const sources = (
    await Promise.all(collections.map((c) => listSources(p, c.collection, undefined, 25)))
  ).flatMap((r) => r.sources);
  const jobs = (
    await pool.query(
      `SELECT j.id,j.source_id,j.kind,j.status,j.attempts,j.error_code,j.error_message,j.created_at FROM job j JOIN source s ON s.id=j.source_id JOIN "grant" g ON g.collection_id=s.collection_id AND g.principal_id=$1 ORDER BY j.created_at DESC LIMIT 50`,
      [p.id],
    )
  ).rows.map((j) => ({ ...j, created_at: j.created_at.toISOString() }));
  return { principal: p.name, collections, sources, jobs };
};
export const actions: Actions = {
  login: async ({ request, cookies, url }) => {
    const token = String((await request.formData()).get('token') ?? '').trim();
    if (!(await authenticate(token))) return fail(401, { error: 'Invalid token' });
    // Clear any legacy root-scoped cookie so the raw bearer token is only sent to /console.
    cookies.delete('retriever_session', { path: '/' });
    cookies.set('retriever_session', token, {
      path: '/console',
      httpOnly: true,
      sameSite: 'strict',
      secure: url.protocol === 'https:' || origin().startsWith('https://'),
      maxAge: 8 * 60 * 60,
    });
    redirect(303, '/console');
  },
  logout: async ({ cookies }) => {
    cookies.delete('retriever_session', { path: '/console' });
    cookies.delete('retriever_session', { path: '/' });
    redirect(303, '/console');
  },
};
