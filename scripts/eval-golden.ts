// Golden-set evaluation on our real documentation (retriever#10).
//
// Rebuilds production search offline for each candidate embedding model:
// production chunker and title/heading embedding prefix (counted with the
// candidate's own tokenizer), Postgres websearch/ts_rank_cd keyword leg,
// brute-force cosine semantic leg (top 50 each), reciprocal-rank fusion (k=60),
// the adaptive result count and the low-confidence flag. Each model gets its own
// floor, picked by the live calibration rule (scripts/ci/floor-calibrate.mjs) on
// the same calibration half. It reports R@1/R@5/MRR over the top 20, found and
// citable answers in the default response, per project, and query-embedding
// latency on one ONNX thread (the pod's CPU limit).
//
//   tsx scripts/eval-golden.ts --corpus corpus.jsonl [--golden eval/golden/product-docs/questions.jsonl]
//     [--unanswerable eval/golden/product-docs/unanswerable.jsonl]
//     [--models bge-small,bge-base] [--rerankers bge-reranker-base] [--colbert]
//     [--colbert-candidates 10,20,50] [--cache DIR] [--out FILE]
//     [--weighted --confidence-scores scores.jsonl]
//
// corpus.jsonl is an export of the live collection (eval/golden/README.md); never commit it.
// Needs TEST_DATABASE_URL for the keyword leg only; it writes no tables.
// Memory per model: scripts/eval-footprint.ts.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import {
  AutoModel,
  AutoModelForSequenceClassification,
  AutoTokenizer,
  env,
  pipeline,
} from '@huggingface/transformers';
import { chunkPages, embeddingText, type Page } from '../src/lib/server/chunker';
import { pickFloor, isHeldOut, flaggedShare } from './ci/floor-calibrate.mjs';
import { MODELS, RERANKERS, type ModelSpec } from './eval-models';
import { lateInteractionRuns, rerankConfidence } from './eval-colbert';
import { hybrid, type Keyword, type Ranked } from './eval-hybrid';
import { adaptiveCut, ADAPTIVE } from '../src/lib/server/adaptive';
import { config, LIMITS } from '../src/lib/server/config';
import { writeConfidenceScores } from './eval-confidence';
const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const corpusFile = arg('corpus');
if (!corpusFile) throw new Error('--corpus is required');
const goldenFile = arg('golden', 'eval/golden/product-docs/questions.jsonl')!;
const unanswerableFile = arg('unanswerable', 'eval/golden/product-docs/unanswerable.jsonl')!;
const [chunkChars, overlap] = (arg('chunk') ?? '').split(',').map(Number); // e.g. --chunk 1500,225 (LIMITS is as const)
if (chunkChars) Object.assign(LIMITS as { chunkChars: number; overlap: number }, { chunkChars, overlap });
const cacheDir = path.resolve(arg('cache', '.eval-cache')!);
const outFile = arg('out', 'eval/golden/RESULTS.md')!;
const modelIds = (arg('models', 'bge-small') ?? '').split(',').filter(Boolean);
const rerankIds = (arg('rerankers', '') ?? '').split(',').filter(Boolean);
// Rerank sweep: chunks scored per search, pair token budgets, ONNX threads (1 = the pod's CPU limit).
const rerankCandidates = (arg('rerank-candidates', '20') ?? '20').split(',').map(Number);
const rerankLengths = (arg('rerank-max-length', '512') ?? '512').split(',').map(Number);
const rerankThreads = Number(arg('rerank-threads', '1'));
/** Late-interaction rerank and how many candidates it scores (MaxSim is cheap, so up to 50). */
const colbert = process.argv.includes('--colbert');
const colbertCandidates = (arg('colbert-candidates', '10') ?? '10').split(',').map(Number);
if (colbertCandidates.some((c) => !Number.isInteger(c) || c < 1 || c > 50))
  throw new Error('--colbert-candidates must be 1 to 50');
if (rerankCandidates.some((c) => !Number.isInteger(c) || c < 1 || c > 20))
  throw new Error('--rerank-candidates must be 1 to 20 (the ranking reported is the top 20)');
/** `and` every word (websearch); `or` any word; `and-or` all then any; `and-fallback` any only if none has all. */
const keywordMode = arg('keyword', 'and');
const weighted = process.argv.includes('--weighted'); // rank on title A, headings B, text C (migration 007)
const confidenceScores = arg('confidence-scores');
if (confidenceScores && (!weighted || keywordMode !== 'and' || modelIds.join(',') !== 'bge-small'))
  throw new Error('--confidence-scores requires --weighted --keyword and --models bge-small');
const OR_TSQUERY = `NULLIF(replace(plainto_tsquery('english',$1)::text,' & ',' | '),'')::tsquery`;
const TSQUERY =
  keywordMode === 'or'
    ? `NULLIF(replace(plainto_tsquery('english',$1)::text,' & ',' | '),'')::tsquery`
    : `websearch_to_tsquery('english',$1)`;
await mkdir(cacheDir, { recursive: true });
env.cacheDir = path.join(cacheDir, 'hf');
env.localModelPath = path.resolve(config().MODELS_DIR);
env.allowRemoteModels = true;
type Source = { external_key: string; title: string; format?: string; pages: Page[] };
type Golden = { id: string; q: string; answers: string[]; evidence?: string; style: string; section?: string };
const sources: Source[] = (await readFile(corpusFile, 'utf8'))
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const golden: Golden[] = (await readFile(goldenFile, 'utf8'))
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
/** Optional unanswerable questions (`answers: []`) for calibrating the semantic floor. */
const negativesFile = arg('negatives');
const negatives: Golden[] = negativesFile
  ? (await readFile(negativesFile, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  : [];
const unanswerable: { id: string; q: string }[] = existsSync(unanswerableFile)
  ? (await readFile(unanswerableFile, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  : [];
/** A question's project: the group/project of its first answer page. */
const projectOf = (g: Golden) => g.answers[0]?.split('/').slice(0, 2).join('/') ?? '?';
const keys = new Set(sources.map((s) => s.external_key));
// --skip-missing: drop questions whose answer page left the live corpus (the export is newer than the set).
if (process.argv.includes('--skip-missing')) {
  const before = golden.length;
  golden.splice(0, golden.length, ...golden.filter((g) => g.answers.every((a) => keys.has(a))));
  console.error(`--skip-missing: dropped ${before - golden.length} of ${before} questions`);
}
for (const g of golden)
  for (const a of g.answers) if (!keys.has(a)) throw new Error(`Unknown answer page ${a}`);
// Chunks exactly as production makes them; `page` is the source. The embedded text (title and
// heading prefix) depends on each model's tokenizer, so it is built per model.
type C = { id: number; page: string; title: string; text: string; heading_path: string[]; pageNo: number | null };
const chunks: C[] = [];
for (const s of sources)
  for (const c of chunkPages(s.pages, s.format ?? 'markdown'))
    chunks.push({
      id: chunks.length,
      page: s.external_key,
      title: s.title,
      text: c.text,
      heading_path: c.heading_path,
      pageNo: c.page,
    });
/** Production's adaptive-count key: the source and its page number (PDF pages differ). */
const pageKey = (id: number) => `${chunks[id].page}:${chunks[id].pageNo ?? ''}`;
const corpusDigest = createHash('sha256')
  .update(chunks.map((c) => [c.page, c.title, ...c.heading_path, c.text].join('\0')).join('\0'))
  .digest('hex')
  .slice(0, 16);
console.error(`${sources.length} pages, ${chunks.length} chunks, ${golden.length} questions, corpus ${corpusDigest}`);
// Keyword leg: Postgres English FTS, as production (websearch_to_tsquery, ts_rank_cd, top 50).
/** Per question: the keyword leg's top 50, and nonzero scores for the unweighted chunk text. */
async function keywordLeg(questions: string[]): Promise<Keyword[]> {
  const file = path.join(cacheDir, `keyword5-${keywordMode}${weighted ? '-w' : ''}-${corpusDigest}-${hash(questions.join('\0'))}.json`);
  if (existsSync(file)) return JSON.parse(await readFile(file, 'utf8'));
  const db = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await db.connect();
  try {
    await db.query('BEGIN');
    // tsv: the chunk text only (production chunk.tsv, the confidence signal); rank_tsv: what the leg ranks on.
    await db.query('CREATE TEMP TABLE eval_chunk (id int PRIMARY KEY, tsv tsvector, rank_tsv tsvector) ON COMMIT DROP');
    const w = (col: string, weight: string) => `setweight(to_tsvector('english', t.${col}), '${weight}')`;
    const gap = `(quote_literal(chr(1)) || ':1')::tsvector`; // keeps a phrase inside one field, as migration 007
    const rank = weighted ? [w('title', 'A'), w('heading', 'B'), w('text', 'C')].join(` || ${gap} || `) : `to_tsvector('english', t.text)`;
    for (let i = 0; i < chunks.length; i += 200) {
      const part = chunks.slice(i, i + 200);
      const cols = [part.map((c) => c.id), part.map((c) => c.text), part.map((c) => c.title), part.map((c) => c.heading_path.join(' '))];
      await db.query(
        `INSERT INTO eval_chunk SELECT t.id, to_tsvector('english', t.text), ${rank}
         FROM unnest($1::int[], $2::text[], $3::text[], $4::text[]) AS t(id, text, title, heading)`,
        cols,
      );
    }
    const out: Keyword[] = [];
    const scored = async (q: string) =>
      (
        await db.query<{ id: number; keyword: number }>(
          `SELECT id, ts_rank_cd(tsv, websearch_to_tsquery('english',$1)) AS keyword
           FROM eval_chunk WHERE ts_rank_cd(tsv, websearch_to_tsquery('english',$1)) > 0`,
          [q],
        )
      ).rows.map((r): [number, number] => [r.id, r.keyword]);
    const leg = async (q: string, tsq: string) =>
      (
        await db.query(
          `SELECT id FROM eval_chunk WHERE rank_tsv @@ ${tsq} ORDER BY ts_rank_cd(rank_tsv, ${tsq}) DESC, id LIMIT 50`,
          [q],
        )
      ).rows.map((r) => r.id as number);
    for (const q of questions) {
      if (keywordMode !== 'and-or' && keywordMode !== 'and-fallback') {
        out.push({ top: await leg(q, TSQUERY), scored: await scored(q) });
        continue;
      }
      // All words first; `and-or` fills with any-word chunks, `and-fallback` (keyword mode, #32) only when none.
      const all = await leg(q, `websearch_to_tsquery('english',$1)`);
      const fill = keywordMode === 'and-or' || !all.length ? await leg(q, OR_TSQUERY) : [];
      out.push({ top: [...new Set([...all, ...fill])].slice(0, 50), scored: await scored(q) });
    }
    await db.query('ROLLBACK');
    await writeFile(file, JSON.stringify(out));
    return out;
  } finally {
    await db.end();
  }
}
function hash(s: string) {
  return createHash('sha256').update(s).digest('hex').slice(0, 12);
}
type Embedder = (texts: string[]) => Promise<Float32Array[]>;
async function loadEmbedder(m: ModelSpec, threads?: number): Promise<Embedder> {
  const dtype = m.dtype ?? 'q8';
  const session_options = threads ? { intraOpNumThreads: threads, interOpNumThreads: 1 } : undefined;
  if (m.pooling === 'sentence_embedding') {
    const tokenizer = await AutoTokenizer.from_pretrained(m.repo, { revision: m.revision });
    const model = await AutoModel.from_pretrained(m.repo, { dtype, device: 'cpu', session_options, revision: m.revision } as never);
    return async (texts) => {
      const inputs = await tokenizer(texts, { padding: true, truncation: true });
      const { sentence_embedding } = await model(inputs);
      return split(sentence_embedding.normalize(2, -1) as never);
    };
  }
  const extractor = await pipeline('feature-extraction', m.repo, {
    dtype,
    device: 'cpu',
    session_options,
    revision: m.revision,
  } as never);
  return async (texts) =>
    split((await extractor(texts, { pooling: m.pooling, normalize: true, truncation: true } as never)) as never);
}
function split(t: { data: Float32Array | number[]; dims: number[] }): Float32Array[] {
  const [n, d] = t.dims;
  const data = Float32Array.from(t.data as ArrayLike<number>);
  return Array.from({ length: n }, (_, i) => data.subarray(i * d, (i + 1) * d));
}
async function embedAll(m: ModelSpec, e: Embedder, texts: string[], kind: string, batch = 8) {
  // Keyed on everything that changes the vectors: model, revision, precision, pooling, texts.
  const file = path.join(
    cacheDir,
    `${m.id}-${hash([m.repo, m.revision ?? 'main', m.dtype ?? 'q8', m.pooling, batch].join('|'))}-${kind}-${hash(texts.join('\0'))}.bin`,
  );
  if (existsSync(file)) {
    const buf = await readFile(file);
    const all = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    const d = all.length / texts.length;
    return { vectors: Array.from({ length: texts.length }, (_, i) => all.subarray(i * d, (i + 1) * d)), ms: NaN };
  }
  const out: Float32Array[] = [];
  const t0 = performance.now();
  for (let i = 0; i < texts.length; i += batch) {
    out.push(...(await e(texts.slice(i, i + batch))));
    if (kind === 'docs' && i % 200 === 0) console.error(`  ${m.id} ${i}/${texts.length}`);
  }
  const ms = performance.now() - t0;
  const flat = new Float32Array(out.length * out[0].length);
  out.forEach((v, i) => flat.set(v, i * v.length));
  await writeFile(file, Buffer.from(flat.buffer));
  return { vectors: out, ms };
}
type Metrics = { r1: number; r5: number; r10: number; mrr: number };
/** Rank of the answer chunk among the returned chunks. */
function pageMetrics(rankings: number[][]): Metrics & { perQ: (number | null)[] } {
  const perQ = rankings.map((ids, qi) => {
    const rank = ids.findIndex((id) => need[qi].has(id));
    return rank < 0 ? null : rank + 1;
  });
  const n = perQ.length;
  const at = (k: number) => perQ.filter((r) => r !== null && r <= k).length / n;
  return { r1: at(1), r5: at(5), r10: at(10), mrr: perQ.reduce<number>((s, r) => s + (r ? 1 / r : 0), 0) / n, perQ };
}
/** Share of questions whose answer chunk is among the returned chunks, and the mean count returned. */
function strategy(returned: number[][]) {
  const found = returned.filter((ids, qi) => ids.some((id) => need[qi].has(id))).length;
  return { found: found / returned.length, avg: returned.reduce((s, r) => s + r.length, 0) / returned.length };
}
// The answer chunk: a chunk whose text holds the question's evidence quote (whitespace collapsed),
// as the live golden check does. Without a quote, any chunk of an answer page counts.
const squash = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase();
const squashed = chunks.map((c) => squash(c.text));
const need: Set<number>[] = golden.map((g) => {
  const e = g.evidence ? squash(g.evidence) : null;
  return new Set(
    chunks
      .filter((c, id) => (e ? squashed[id].includes(e) : g.answers.includes(c.page)))
      .map((c) => c.id),
  );
});
const unmatched = need.filter((n) => n.size === 0).length;
if (unmatched) console.error(`${unmatched} questions have no chunk holding their evidence; they count as misses`);
const keyword = await keywordLeg(golden.map((g) => g.q));
const negKeyword = unanswerable.length ? await keywordLeg(unanswerable.map((g) => g.q)) : [];
const report: string[] = [];
const fmt = (x: number) => x.toFixed(3);
const pct = (x: number) => (100 * x).toFixed(1) + '%';
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];
report.push(
  `# Golden-set model evaluation\n\nGenerated ${new Date().toISOString()} on ${sources.length} live product-docs pages (${chunks.length} chunks, production chunker, title and heading prefix embedded as production does), ${golden.length} questions${unanswerable.length ? ` and ${unanswerable.length} unanswerable ones` : ''}. Ranking = production hybrid (semantic top 50 + Postgres keyword top 50, RRF k=60). R@1, R@5 and MRR rank the answer chunk (the one holding the question's evidence quote) in the top 20, as the live golden job does with top_k 20. Found and citable use the default response: the adaptive count (margin ${ADAPTIVE.margin}) and, per hit, the low-confidence flag (cosine below the model's floor and no keyword score). Each model's floor is picked by the live rule: the highest floor flagging at most 10% of the calibration half's answer hits.\n`,
);
const modelRows: string[] = [];
const strategyRows: string[] = [];
const rerankRows: string[] = [];
const cliffRows: string[] = []; // #32 P1.5: kept chunks with a rerank score, citable under the rerank rule
const styleRows: string[] = [];
const projectRows: string[] = [];
const missRows: string[] = [];
const kwm = pageMetrics(keyword.map((k) => k.top.slice(0, 20)));
modelRows.push(`| keyword only (Postgres FTS) | – | – | ${pct(kwm.r1)} | ${pct(kwm.r5)} | ${fmt(kwm.mrr)} | – | – | – | – | – | – |`);
const perModel: Record<string, { ranked: Ranked[][] }> = {};
for (const id of modelIds) {
  const m = MODELS.find((x) => x.id === id);
  if (!m) throw new Error(`Unknown model ${id}`);
  console.error(`Model ${m.id}`);
  const tok = await AutoTokenizer.from_pretrained(m.repo, { revision: m.revision });
  const count = (t: string) => tok.encode(t, { add_special_tokens: false }).length;
  const e = await loadEmbedder(m, confidenceScores ? config().ONNX_THREADS : undefined);
  const docs = await embedAll(
    m,
    e,
    chunks.map((c) => m.doc + embeddingText(c.title, c, count)),
    'docs',
    confidenceScores ? 1 : 8,
  );
  const qs = await embedAll(m, e, golden.map((g) => m.query + g.q), 'queries', 1);
  // Query latency as the pod sees it: one ONNX thread, one query at a time, after a warm-up.
  const one = await loadEmbedder(m, 1);
  await one([m.query + 'warm up']);
  const qTimes: number[] = [];
  for (const g of golden.slice(0, 50)) {
    const t = performance.now();
    await one([m.query + g.q]);
    qTimes.push(performance.now() - t);
  }
  const ranked = qs.vectors.map((qv, qi) => hybrid(qv, docs.vectors, keyword[qi]));
  perModel[m.id] = { ranked };
  const top20 = ranked.map((r) => r.slice(0, 20));
  const hm = pageMetrics(top20.map((r) => r.map((x) => x.id)));
  // The model's floor, by the live calibration rule on the same calibration half.
  const answerHit = (qi: number) => top20[qi].find((x) => need[qi].has(x.id));
  const calibration = golden
    .map((g, qi) => ({ g, h: answerHit(qi) }))
    .filter((x) => x.h && !isHeldOut(x.g.id))
    .map((x) => x.h!);
  const heldOut = golden
    .map((g, qi) => ({ g, h: answerHit(qi) }))
    .filter((x) => x.h && isHeldOut(x.g.id))
    .map((x) => x.h!);
  // When no floor in [0.3, 0.95] meets the live rule, the live calibrator selects nothing; the
  // rows are then computed at 0.3 and say so.
  const picked = pickFloor(calibration);
  const floor = picked ?? 0.3;
  const flagged = (x: Ranked) => x.semantic < floor && x.keyword === 0;
  const cut = (r: Ranked[]) =>
    adaptiveCut(r.map((x) => ({ key: pageKey(x.id), score: x.semantic, item: x }))).kept.map((x) => x.item);
  const shown = ranked.map(cut);
  const per = golden.map((g, qi) => ({
    project: projectOf(g),
    rank: hm.perQ[qi],
    found: shown[qi].some((x) => need[qi].has(x.id)),
    cited: shown[qi].some((x) => need[qi].has(x.id) && !flagged(x)),
  }));
  const share = (xs: typeof per, f: (p: (typeof per)[number]) => boolean) => xs.filter(f).length / (xs.length || 1);
  let rejected = 0;
  const negativeRanked: Ranked[][] = [];
  if (unanswerable.length) {
    const nq = await embedAll(m, e, unanswerable.map((g) => m.query + g.q), 'queries', 1);
    for (const [ni, qv] of nq.vectors.entries()) {
      const ranking = hybrid(qv, docs.vectors, negKeyword[ni]);
      negativeRanked.push(ranking);
      const s = cut(ranking);
      if (s.length && s.every(flagged)) rejected++;
    }
  }
  if (confidenceScores)
    await writeConfidenceScores({
      out: confidenceScores, golden, unanswerable, ranked, negativeRanked, chunks, need, cut, isHeldOut, cacheDir, corpusDigest,
    });
  modelRows.push(
    `| ${m.id} (${m.repo}) | ${m.params} | ${docs.vectors[0].length} | ${pct(hm.r1)} | ${pct(hm.r5)} | ${fmt(hm.mrr)} | ${pct(share(per, (p) => p.found))} | ${pct(share(per, (p) => p.cited))} | ${picked === null ? 'none qualifies (0.30 used)' : floor.toFixed(2)} (held-out flagged ${pct(flaggedShare(heldOut, floor))}) | ${unanswerable.length ? `${rejected}/${unanswerable.length}` : '–'} | ${(shown.reduce((s, r) => s + r.length, 0) / shown.length).toFixed(1)} | ${median(qTimes).toFixed(0)} ms |`,
  );
  for (const project of [...new Set(per.map((p) => p.project))].sort()) {
    const sub = per.filter((p) => p.project === project);
    projectRows.push(
      `| ${m.id} | ${project} | ${sub.length} | ${pct(share(sub, (p) => p.found))} | ${pct(share(sub, (p) => p.rank !== null && p.rank <= 5))} | ${pct(share(sub, (p) => p.cited))} | ${sub.filter((p) => !p.found).length} |`,
    );
  }
  if (m.id === modelIds[0])
    for (const [qi, p] of per.entries())
      if (!p.found) missRows.push(`| ${p.project} | ${golden[qi].id} | ${golden[qi].answers[0]} | ${p.rank ?? '–'} |`);
  for (const style of [...new Set(golden.map((g) => g.style))].sort()) {
    const idx = golden.map((g, i) => (g.style === style ? i : -1)).filter((i) => i >= 0);
    const sub = idx.map((i) => hm.perQ[i]);
    const r1 = sub.filter((r) => r === 1).length / sub.length;
    const mrr = sub.reduce<number>((s, r) => s + (r ? 1 / r : 0), 0) / sub.length;
    styleRows.push(`| ${m.id} | ${style} | ${sub.length} | ${pct(r1)} | ${fmt(mrr)} |`);
  }
  for (const k of [5, 8, 10]) {
    const s = strategy(ranked.map((r) => r.slice(0, k).map((x) => x.id)));
    strategyRows.push(`| ${m.id} | fixed ${k} | ${pct(s.found)} | ${s.avg.toFixed(1)} |`);
  }
  for (const margin of [0.03, 0.05, 0.07, 0.1]) {
    const s = strategy(
      ranked.map((r) =>
        adaptiveCut(
          r.map((x) => ({ key: pageKey(x.id), score: x.semantic, item: x.id })),
          { ...ADAPTIVE, margin },
        ).kept.map((x) => x.item),
      ),
    );
    strategyRows.push(`| ${m.id} | adaptive, semantic margin ${margin} | ${pct(s.found)} | ${s.avg.toFixed(1)} |`);
  }
}
for (const spec of rerankIds) {
  const r = RERANKERS.find((x) => x.id === spec);
  if (!r) throw new Error(`Unknown reranker ${spec}`);
  const base = modelIds[0];
  const tokenizer = await AutoTokenizer.from_pretrained(r.repo);
  const model = await AutoModelForSequenceClassification.from_pretrained(r.repo, {
    dtype: r.dtype ?? 'q8',
    device: 'cpu',
    session_options: { intraOpNumThreads: rerankThreads, interOpNumThreads: 1 },
  });
  for (const cand of rerankCandidates)
  for (const maxLength of rerankLengths) {
  const rid = `${spec} ${cand}×${maxLength}`;
  console.error(`Reranker ${rid} over ${base}, ${rerankThreads} thread(s)`);
  const times: number[] = [];
  const reranked: Ranked[][] = [];
  for (const [qi, list] of perModel[base].ranked.entries()) {
    const top = list.slice(0, cand);
    const t = performance.now();
    const inputs = await tokenizer(top.map(() => golden[qi].q), {
      text_pair: top.map((x) => chunks[x.id].text),
      padding: true,
      truncation: true,
      max_length: maxLength,
    });
    const { logits } = await model(inputs);
    const scores = Array.from(logits.data as Float32Array);
    times.push(performance.now() - t);
    reranked.push(
      top
        .map((x, i) => ({ ...x, semantic: 1 / (1 + Math.exp(-scores[i])) }))
        .sort((a, b) => b.semantic - a.semantic)
        .concat(list.slice(cand, 20)),
    );
  }
  times.sort((a, b) => a - b);
  const m = pageMetrics(reranked.map((x) => x.map((y) => y.id)));
  const before = pageMetrics(perModel[base].ranked.map((x) => x.slice(0, 20).map((y) => y.id))).perQ;
  for (const [qi, r] of before.entries())
    if (r === null || r > 5 || (m.perQ[qi] ?? 99) > 5)
      rerankRows.push(`| ${golden[qi].id} | ${base} + ${rid} | ${r ?? '–'} | ${m.perQ[qi] ?? '–'} |`);
  modelRows.push(
    `| ${base} + ${rid} rerank | +${r.params} | – | ${pct(m.r1)} | ${pct(m.r5)} | ${fmt(m.mrr)} | – | – | – | – | – | ${times[Math.floor(times.length / 2)].toFixed(0)} ms rerank |`,
  );
  for (const k of [5, 8, 10]) {
    const s = strategy(reranked.map((x) => x.slice(0, k).map((y) => y.id)));
    strategyRows.push(`| ${base} + ${rid} | fixed ${k} | ${pct(s.found)} | ${s.avg.toFixed(1)} |`);
  }
  for (const margin of [0.05, 0.1, 0.2, 0.3]) {
    const s = strategy(
      // Only the scored head carries rerank scores; the tail keeps cosines, another scale.
      reranked.map((x) =>
        adaptiveCut(
          x.slice(0, cand).map((y) => ({ key: pageKey(y.id), score: y.semantic, item: y.id })),
          { ...ADAPTIVE, margin },
        ).kept.map((y) => y.item),
      ),
    );
    strategyRows.push(`| ${base} + ${rid} | adaptive, rerank margin ${margin} | ${pct(s.found)} | ${s.avg.toFixed(1)} |`);
  }
  }
}
// Late interaction (production rerank, scripts/eval-colbert.ts), timed on ONNX_THREADS threads.
if (colbert) {
  const base = modelIds[0];
  const { runs, tokensPerChunk } = await lateInteractionRuns({ texts: chunks.map((c) => c.text), questions: golden.map((g) => g.q), ranked: perModel[base].ranked, candidates: colbertCandidates, cacheDir, corpusDigest, pageOf: pageKey });
  const before = pageMetrics(perModel[base].ranked.map((x) => x.slice(0, 20).map((y) => y.id))).perQ;
  for (const run of runs) {
    const { label, reranked, times } = run, m = pageMetrics(reranked), c = rerankConfidence(run, perModel[base].ranked, pageKey, need);
    cliffRows.push(`| ${base} + ${label} | ${pct(c.scoredShare)} | ${pct(c.citable)} |`);
    for (const [qi, r] of before.entries())
      if (r === null || r > 5 || (m.perQ[qi] ?? 99) > 5) rerankRows.push(`| ${golden[qi].id} | ${base} + ${label} | ${r ?? '–'} | ${m.perQ[qi] ?? '–'} |`);
    const p = (f: number) => times[Math.floor(times.length * f)].toFixed(0);
    modelRows.push(`| ${base} + ${label} | +33M | 96 × ${tokensPerChunk.toFixed(0)} tokens | ${pct(m.r1)} | ${pct(m.r5)} | ${fmt(m.mrr)} | – | – | – | – | – | ${p(0.5)} ms (p90 ${p(0.9)}) |`);
    for (const s of [5, 8, 10].map((k) => ({ k, ...strategy(reranked.map((x) => x.slice(0, k))) })))
      strategyRows.push(`| ${base} + ${label} | fixed ${s.k} | ${pct(s.found)} | ${s.avg.toFixed(1)} |`);
  }
}
report.push(
  `## Models\n\nQuery p50 = embedding one question on one ONNX thread (the pod's CPU limit), the model-dependent part of search latency. Memory per model: scripts/eval-footprint.ts.\n\n| Model | Params | Dims | R@1 | R@5 | MRR | Found | Citable | Floor | Unanswerable rejected | Chunks returned | Query p50 |\n|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|\n${modelRows.join('\n')}\n`,
);
report.push(
  `## By project\n\nFound and citable in the default response; R@5 in the top 20.\n\n| Model | Project | Questions | Found | R@5 | Citable | Misses |\n|---|---|---:|---:|---:|---:|---:|\n${projectRows.join('\n')}\n`,
);
report.push(
  `## Misses of ${modelIds[0]} by project\n\nAnswer not in the default response. Rank = the answer chunk's place in the top 20.\n\n| Project | Question | Answer page | Rank |\n|---|---|---|---:|\n${missRows.sort().join('\n')}\n`,
);
if (rerankRows.length)
  report.push(
    `## Rank changes under rerank\n\nQuestions ranked below 5 before or after the rerank; rank in the top 20.\n\n| Question | Ranking | Rank before | Rank after |\n|---|---|---:|---:|\n${rerankRows.join('\n')}\n`,
  );
if (cliffRows.length) report.push(`## Rerank coverage\n\n| Ranking | Kept chunks scored | Citable |\n|---|---:|---:|\n${cliffRows.join('\n')}\n`);
report.push(`## Result-count strategies\n\nFound = the answer chunk is among the returned chunks.\n\n| Ranking | Strategy | Found | Chunks returned (mean) |\n|---|---|---:|---:|\n${strategyRows.join('\n')}\n`);
report.push(`## By question style\n\n| Model | Style | Questions | R@1 | MRR |\n|---|---|---:|---:|---:|\n${styleRows.join('\n')}\n`);
await writeFile(outFile, report.join('\n'));
console.error(`Wrote ${outFile}`);
