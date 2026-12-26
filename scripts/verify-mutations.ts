// Serial destructive-to-working-files checks. Every mutation is restored in finally;
// run only with a clean tree or with nobody else editing search/parser/HNSW files.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { requireTestDatabase } from '../tests/database';
if (!requireTestDatabase()) throw new Error('Mutation verification cannot skip');
const out = process.env.RETRIEVER_TEST_ARTIFACTS;
if (!out) throw new Error('Set RETRIEVER_TEST_ARTIFACTS to an existing mktemp scratch directory');
const searchPath = 'src/lib/server/search.ts';
const parserPath = 'src/lib/server/parser.ts';
const testPath = 'tests/hnsw.test.ts';
const originals = new Map(
  [searchPath, parserPath, testPath].map((file) => [file, readFileSync(file, 'utf8')]),
);
function run(name: string, files: Record<string, string>, args: string[], shouldPass: boolean) {
  const artifacts = path.join(out!, name);
  mkdirSync(artifacts, { recursive: true });
  try {
    for (const [file, value] of Object.entries(files)) writeFileSync(file, value);
    const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...args], {
      encoding: 'utf8',
      env: { ...process.env, RETRIEVER_TEST_ARTIFACTS: artifacts },
      timeout: 240_000,
    });
    writeFileSync(
      path.join(artifacts, 'output.log'),
      (result.stdout ?? '') + (result.stderr ?? ''),
    );
    const passed = result.status === 0;
    console.log(
      `${name}: exit=${result.status}; ${passed ? 'PASS' : 'FAIL'}; expected ${shouldPass ? 'PASS' : 'FAIL'}`,
    );
    if (passed !== shouldPass || result.signal || result.error)
      throw new Error(`Unexpected mutation verdict: ${name}`);
    return { name, exit: result.status, expected: shouldPass ? 'pass' : 'fail' };
  } finally {
    for (const [file, value] of originals) writeFileSync(file, value);
  }
}
const source = originals.get(searchPath)!;
const parser = originals.get(parserPath)!;
const start = source.indexOf("    if (mode !== 'keyword' && !small && candidates < 50) {");
const end = source.indexOf('    return result;', start);
if (start < 0 || end < start) throw new Error('Fallback mutation anchor changed');
const summary = [];
if (!process.argv.includes('--parser-only')) {
  summary.push(
    run(
      'remove-hnsw-settings',
      {
        [searchPath]: source.replace(/^    await db.query\('SET LOCAL hnsw\..+\);\n/gm, ''),
      },
      ['tests/hnsw.test.ts'],
      false,
    ),
  );
  summary.push(
    run(
      'remove-exact-fallback',
      {
        [searchPath]: source.slice(0, start) + source.slice(end),
      },
      ['tests/hnsw.test.ts'],
      false,
    ),
  );
}
const marker = '  if (active >= LIMITS.parserWorkers';
if (!parser.includes(marker)) throw new Error('Parser mutation anchor changed');
summary.push(
  run(
    'inline-parser',
    {
      [parserPath]: parser.replace(
        marker,
        `  options.onThread?.((await import('node:worker_threads')).threadId);
  return (await import('./parser-core')).parseDocumentInWorker(bytes, mediaType, options.testBehavior);
${marker}`,
      ),
    },
    ['tests/parser-isolation.test.ts', '-t', 'CPU-bound parser'],
    false,
  ),
);
// Move the execution timer to enqueue, incorrectly charging queue wait against it.
const timerStart = parser.indexOf('      parseTimer = setTimeout(');
const timerEnd = parser.indexOf('      try {', timerStart);
const admission = '    if (active < LIMITS.parserWorkers) start();';
if (timerStart < 0 || timerEnd < timerStart || !parser.includes(admission))
  throw new Error('Parser timer mutation anchor changed');
const timer = parser.slice(timerStart, timerEnd);
summary.push(
  run(
    'queue-wait-consumes-parse-budget',
    {
      [parserPath]: (parser.slice(0, timerStart) + parser.slice(timerEnd)).replace(
        admission,
        timer + admission,
      ),
    },
    ['tests/parser-isolation.test.ts', '-t', 'fresh execution budget'],
    false,
  ),
);
// Measure the pre-optimization path on exactly the same small-visible fixture.
if (!process.argv.includes('--mutations-only') && !process.argv.includes('--parser-only'))
  summary.push(
    run(
      'small-set-ann-baseline',
      {
        [searchPath]: source
          .replace('const sql = small ? exactSql : SEARCH_SQL;', 'const sql = SEARCH_SQL;')
          .replace("path: small ? 'small-exact' : 'iterative'", "path: 'iterative'")
          .replace(
            "mode !== 'keyword' && !small && candidates < 50",
            "mode !== 'keyword' && candidates < 50",
          ),
        [testPath]: originals
          .get(testPath)!
          .replace("expect(tinyPath).toBe('small-exact');", "expect(tinyPath).toBe('exact');"),
      },
      ['tests/hnsw.test.ts'],
      true,
    ),
  );
writeFileSync(path.join(out, 'mutation-results.json'), JSON.stringify(summary, null, 2));
