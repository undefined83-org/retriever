import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, config, loadConfig, origin } from '../src/lib/server/config';

afterEach(() => vi.unstubAllEnvs());

describe('settings (retriever#19)', () => {
  const startWorker = (env: Record<string, string>) => {
    const { DATABASE_URL: _url, ...rest } = process.env;
    return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/worker.ts'], {
      env: { ...rest, ...env },
      encoding: 'utf8',
      timeout: 60_000,
    });
  };

  it('a process started with ONNX_THREADS=four exits with an error that names the setting', () => {
    const run = startWorker({ ONNX_THREADS: 'four' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      'Invalid settings: ONNX_THREADS must be a whole number from 1 to 999999',
    );
    expect(run.stdout).not.toContain('worker_started');
  });

  it('the worker refuses to start in production without DATABASE_URL', () => {
    const run = startWorker({ NODE_ENV: 'production' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Invalid settings: DATABASE_URL is required in production');
    expect(run.stdout).not.toContain('worker_started');
  });

  it('rejects bad values by name and never repeats the value', () => {
    // Joined at run time so secret detection does not read a password in a URL here.
    vi.stubEnv('DATABASE_URL', ['mysql://user', 'SECRET-CANARY@db/x'].join(':'));
    vi.stubEnv('USAGE_RETENTION_DAYS', '0');
    vi.stubEnv('SEMANTIC_FLOOR', '2');
    vi.stubEnv('RERANK_CONFIDENCE_FLOOR', 'NaN');
    vi.stubEnv('RERANK_CONFIDENCE_COSINE_WEIGHT', '-0.1');
    vi.stubEnv('RETRIEVER_WORKER', 'no');
    let message = '';
    try {
      config();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      message = (e as Error).message;
    }
    for (const name of [
      'DATABASE_URL',
      'USAGE_RETENTION_DAYS',
      'SEMANTIC_FLOOR',
      'RERANK_CONFIDENCE_FLOOR',
      'RERANK_CONFIDENCE_COSINE_WEIGHT',
      'RETRIEVER_WORKER',
    ])
      expect(message).toContain(name);
    expect(message).not.toContain('SECRET-CANARY');
  });

  it('types values, applies defaults and treats a blank value as unset', () => {
    vi.stubEnv('ONNX_THREADS', '4');
    vi.stubEnv('USAGE_RETENTION_DAYS', ' ');
    vi.stubEnv('DOCS_SITE_COLLECTIONS', 'a, b,,');
    vi.stubEnv('ORIGIN', 'https://docs.example.test/');
    vi.stubEnv('LOG_LEVEL', 'typo');
    expect(config()).toMatchObject({
      ONNX_THREADS: 4,
      USAGE_RETENTION_DAYS: 180,
      DOCS_SITE_COLLECTIONS: ['a', 'b'],
      ORIGIN: 'https://docs.example.test',
      LOG_LEVEL: 'info',
      RETRIEVER_WORKER: 'on',
    });
    vi.stubEnv('ONNX_THREADS', '');
    vi.stubEnv('DOCS_SITE_COLLECTIONS', '');
    expect(config().ONNX_THREADS).toBeUndefined();
    // Set but blank keeps its old meaning: the docs site shows no collection.
    expect(config().DOCS_SITE_COLLECTIONS).toEqual([]);
    expect(Object.isFrozen(config()) && Object.isFrozen(config().DOCS_SITE_COLLECTIONS)).toBe(true);
    vi.stubEnv('DATABASE_URL', 'postgres://u@/x?host=/tmp');
    vi.stubEnv('ONNX_THREADS', '9'.repeat(350));
    expect(() => config()).toThrow(
      /^Invalid settings: ONNX_THREADS must be a whole number from 1 to 999999$/,
    );
  });

  it('ORIGIN has one development default and is required in production for the server only', () => {
    vi.stubEnv('ORIGIN', '');
    expect(origin()).toBe('http://localhost:5173');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DATABASE_URL', 'postgres://u@127.0.0.1:1/x');
    expect(() => origin()).toThrow('ORIGIN is required in production');
    expect(() => loadConfig('web')).toThrow('ORIGIN is required in production');
    expect(loadConfig('worker').ORIGIN).toBeUndefined();
    vi.stubEnv('DATABASE_URL', '');
    expect(() => loadConfig('worker')).toThrow('DATABASE_URL is required in production');
    expect(() => loadConfig('migrate')).toThrow('DATABASE_URL is required in production');
  });

  it('only config.ts reads process.env in src/', () => {
    const readers = (readdirSync('src', { recursive: true }) as string[])
      .filter((f) => /\.(ts|js|svelte)$/.test(f))
      .filter((f) =>
        /process\s*\.\s*env|process\[['"]env/.test(readFileSync(path.join('src', f), 'utf8')),
      );
    expect(readers).toEqual([path.join('lib', 'server', 'config.ts')]);
  });
});
