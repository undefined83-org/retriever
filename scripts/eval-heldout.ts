import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { requireTestDatabase } from '../tests/database';
import { EMBEDDING_VERSION, MODEL, MODEL_REVISION } from '../src/lib/server/config';
if (!requireTestDatabase()) throw new Error('Held-out evaluation cannot skip');
delete process.env.EMBEDDER;
const { pool } = await import('../src/lib/server/db');
const { migrate } = await import('../src/lib/server/migrations');
const { newToken, hashToken } = await import('../src/lib/server/auth');
const { ingest } = await import('../src/lib/server/lifecycle');
const { parseDocument } = await import('../src/lib/server/parser');
const { runOneJob } = await import('../src/lib/server/worker');
const { installJobs, stopJobBoss } = await import('../src/lib/server/jobs');
const { search } = await import('../src/lib/server/search');
const { embed } = await import('../src/lib/server/embedder');
const calibrate = process.argv.includes('--calibrate');
type Query = {
  id: string;
  split: string;
  query: string;
  expected: string[];
  absent_evidence: boolean;
};
type Observation = {
  id: string;
  absent: boolean;
  expected: string[];
  best: number;
  gold: number | null;
  candidates: { doc: string; cosine: number; keyword: number }[];
};
const manifest = JSON.parse(await readFile('eval/heldout/manifest.json', 'utf8'));
for (const [file, digest] of Object.entries(manifest.sha256))
  assert.equal(
    createHash('sha256')
      .update(await readFile('eval/heldout/' + file))
      .digest('hex'),
    digest,
    'Frozen benchmark changed',
  );
const queries: Query[] = JSON.parse(await readFile('eval/heldout/queries.json', 'utf8'));
const corpus = String(await readFile('eval/heldout/corpus.jsonl', 'utf8'))
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as { id: string; title: string; text: string });
try {
  await migrate();
  await installJobs();
  await pool.query('TRUNCATE principal,collection CASCADE');
  const token = newToken(),
    p = (
      await pool.query('INSERT INTO principal(name,token_sha256) VALUES($1,$2) RETURNING id', [
        'heldout-reader',
        hashToken(token),
      ])
    ).rows[0];
  const principal = { id: p.id, name: 'heldout-reader', token };
  const c = (
    await pool.query("INSERT INTO collection(name) VALUES('heldout-scifact') RETURNING id")
  ).rows[0];
  await pool.query('INSERT INTO "grant" VALUES($1,$2,$3)', [p.id, c.id, 'write']);
  const idToDoc = new Map<string, string>();
  const started = performance.now();
  for (const doc of corpus) {
    const parsed = await parseDocument(Buffer.from(doc.title + '\n\n' + doc.text), 'text/plain');
    const receipt = await ingest(
      principal,
      {
        collection: 'heldout-scifact',
        title: doc.title,
        origin: 'https://huggingface.co/datasets/BeIR/scifact#' + doc.id,
        external_key: doc.id,
        kind: 'text',
      },
      parsed,
    );
    idToDoc.set(receipt.source_id, doc.id);
    await runOneJob();
    assert.equal(
      (await pool.query('SELECT status FROM job WHERE id=$1', [receipt.job_id])).rows[0].status,
      'succeeded',
    );
  }
  console.log(
    `Held-out corpus indexed: ${corpus.length} documents in ${((performance.now() - started) / 1000).toFixed(2)}s; real CLS q8 model.`,
  );
  const observations: Observation[] = [];
  process.env.SEMANTIC_FLOOR = '-1';
  for (const q of queries.filter((q) => q.split === (calibrate ? 'calibration' : 'test'))) {
    const result = await search(principal, {
      query: q.query,
      collections: ['heldout-scifact'],
      mode: 'semantic',
      top_k: 50,
    });
    const candidates = result.results.map((r) => ({
      doc: idToDoc.get(r.source_id)!,
      cosine: r.scores.semantic!,
      keyword: r.scores.keyword,
    }));
    const vector = await embed(q.query, true);
    const gold = q.absent_evidence
      ? null
      : (
          await pool.query(
            `SELECT max(1-(ch.embedding<=>$1::vector)) AS cosine FROM chunk ch JOIN source s ON s.id=ch.source_id AND s.current_version=ch.version WHERE s.collection_id=$2 AND s.external_key=ANY($3::text[])`,
            [JSON.stringify(vector), c.id, q.expected],
          )
        ).rows[0].cosine;
    observations.push({
      id: q.id,
      absent: q.absent_evidence,
      expected: q.expected,
      best: candidates[0]?.cosine ?? -1,
      gold,
      candidates,
    });
  }
  const metrics = (floor: number) => {
    const positives = observations.filter((q) => !q.absent),
      negatives = observations.filter((q) => q.absent);
    const recall =
      positives.reduce((sum, q) => {
        const top = q.candidates.filter((c) => c.cosine >= floor).slice(0, 5);
        const found = new Set(top.map((c) => c.doc));
        return sum + q.expected.filter((id) => found.has(id)).length / q.expected.length;
      }, 0) / positives.length;
    const acceptedPos = positives.filter((q) => q.best >= floor).length / positives.length;
    const rejectedNeg = negatives.filter((q) => q.best < floor).length / negatives.length;
    return {
      floor,
      recall_at_5: recall,
      answerable_acceptance: acceptedPos,
      absent_rejection: rejectedNeg,
      balanced_accuracy: (acceptedPos + rejectedNeg) / 2,
    };
  };
  const distribution = (xs: number[]) => {
    const s = xs.sort((a, b) => a - b);
    return {
      n: s.length,
      min: s[0],
      p05: s[Math.floor((s.length - 1) * 0.05)],
      p50: s[Math.floor((s.length - 1) * 0.5)],
      p95: s[Math.floor((s.length - 1) * 0.95)],
      max: s.at(-1),
      histogram: Array.from({ length: 20 }, (_, i) => ({
        from: i / 20,
        to: (i + 1) / 20,
        count: s.filter((x) => x >= i / 20 && (x < (i + 1) / 20 || (i === 19 && x === 1))).length,
      })),
    };
  };
  if (calibrate) {
    const sweep = Array.from({ length: 71 }, (_, i) =>
      metrics(Number((0.2 + i * 0.01).toFixed(2))),
    );
    const best = [...sweep].sort(
      (a, b) => b.balanced_accuracy - a.balanced_accuracy || a.floor - b.floor,
    )[0];
    await writeFile(
      'eval/heldout/CALIBRATION.json',
      JSON.stringify(
        {
          embedding_version: EMBEDDING_VERSION,
          query_digest: manifest.sha256['queries.json'],
          selection:
            'Maximize balanced answerable acceptance / absent-gold rejection; ties prefer lower floor. Calibration only; test not scored.',
          selected_floor: best.floor,
          metrics: best,
          sweep,
          observations,
        },
        null,
        2,
      ) + '\n',
    );
    console.log('Calibration only; no test queries scored:', JSON.stringify(best));
  } else {
    const calibration = JSON.parse(await readFile('eval/heldout/CALIBRATION.json', 'utf8'));
    assert.equal(calibration.embedding_version, EMBEDDING_VERSION);
    assert.equal(calibration.query_digest, manifest.sha256['queries.json']);
    const gold = distribution(observations.filter((q) => !q.absent).map((q) => q.gold!)),
      absent = distribution(observations.filter((q) => q.absent).map((q) => q.best));
    const sizes = (await pool.query('SELECT length(text)::int AS n FROM chunk')).rows.map(
      (r) => r.n,
    );
    const scores = [metrics(-1), metrics(0.55), metrics(calibration.selected_floor)];
    const output = {
      model: MODEL,
      revision: MODEL_REVISION,
      embedding_version: EMBEDDING_VERSION,
      queries: observations.length,
      skipped: 0,
      metrics: scores,
      distributions: { relevant_gold_cosines: gold, absent_best_cosines: absent },
      chunk_chars: distribution(sizes),
      observations,
    };
    await writeFile('eval/heldout/TEST-RESULTS.json', JSON.stringify(output, null, 2) + '\n');
    const rows = scores
      .map(
        (m) =>
          `| ${m.floor < 0 ? 'disabled' : m.floor} | ${m.recall_at_5.toFixed(3)} | ${m.answerable_acceptance.toFixed(3)} | ${m.absent_rejection.toFixed(3)} |`,
      )
      .join('\n');
    const dist = (name: string, d: ReturnType<typeof distribution>) =>
      `| ${name} | ${d.n} | ${d.min.toFixed(3)} | ${d.p05.toFixed(3)} | ${d.p50.toFixed(3)} | ${d.p95.toFixed(3)} | ${d.max!.toFixed(3)} |`;
    const report = `\n\n## Public held-out SciFact evaluation\n\nFrozen at commit 0c5c2d6 before measurements: ${corpus.length} public abstracts, 60 calibration queries (40 answerable / 20 absent gold), 150 separate held-out queries (100 answerable / 50 absent gold). Calibration uses train qrels and disjoint gold documents; test uses published test qrels. CC BY-NC 2.0 non-commercial terms and attribution, archive/file digests and negative construction: [heldout/LICENSE.md](heldout/LICENSE.md), [manifest](heldout/manifest.json). Corpus is retrieved evidence, never medical guidance. Published claims are paraphrastic retrieval queries; no hand-written query was tuned on test scores. Negative labels remove known gold evidence; qrels do not rule out alternative evidence.\n\nModel ${MODEL} at ${MODEL_REVISION}, **CLS** pooling, q8, normalized; version ${EMBEDDING_VERSION}. Original .55 floor is frozen as a baseline. CLS threshold **${calibration.selected_floor}** was selected and committed using calibration only (balanced acceptance/rejection, lower threshold tie-break). The original synthetic corpus never selects this threshold. Do not adjust it using these held-out results. Chunks: ${sizes.length}; median ${[...sizes].sort((a, b) => a - b)[Math.floor(sizes.length / 2)]} chars, max ${Math.max(...sizes)} chars, real article abstracts chunked at the normal 3000/450 settings.\n\n| Cosine floor | Held-out recall@5 | Answerable acceptance | Absent-gold rejection |\n|---|---:|---:|---:|\n${rows}\n\nRecall is mean gold-document recall over 100 answerable queries, deduplicating document IDs in the five returned chunks; strict cosine filtering only (no keyword rescue, no credit for below-floor fallback). Disabling the floor still returns at most five chunks. Production separately flags below-floor fallback results low_confidence=true with no_match=false for nonempty results (no_match=true means empty results only) rather than hiding them; those hits must not be presented as evidence.\n\n| Cosine distribution | n | min | p05 | median | p95 | max |\n|---|---:|---:|---:|---:|---:|---:|\n${dist('Best annotated relevant chunk', gold)}\n${dist('Best hit when gold evidence absent', absent)}\n\nFull per-query ranks and both 0.05-width histograms: [TEST-RESULTS.json](heldout/TEST-RESULTS.json). Distributions overlap; a threshold is not a truth classifier. Evaluation completed: **150 held-out queries, 0 skipped**, in addition to 60 calibration queries; real Postgres/pgvector and real model.\n`;
    const prior = await readFile('eval/RESULTS.md', 'utf8');
    await writeFile(
      'eval/RESULTS.md',
      prior.split('\n\n## Public held-out SciFact evaluation')[0] + report,
    );
    console.log(report);
  }
} finally {
  await stopJobBoss();
  await pool.end();
}
