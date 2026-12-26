import { build } from 'esbuild';
await build({
  entryPoints: [
    'scripts/admin.ts',
    'scripts/migrate.ts',
    'scripts/start.ts',
    'scripts/worker.ts',
    'src/lib/server/parser-worker.ts',
    'src/lib/server/token-worker.ts',
  ],
  outdir: 'build/scripts',
  entryNames: '[name]',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  packages: 'external',
  external: ['../build/index.js'],
  sourcemap: true,
});
