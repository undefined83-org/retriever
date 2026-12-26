// Low-confidence floor calibration on the golden questions (undefined83-org/retriever#10).
//
// For every golden question it runs the live `search` tool with top_k 20 and takes the first hit
// whose passage holds the evidence quote. That hit is flagged low-confidence when its cosine is
// below the floor and its keyword score is at or below KEYWORD_FLOOR. Questions are split by a hash of their id:
// the calibration half picks the highest floor (0.01 steps) that flags at most TARGET of its
// answer hits; the held-out half only reports what that floor flags. Questions in
// eval/golden/<collection>/unanswerable.jsonl ({id, q}, nothing in the corpus answers them) are asked
// with the default search; one counts as rejected at a floor when every returned hit would be flagged,
// so the top-level low_confidence is true. Rejection is reported, never used to pick the floor.
//
// Env: RETRIEVER_URL, RETRIEVER_EVAL_TOKEN, KEYWORD_FLOOR (default 0.01), GOLDEN_DIR (default eval/golden),
// GOLDEN_COLLECTIONS (optional comma-separated subset). Prints one JSON object.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mcpClient } from './docs-sync.mjs';
import { evidenceRank } from './golden-eval.mjs';

/** Highest share of answer hits the floor may flag. */
export const TARGET = 0.1;

/** @param {string} id */
export const isHeldOut = (id) => (createHash('sha256').update(id).digest()[0] & 1) === 1;

/** @param {{ semantic: number, keyword: number }[]} hits @param {number} floor @param {number} [keywordFloor] */
export const flaggedShare = (hits, floor, keywordFloor = 0) =>
  hits.length ? hits.filter((h) => h.keyword <= keywordFloor && h.semantic < floor).length / hits.length : 0;

/** True when every hit would be flagged at the floors. @param {{ semantic: number, keyword: number }[]} hits @param {number} floor */
export const rejected = (hits, floor, keywordFloor = 0) =>
  hits.length > 0 && hits.every((h) => h.keyword <= keywordFloor && h.semantic < floor);

/**
 * Highest floor in [0.3, 0.95] flagging at most TARGET of the hits, or null when there are no hits
 * or even 0.3 flags more than TARGET (nothing to recommend).
 * @param {{ semantic: number, keyword: number }[]} hits
 */
export function pickFloor(hits, keywordFloor = 0) {
  let best = null;
  if (!hits.length) return best;
  for (let c = 30; c <= 95; c++) if (flaggedShare(hits, c / 100, keywordFloor) <= TARGET) best = c / 100;
  return best;
}

async function main() {
  const url = process.env.RETRIEVER_URL, token = process.env.RETRIEVER_EVAL_TOKEN;
  if (!url || !token) {
    console.log('RETRIEVER_URL and RETRIEVER_EVAL_TOKEN must be set; nothing was calibrated.');
    process.exit(3);
  }
  const keywordFloor = Number(process.env.KEYWORD_FLOOR?.trim() || 0.01);
  if (!Number.isFinite(keywordFloor) || keywordFloor < 0) throw new Error('KEYWORD_FLOOR must be finite and nonnegative');
  const call = mcpClient(url, token);
  const dir = process.env.GOLDEN_DIR ?? 'eval/golden';
  const only = (process.env.GOLDEN_COLLECTIONS ?? '').split(',').filter(Boolean);
  /** @type {{ calibration: { id: string, semantic: number, keyword: number }[], heldOut: { id: string, semantic: number, keyword: number }[] }} */
  const hits = { calibration: [], heldOut: [] };
  /** @type {{ semantic: number, keyword: number }[][]} */
  const negatives = [];
  let unranked = 0;
  for (const c of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, c.name, 'questions.jsonl');
    if (!c.isDirectory() || !existsSync(file) || (only.length && !only.includes(c.name))) continue;
    for (const line of readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())) {
      const g = JSON.parse(line);
      const r = await call('search', { query: g.q, collections: [c.name], top_k: 20 });
      const rank = evidenceRank(r.results, g.evidence);
      if (rank === null) {
        unranked++;
        continue;
      }
      const h = r.results[rank - 1];
      (isHeldOut(g.id) ? hits.heldOut : hits.calibration).push({ id: g.id, semantic: h.scores.semantic, keyword: h.scores.keyword });
    }
    const negFile = join(dir, c.name, 'unanswerable.jsonl');
    if (!existsSync(negFile)) continue;
    for (const line of readFileSync(negFile, 'utf8').split('\n').filter((l) => l.trim())) {
      const r = await call('search', { query: JSON.parse(line).q, collections: [c.name] });
      negatives.push(r.results.map((/** @type {{ scores: { semantic: number, keyword: number } }} */ { scores }) => ({
        semantic: scores.semantic, keyword: scores.keyword,
      })));
    }
  }
  const floor = pickFloor(hits.calibration, keywordFloor);
  if (floor === null) {
    console.log(
      `No floor in [0.3, 0.95] flags at most ${TARGET * 100}% of ${hits.calibration.length} calibration answer hits.`,
    );
    process.exit(1);
  }
  const row = (/** @type {number} */ f) => ({
    floor: f,
    calibrationFlagged: flaggedShare(hits.calibration, f, keywordFloor),
    heldOutFlagged: flaggedShare(hits.heldOut, f, keywordFloor),
    unanswerableRejected: negatives.length ? negatives.filter((n) => rejected(n, f, keywordFloor)).length / negatives.length : null,
  });
  console.log(
    JSON.stringify(
      {
        target: TARGET,
        keywordFloor,
        answerHits: { calibration: hits.calibration.length, heldOut: hits.heldOut.length, notInTop20: unranked },
        unanswerable: negatives.length,
        keywordMatched: [...hits.calibration, ...hits.heldOut].filter((h) => h.keyword > keywordFloor).length,
        selected: row(floor),
        sweep: [0.6, 0.65, 0.68, 0.7, 0.72, 0.74, 0.76, 0.77, 0.8].map(row),
      },
      null,
      2,
    ),
  );
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
