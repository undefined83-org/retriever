import { it, expect } from 'vitest';
import http from 'node:http';
import { once } from 'node:events';
import { fetchUrl } from '../src/lib/server/url';
it('refuses a real loopback HTTP listener before opening a socket (no mocks)', async () => {
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.end('private sentinel');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = (server.address() as { port: number }).port;
    await expect(fetchUrl(`http://127.0.0.1:${port}/metadata`)).rejects.toMatchObject({
      code: 'blocked_url',
      retryable: false,
    });
    expect(requests).toBe(0);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
