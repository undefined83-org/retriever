// PUT /api/admin/readers/{agent}[?rotate=true] (upstream#1251): a `provision`-scoped bearer
// creates or rotates the agent's docs reader. 201 with the token on create, 200 with the token on rotate,
// 200 {exists:true} without a token when the reader is already active.
import { json, type RequestHandler } from '@sveltejs/kit';
import { ServiceError } from '#lib/server/errors';
import { provisionReader } from '#lib/server/provision';
import { restCall } from '#lib/server/rest';

export const PUT: RequestHandler = ({ request, params, url }) =>
  restCall(
    request,
    true,
    async (principal) => {
      const rotate = url.searchParams.get('rotate');
      if (rotate !== null && rotate !== 'true' && rotate !== 'false')
        throw new ServiceError('invalid_input', 'rotate: true or false');
      const result = await provisionReader(principal, params.agent ?? '', rotate === 'true');
      return json(result, { status: 'token' in result && result.created ? 201 : 200 });
    },
    'provision',
  );
