import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ building: true }));

describe('security headers hook', () => {
  it('adds clickjacking, referrer, permissions, and CSP headers without weakening route headers', async () => {
    const { handle } = await import('../src/hooks.server');
    const call = async (pathname: string, routeHeaders: Record<string, string> = {}) =>
      handle({
        event: { url: new URL(`https://retriever.example${pathname}`) } as never,
        resolve: async () => new Response('ok', { headers: routeHeaders }),
      });

    const docs = await call('/p/retriever/');
    expect(docs.headers.get('x-content-type-options')).toBe('nosniff');
    expect(docs.headers.get('x-frame-options')).toBe('DENY');
    expect(docs.headers.get('permissions-policy')).toBe('camera=(), microphone=(), geolocation=()');
    expect(docs.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(docs.headers.get('content-security-policy')).toBe(
      "base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    expect(docs.headers.get('cache-control')).toBeNull();

    for (const path of ['/console', '/console/']) {
      const res = await call(path);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
    }

    for (const path of ['/mcp', '/api/collections/org-knowledge/records/k']) {
      const res = await call(path);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('content-security-policy')).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
    }

    // Route-set Referrer-Policy (e.g. @retriever/auth) is preserved.
    const auth = await call('/auth/login', { 'referrer-policy': 'no-referrer' });
    expect(auth.headers.get('referrer-policy')).toBe('no-referrer');
  });
});

describe('console session cookie hardening', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('scopes retriever_session to /console, enforces Secure when ORIGIN is HTTPS, and clears legacy / cookies', async () => {
    vi.stubEnv('ORIGIN', 'https://retriever.example');
    const auth = await import('../src/lib/server/auth');
    const token = auth.newToken();
    vi.spyOn(auth, 'authenticate').mockResolvedValue({ id: 'p1', name: 'agent', token });
    const { actions } = await import('../src/routes/(plain)/console/+page.server');

    const setCalls: Array<{ name: string; value: string; opts: Record<string, unknown> }> = [];
    const deleteCalls: Array<{ name: string; opts: Record<string, unknown> }> = [];
    const cookies = {
      set: (name: string, value: string, opts: Record<string, unknown>) =>
        setCalls.push({ name, value, opts }),
      delete: (name: string, opts: Record<string, unknown>) => deleteCalls.push({ name, opts }),
    };
    const form = new FormData();
    form.set('token', token);
    const request = new Request('http://127.0.0.1:3000/console?/login', {
      method: 'POST',
      body: form,
    });

    await expect(
      actions.login({
        request,
        cookies,
        url: new URL('http://127.0.0.1:3000/console?/login'),
      } as never),
    ).rejects.toMatchObject({ status: 303, location: '/console' });

    expect(deleteCalls).toEqual([{ name: 'retriever_session', opts: { path: '/' } }]);
    expect(setCalls).toEqual([
      {
        name: 'retriever_session',
        value: token,
        opts: {
          path: '/console',
          httpOnly: true,
          sameSite: 'strict',
          secure: true,
          maxAge: 8 * 60 * 60,
        },
      },
    ]);

    deleteCalls.length = 0;
    await expect(actions.logout({ cookies } as never)).rejects.toMatchObject({
      status: 303,
      location: '/console',
    });
    expect(deleteCalls).toEqual([
      { name: 'retriever_session', opts: { path: '/console' } },
      { name: 'retriever_session', opts: { path: '/' } },
    ]);
  });
});

describe('openrouter outbound redirect policy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('refuses redirects on authenticated OpenRouter requests', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test-key');
    vi.stubEnv('OPENROUTER_URL', 'https://openrouter.example/api/v1');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { usage_monthly: 0 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const { monthlySpend, resetOpenRouterState } = await import('../src/lib/server/openrouter');
    resetOpenRouterState();
    expect(await monthlySpend()).toBe(0);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://openrouter.example/api/v1/key',
      expect.objectContaining({ redirect: 'error' }),
    );
  });
});

describe('reader provisioning non-reader grant guard', () => {
  afterEach(() => vi.restoreAllMocks());

  it('refuses to rotate an existing principal that holds grants outside READER_COLLECTIONS', async () => {
    const db = await import('../src/lib/server/db');
    const queries: Array<{ sql: string; args?: unknown[] }> = [];
    vi.spyOn(db, 'transaction').mockImplementation((async (
      fn: (client: unknown) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, args?: unknown[]) => {
          queries.push({ sql, args });
          if (sql.includes('FROM principal'))
            return { rows: [{ id: 'p-1', disabled_at: null, scopes: [] }], rowCount: 1 };
          // Simulate a read grant on a non-reader collection.
          if (sql.includes('FROM "grant"')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
          return { rows: [], rowCount: 0 };
        },
      })) as never);

    const { provisionReader, READER_COLLECTIONS } = await import('../src/lib/server/provision');
    await expect(
      provisionReader(
        { id: 'prov', name: 'nextao-provisioner', token: 't', scopes: ['provision'] },
        'alice',
        true,
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });

    const grantCheck = queries.find((q) => q.sql.includes('FROM "grant"'));
    expect(grantCheck?.sql).toContain('NOT (c.name=ANY($2::text[]))');
    expect(grantCheck?.args).toEqual(['p-1', READER_COLLECTIONS]);
  });
});
