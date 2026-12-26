import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { requireTestDatabase } from '../tests/database';
import type { Principal } from '../src/lib/server/auth';
import type { ToolName } from '../src/lib/server/tools';
import type { search } from '../src/lib/server/search';
import { MODEL, MODEL_REVISION, CHUNKER_VERSION, config } from '../src/lib/server/config';
if (!requireTestDatabase())
  throw new Error('Evaluation requires real Postgres and the real model; it cannot skip');
delete process.env.EMBEDDER;
const { pool } = await import('../src/lib/server/db');
const { migrate } = await import('../src/lib/server/migrations');
const { newToken, hashToken } = await import('../src/lib/server/auth');
const { invoke } = await import('../src/lib/server/tools');
const { runOneJob } = await import('../src/lib/server/worker');
const { installJobs, stopJobBoss } = await import('../src/lib/server/jobs');
type Query = {
  category: string;
  query: string;
  source?: string;
  section?: string;
  page?: number;
  collection?: string;
};
const queries: Query[] = JSON.parse(await readFile('eval/queries.json', 'utf8'));
const modes = ['keyword', 'semantic', 'hybrid'] as const;
const outFile = process.argv[2] ?? 'eval/RESULTS.md';
const confidence: { negative: boolean; found: boolean; cited: boolean; rank: number; low: boolean; rejected: boolean }[] = [];
const records: Record<
  string,
  {
    category: string;
    query: string;
    rank: number;
    locator: boolean;
    noMatch: boolean;
    expectedNoMatch: boolean;
    ms: number;
  }[]
> = { keyword: [], semantic: [], hybrid: [] };
let rssPeak = process.memoryUsage().rss;
const memory = setInterval(() => {
  rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
}, 25);
const sample = () => {
  rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
};
let principal: Principal, denied: Principal;
const sources = new Map<string, string>();
let scopeChecks = 0,
  lifecycleChecks = 0;
async function call(p: Principal, name: ToolName, input: unknown) {
  const r = await invoke(name, p, input, false);
  assert.ok(!r.isError, JSON.stringify(r.structuredContent));
  sample();
  return r.structuredContent as Record<string, unknown>;
}
async function finish(job: string) {
  for (let i = 0; i < 100; i++) {
    await runOneJob();
    const status = await call(principal, 'get_job', { job_id: job });
    if (status.status === 'succeeded') return;
    if (status.status === 'failed') throw new Error(JSON.stringify(status));
  }
  throw new Error('Evaluation job did not complete');
}
async function measure(q: Query) {
  type SearchResponse = Awaited<ReturnType<typeof search>>;
  const input = { query: q.query, collections: ['eval-public'] };
  const answer = (hit: SearchResponse['results'][number]) =>
    hit.source_id === sources.get(q.source ?? '') &&
    (!q.section || hit.locator.section.at(-1) === q.section) &&
    (!q.page || hit.locator.page === q.page);
  const negative = ['no_match', 'deleted'].includes(q.category);
  for (const mode of modes) {
    const start = performance.now(),
      result = (await call(principal, 'search', {
        ...input,
        top_k: 5,
        mode,
      })) as SearchResponse;
    const ms = performance.now() - start;
    const rank = result.results.findIndex((r) => r.source_id === sources.get(q.source ?? '')) + 1;
    const locator = result.results.some(answer);
    records[mode].push({
      category: q.category,
      query: q.query,
      rank,
      locator,
      noMatch: result.no_match,
      expectedNoMatch: negative,
      ms,
    });
    if (q.category === 'updated') {
      assert.ok(
        result.results.every(
          (r) =>
            r.source_id !== sources.get('lumen') ||
            (r.version === 2 && !r.passage.includes('seventeen seconds')),
        ),
      );
      lifecycleChecks++;
    }
    if (q.category === 'deleted') {
      assert.ok(result.results.every((r) => r.source_id !== sources.get('deleted')));
      lifecycleChecks++;
    }
  }
  const defaults = (await call(principal, 'search', input)) as SearchResponse;
  const top20 = negative ? null : (await call(principal, 'search', { ...input, top_k: 20 })) as SearchResponse;
  confidence.push({
    negative,
    found: defaults.results.some(answer),
    cited: defaults.results.some((hit) => answer(hit) && !hit.low_confidence),
    rank: top20 ? top20.results.findIndex(answer) + 1 : 0,
    low: defaults.low_confidence,
    rejected: defaults.no_match || defaults.low_confidence,
  });
}
try {
  await migrate();
  await installJobs();
  await pool.query('TRUNCATE principal,collection CASCADE');
  const token = newToken(),
    otherToken = newToken();
  const p = (
    await pool.query(
      "INSERT INTO principal(name,token_sha256) VALUES('eval-reader',$1) RETURNING id",
      [hashToken(token)],
    )
  ).rows[0];
  principal = { id: p.id, name: 'eval-reader', token };
  const d = (
    await pool.query(
      "INSERT INTO principal(name,token_sha256) VALUES('eval-denied',$1) RETURNING id",
      [hashToken(otherToken)],
    )
  ).rows[0];
  denied = { id: d.id, name: 'eval-denied', token: otherToken };
  await pool.query("INSERT INTO collection(name) VALUES('eval-public'),('eval-private')");
  await pool.query(
    `INSERT INTO "grant" SELECT $1,id,'write' FROM collection WHERE name='eval-public'`,
    [principal.id],
  );
  await pool.query(
    `INSERT INTO "grant" SELECT $1,id,'read' FROM collection WHERE name='eval-private'`,
    [denied.id],
  );
  const ingestStart = performance.now();
  for (const file of (await readdir('eval/corpus')).filter((f) => /\.(md|pdf)$/.test(f)).sort()) {
    const key = file.replace(/\.(md|pdf)$/, ''),
      bytes = await readFile('eval/corpus/' + file);
    const receipt = file.endsWith('.pdf')
      ? await call(principal, 'ingest_file', {
          collection: 'eval-public',
          filename: file,
          media_type: 'application/pdf',
          content_base64: bytes.toString('base64'),
          external_key: key,
        })
      : await call(principal, 'ingest_text', {
          collection: 'eval-public',
          title: key,
          origin: file,
          external_key: key,
          text: bytes.toString(),
          format: 'markdown',
        });
    sources.set(key, String(receipt.source_id));
    await finish(String(receipt.job_id));
  }
  const ingestMs = performance.now() - ingestStart;
  const chunks = Number((await pool.query('SELECT count(*) AS n FROM chunk')).rows[0].n);
  for (const q of queries.filter(
    (q) => !['updated', 'deleted', 'denied_scope'].includes(q.category),
  ))
    await measure(q);
  // Mutation scenarios run only after the baseline query set so baseline labels remain valid.
  const update = await call(principal, 'ingest_text', {
    collection: 'eval-public',
    title: 'lumen',
    origin: 'lumen.md',
    external_key: 'lumen',
    format: 'markdown',
    text:
      '# Lumen queue\n\n## Recovery\n\nThe cerulean latch now requires forty-two seconds of waiting ' +
      'before restarting the Lumen queue. This replaces the original waiting period.\n',
  });
  await finish(String(update.job_id));
  for (const q of queries.filter((q) => q.category === 'updated')) await measure(q);
  const removed = await call(principal, 'ingest_text', {
    collection: 'eval-public',
    title: 'Removed',
    external_key: 'removed',
    format: 'text',
    text: 'The unique waxen turbine z774 holds a rosemary cartridge.',
  });
  sources.set('deleted', String(removed.source_id));
  await finish(String(removed.job_id));
  await call(principal, 'delete_source', { source_id: removed.source_id });
  for (const q of queries.filter((q) => q.category === 'deleted')) await measure(q);
  for (const q of queries.filter((q) => q.category === 'denied_scope'))
    for (const mode of modes) {
      const foreign = await invoke(
          'search',
          denied,
          { query: q.query, collections: ['eval-public'], mode },
          false,
        ),
        missing = await invoke(
          'search',
          denied,
          { query: q.query, collections: ['missing'], mode },
          false,
        );
      assert.deepEqual(foreign.structuredContent, missing.structuredContent);
      assert.deepEqual(foreign.structuredContent, {
        code: 'not_found',
        message: 'Not found',
        retryable: false,
      });
      scopeChecks++;
    }
  sample();
  rssPeak = Math.max(rssPeak, process.resourceUsage().maxRSS * 1024);
  const ratio = (n: number, d: number) => (d ? n / d : 0);
  const percentile = (values: number[], p: number) =>
    [...values].sort((a, b) => a - b)[
      Math.min(values.length - 1, Math.ceil(values.length * p) - 1)
    ];
  const { SEMANTIC_FLOOR, KEYWORD_FLOOR } = config();
  let report = [
    '# Retriever evaluation',
    '',
    `Generated ${new Date().toISOString()} with Node ${process.version}, real **${MODEL}** at revision ${MODEL_REVISION},`,
    'q8 CLS pooling, normalized 384 dimensions. Query prefix is applied only to queries.',
    `Chunker: ${CHUNKER_VERSION}. Confidence floors: cosine **${SEMANTIC_FLOOR}**, keyword **${KEYWORD_FLOOR}**.`,
    '',
    `20 synthetic Markdown documents and one two-page synthetic PDF with ${queries.length} labelled queries.`,
    'Runs reset an isolated _test database.',
    '',
    '',
  ].join('\n');
  report +=
    '| Mode | Recall@5 | MRR | No-match precision | No-match recall | Locator correctness | p50 ms | p95 ms |\n|---|---:|---:|---:|---:|---:|---:|---:|\n';
  for (const mode of modes) {
    const rows = records[mode],
      positive = rows.filter((r) => !r.expectedNoMatch),
      predicted = rows.filter((r) => r.noMatch),
      negative = rows.filter((r) => r.expectedNoMatch),
      tp = negative.filter((r) => r.noMatch).length;
    const ms = rows.map((r) => r.ms);
    const metrics = [
      ratio(positive.filter((r) => r.rank > 0).length, positive.length),
      ratio(positive.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0), positive.length),
      ratio(tp, predicted.length),
      ratio(tp, negative.length),
      ratio(positive.filter((r) => r.locator).length, positive.length),
    ].map((value) => value.toFixed(3));
    report += `| ${mode} | ${metrics.join(' | ')} | ${percentile(ms, 0.5).toFixed(2)} | ${percentile(ms, 0.95).toFixed(2)} |\n`;
  }
  const ingestRate = ((chunks * 1000) / ingestMs).toFixed(2);
  report += [
    '',
    `Initial ingest loaded ${chunks} chunks in ${(ingestMs / 1000).toFixed(2)} seconds (${ingestRate} chunks/s), including cold model load.`,
    `Peak process RSS was ${(rssPeak / 1024 / 1024).toFixed(1)} MiB (kernel maxRSS plus 25 ms and per-operation samples).`,
    'Search timing includes query embedding and SQL.',
    '',
    `Scope assertions passed ${scopeChecks}/${scopeChecks}. Update and delete assertions passed ${lifecycleChecks}/${lifecycleChecks}.`,
    'No-match metrics include all answerable cases, five unanswerable queries and one deleted-source query.',
    'Locator correctness requires a top-five hit on the expected source and its labelled section or page.',
    '',
    '## Synthetic evaluation ranks',
    '',
    'The tables rank the expected source, including low-confidence hits. A dash means the source did not rank',
    'or the query has no expected source. The no-match flag marks an empty response.',
    '',
  ].join('\n');
  // One subsection per category keeps each table under the chunker's 3,000 characters (RAG-CONTENT.md).
  const categories = [...new Set(records.hybrid.map((r) => r.category))];
  for (const category of categories) {
    report += `\n### Synthetic evaluation ranks for ${category} queries\n\n` +
      '| Category | Query | keyword rank / no_match | semantic rank / no_match | hybrid rank / no_match |\n|---|---|---|---|---|\n';
    for (let i = 0; i < records.hybrid.length; i++) {
      const r = records.hybrid[i];
      if (r.category !== category) continue;
      const ranks = modes.map((m) => `${records[m][i].rank || '–'} / ${records[m][i].noMatch}`);
      report += `| ${r.category} | ${r.query.replaceAll('|', '\\|')} | ${ranks.join(' | ')} |\n`;
    }
  }
  const positives = confidence.filter((q) => !q.negative);
  const negatives = confidence.filter((q) => q.negative);
  const fraction = (rows: typeof confidence, matches: (row: (typeof confidence)[number]) => boolean) =>
    `${rows.filter(matches).length}/${rows.length}`;
  const mrr = ratio(positives.reduce((sum, q) => sum + (q.rank ? 1 / q.rank : 0), 0), positives.length);
  const confidenceReport = [
    '| Found | Cited | R@1 | R@5 | MRR | Low-confidence responses | Unanswerable rejected |',
    '|---:|---:|---:|---:|---:|---:|---:|',
    `| ${fraction(positives, (q) => q.found)} | ${fraction(positives, (q) => q.cited)} | ` +
      `${fraction(positives, (q) => q.rank === 1)} | ${fraction(positives, (q) => q.rank > 0 && q.rank <= 5)} | ` +
      `${mrr.toFixed(3)} | ${fraction(confidence, (q) => q.low)} | ${fraction(negatives, (q) => q.rejected)} |`,
  ].join('\n');
  report += '\n## Hybrid confidence regression\n\n' +
    'Found and cited use default search. Ranking metrics request 20 hits. An answer must match the labelled source\n' +
    'and any specified locator. Rejection counts empty or all-low-confidence responses.\n\n' + confidenceReport + '\n';
  await writeFile(outFile, report);
  console.log(report.split('\n').slice(0, 18).join('\n'));
  console.log(confidenceReport);
  console.log(
    `Evaluation completed: ${queries.length} queries, ${scopeChecks} scope and ${lifecycleChecks} lifecycle assertions. Results: ${outFile}`,
  );
} finally {
  clearInterval(memory);
  await stopJobBoss();
  await pool.end();
}
