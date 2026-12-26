import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '../src/routes/readyz/+server';
import { pool } from '../src/lib/server/db';
import { log } from '../src/lib/server/log';
import { migrationsAtHead } from '../src/lib/server/migrations';
import { warmEmbedder } from '../src/lib/server/embedder';
import { warmReranker } from '../src/lib/server/reranker';

vi.mock('../src/lib/server/db', () => ({ pool: { query: vi.fn() } }));
vi.mock('../src/lib/server/log', () => ({ log: { warn: vi.fn() } }));
vi.mock('../src/lib/server/migrations', () => ({ migrationsAtHead: vi.fn() }));
vi.mock('../src/lib/server/embedder', () => ({ warmEmbedder: vi.fn() }));
vi.mock('../src/lib/server/reranker', () => ({ warmReranker: vi.fn() }));

describe('readiness', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(migrationsAtHead).mockResolvedValue(true);
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each(['openrouter', 'local'])(
    'checks database and migrations without warming models (%s)',
    async (backend) => {
      vi.stubEnv('SEARCH_BACKEND', backend);
      vi.stubEnv('OPENROUTER_API_KEY', backend === 'openrouter' ? 'test-key' : undefined);

      const response = await GET();

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ready\n');
      expect(pool.query).toHaveBeenCalledWith('SELECT 1');
      expect(migrationsAtHead).toHaveBeenCalledOnce();
      expect(warmEmbedder).not.toHaveBeenCalled();
      expect(warmReranker).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
    },
  );

  it('reports a database failure and skips the migration check', async () => {
    const err = new Error('Database unavailable');
    vi.mocked(pool.query).mockRejectedValueOnce(err);

    const response = await GET();

    expect(response.status).toBe(503);
    expect(await response.text()).toBe('not ready\n');
    expect(migrationsAtHead).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      { err, stage: 'database' },
      'readiness_failed',
    );
  });

  it('reports missing migrations', async () => {
    vi.mocked(migrationsAtHead).mockResolvedValueOnce(false);

    const response = await GET();

    expect(response.status).toBe(503);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      { err: new Error('Migrations behind'), stage: 'migrations' },
      'readiness_failed',
    );
  });
});
