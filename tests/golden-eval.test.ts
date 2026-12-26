import { describe, expect, it } from 'vitest';
import { evidenceRank, rankChanges, regressions, report, rerankFallbacks, score } from '../scripts/ci/golden-eval.mjs';

const hit = (passage: string, low = false) => ({ passage, citation_id: 'c', low_confidence: low });
const golden = (id: string, evidence: string) => ({ id, q: `q ${id}`, answers: [], evidence });

describe('golden evaluation', () => {
  it('counts nonempty responses served without the reranker', () => {
    const on = { results: [hit('a')], index: { reranker: 'm' } };
    const off = { results: [hit('a')], index: { reranker: null } };
    const empty = { results: [], index: { reranker: null } };
    expect(rerankFallbacks([{ adaptive: on, ranked: on }, { adaptive: empty, ranked: on }])).toBe(0);
    expect(rerankFallbacks([{ adaptive: on, ranked: off }, { adaptive: off, ranked: { results: [hit('a')] } }])).toBe(3);
  });
  it('ranks the first passage holding the evidence, ignoring case and spacing', () => {
    expect(evidenceRank([hit('nothing'), hit('The  Lease\nlasts five minutes')], 'lease lasts five')).toBe(2);
    expect(evidenceRank([hit('nothing')], 'lease')).toBeNull();
  });
  it('scores found, R@1, R@5, MRR, chunks returned and misses', () => {
    const s = score([
      { golden: golden('a', 'alpha'), adaptive: { results: [hit('alpha')] }, ranked: { results: [hit('alpha')] } },
      {
        golden: golden('b', 'beta'),
        adaptive: { results: [hit('x'), hit('y'), hit('beta', true)] },
        ranked: { results: [hit('x'), hit('y'), hit('beta')] },
      },
      { golden: golden('c', 'gamma'), adaptive: { results: [hit('x')] }, ranked: { results: [hit('x')] } },
      {
        golden: golden('d', 'delta'),
        adaptive: { results: [{ passage: 'delta', citation_id: 'c' }] },
        ranked: { results: [hit('x')] },
      },
    ]);
    expect(s).toMatchObject({ questions: 4, found: 3 / 4, cited: 1 / 4, r1: 1 / 4, r5: 2 / 4, returned: 6 / 4, lowConfidence: 1 / 4 });
    expect(s.mrr).toBeCloseTo((1 + 1 / 3) / 4);
    expect(s.misses).toEqual([{ id: 'c', q: 'q c', rank: null, project: '?' }]);
  });
  it('splits found, R@5, citable and misses by the project of the first answer page', () => {
    const g = (id: string, evidence: string, page: string) => ({ ...golden(id, evidence), answers: [page] });
    const s = score([
      { golden: g('a', 'alpha', 'retriever-auth/a.md'), adaptive: { results: [hit('alpha')] }, ranked: { results: [hit('alpha')] } },
      { golden: g('b', 'beta', 'retriever-auth/b.md'), adaptive: { results: [hit('beta', true)] }, ranked: { results: [hit('beta')] } },
      { golden: g('c', 'gamma', 'upstream/c.md'), adaptive: { results: [hit('x')] }, ranked: { results: [hit('x')] } },
    ]);
    expect(s.projects).toEqual([
      { project: 'upstream', questions: 1, found: 0, r5: 0, cited: 0, misses: 1 },
      { project: 'retriever-auth', questions: 2, found: 1, r5: 1, cited: 1 / 2, misses: 0 },
    ]);
    const md = report('docs', s, null, []);
    expect(md).toContain('| retriever-auth | 2 | 100.0% | 100.0% | 50.0% | 0 |');
    expect(md).toMatch(/agent-platform\/ao-next:\n\n- c: q c/);
  });
  it('fails only a drop of more than one point below the baseline', () => {
    const base = { found: 0.8, cited: 0.7, found8: 0.8, r1: 0.5, r5: 0.7, mrr: 0.6 };
    const now = (x: object) => ({ questions: 1, returned: 1, lowConfidence: 0, misses: [], perQuestion: [], projects: [], ...base, ...x });
    expect(regressions(now({ r1: 0.495 }), base)).toEqual([]);
    expect(regressions(now({ r1: 0.48 }), base)).toEqual(['r1 0.480 < baseline 0.500']);
    expect(regressions(now({ r1: 0.1 }), null)).toEqual(['no baseline.json (store one with --write-baseline)']);
    const { cited: _cited, ...old } = base;
    expect(regressions(now({}), old)).toEqual(['baseline.json lacks cited']);
  });
  it('names each question ranked worse than in the baseline, worst drop first', () => {
    const row = (id: string, at: number | null) => ({
      golden: golden(id, 'needle'),
      adaptive: { results: [hit('needle')] },
      ranked: { results: at === null ? [hit('x')] : [...Array.from({ length: at - 1 }, () => hit('x')), hit('needle')] },
    });
    const s = score([row('a', 6), row('b', null), row('c', 1), row('d', 2), row('new', 3)]);
    expect(s.perQuestion.map((p) => p.rank)).toEqual([6, null, 1, 2, 3]);
    const base = { r5: 1, ranks: { a: 4, b: 1, c: 2, d: 2, gone: 1 } };
    const changes = rankChanges(s, base);
    expect(changes?.worse.map((c) => [c.id, c.before, c.rank])).toEqual([
      ['b', 1, null],
      ['a', 4, 6],
    ]);
    expect(changes).toMatchObject({ better: 1, added: ['new'], removed: ['gone'] });
    const md = report('product-docs', s, base, []);
    expect(md).toContain('2 ranked worse, 1 better');
    expect(md).toContain('- b (?): 1 → none: q b');
    expect(md).toContain('New since baseline: new.');
    expect(rankChanges(s, { r5: 1 })).toBeNull();
    expect(report('product-docs', s, { r5: 1 }, [])).toContain('no per-question ranks');
  });
});

describe('low-confidence floor calibration', () => {
  it('flags only keyword-free hits below the floor', async () => {
    const { flaggedShare } = await import('../scripts/ci/floor-calibrate.mjs');
    const hits = [
      { semantic: 0.7, keyword: 0 },
      { semantic: 0.7, keyword: 0.1 },
      { semantic: 0.8, keyword: 0 },
      { semantic: 0.9, keyword: 0 },
    ];
    expect(flaggedShare(hits, 0.75)).toBe(0.25);
    expect(flaggedShare(hits, 0.85)).toBe(0.5);
    expect(flaggedShare([], 0.85)).toBe(0);
  });
  it('picks the highest floor that flags at most 10% of answer hits', async () => {
    const { pickFloor, TARGET } = await import('../scripts/ci/floor-calibrate.mjs');
    expect(TARGET).toBe(0.1);
    // 20 hits at 0.60..0.79: a floor of 0.62 flags 2 of 20 (10%), 0.63 flags 3 (15%).
    const hits = Array.from({ length: 20 }, (_, i) => ({ semantic: 0.6 + i / 100, keyword: 0 }));
    expect(pickFloor(hits)).toBe(0.62);
  });
  it('applies the configured lexical floor when calibrating cosine', async () => {
    const { flaggedShare, pickFloor, rejected } = await import('../scripts/ci/floor-calibrate.mjs');
    const hits = [{ semantic: 0.7, keyword: 0.01 }];
    expect(flaggedShare(hits, 0.71, 0.01)).toBe(1);
    expect(pickFloor(hits, 0.01)).toBe(0.7);
    expect(rejected(hits, 0.71, 0.01)).toBe(true);
  });
  it('selects nothing when no hits exist or every floor breaks the budget', async () => {
    const { pickFloor } = await import('../scripts/ci/floor-calibrate.mjs');
    expect(pickFloor([])).toBeNull();
    expect(pickFloor([{ semantic: 0.29, keyword: 0 }])).toBeNull();
    expect(pickFloor([{ semantic: 0.29, keyword: 0.1 }])).toBe(0.95);
  });
  it('splits questions by a stable hash of their id', async () => {
    const { isHeldOut } = await import('../scripts/ci/floor-calibrate.mjs');
    const ids = Array.from({ length: 200 }, (_, i) => `q${i}`);
    const held = ids.filter(isHeldOut).length;
    expect(held).toBeGreaterThan(70);
    expect(held).toBeLessThan(130);
    expect(ids.map(isHeldOut)).toEqual(ids.map(isHeldOut));
  });
});

describe('unanswerable rejection', () => {
  it('counts a question as rejected only when every hit would be flagged', async () => {
    const { rejected } = await import('../scripts/ci/floor-calibrate.mjs');
    expect(rejected([{ semantic: 0.6, keyword: 0 }, { semantic: 0.66, keyword: 0 }], 0.68)).toBe(true);
    expect(rejected([{ semantic: 0.6, keyword: 0 }, { semantic: 0.7, keyword: 0 }], 0.68)).toBe(false);
    expect(rejected([{ semantic: 0.5, keyword: 0.2 }], 0.68)).toBe(false);
    expect(rejected([], 0.68)).toBe(false);
  });
});
