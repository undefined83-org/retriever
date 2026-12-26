import { afterEach, describe, expect, it, vi } from 'vitest';
import { isLowConfidence } from '../src/lib/server/confidence';
import { CLS_SEMANTIC_FLOOR, RERANK_CONFIDENCE_COSINE_WEIGHT, RERANK_CONFIDENCE_FLOOR } from '../src/lib/server/config';
import { v4Thresholds } from '../src/lib/server/search-v4';
import { rateLimitCapacity } from '../src/lib/server/auth';

const thresholds = {
  SEMANTIC_FLOOR: CLS_SEMANTIC_FLOOR,
  KEYWORD_FLOOR: 0.01,
  RERANK_CONFIDENCE_FLOOR,
  RERANK_CONFIDENCE_COSINE_WEIGHT,
};

describe('search confidence', () => {
  it('falls back to the cosine floor or a chunk-text keyword match when rerank did not run', () => {
    expect(isLowConfidence({ semantic: 0.67, keyword: 0, rerank: null }, false, thresholds)).toBe(true);
    expect(isLowConfidence({ semantic: CLS_SEMANTIC_FLOOR, keyword: 0, rerank: null }, false, thresholds)).toBe(false);
    expect(isLowConfidence({ semantic: 0.67, keyword: 0.1, rerank: null }, false, thresholds)).toBe(false);
  });

  it('falls back to the cosine floor outside the scored head when rerank ran (#32 P1.5)', () => {
    expect(isLowConfidence({ semantic: 0.8, keyword: 0, rerank: null }, true, thresholds)).toBe(false);
    expect(isLowConfidence({ semantic: 0.6, keyword: 0, rerank: null }, true, thresholds)).toBe(true);
    expect(isLowConfidence({ semantic: 0.6, keyword: 0.1, rerank: null }, true, thresholds)).toBe(false);
  });

  it.each([false, true])('requires a keyword score strictly above the floor (reranked=%s)', (reranked) => {
    const scores = { semantic: 0.67, rerank: reranked ? 0.92 : null };
    for (const keyword of [0.000386, 0.01]) {
      expect(isLowConfidence({ ...scores, keyword }, reranked, thresholds)).toBe(true);
    }
    expect(isLowConfidence({ ...scores, keyword: 0.0101 }, reranked, thresholds)).toBe(false);
    expect(isLowConfidence({ ...scores, keyword: 0.0101 }, reranked, { ...thresholds, KEYWORD_FLOOR: 0.02 })).toBe(true);
  });

  it('accepts keyword-mode hits, including a match in the weighted index alone', () => {
    expect(isLowConfidence({ semantic: null, keyword: 0, rerank: 0.8 }, true, thresholds)).toBe(false);
  });

  it('flags keyword-mode hits from the any-word fallback (#32)', () => {
    expect(isLowConfidence({ semantic: null, keyword: 0, rerank: null, partial: true }, false, thresholds)).toBe(true);
    expect(isLowConfidence({ semantic: null, keyword: 0.2, rerank: null, partial: false }, false, thresholds)).toBe(false);
  });

  it('keeps the rerank rule on its fitted 0.68 cosine reference when the fallback floor changes', () => {
    const scores = { semantic: 0.7, keyword: 0, rerank: 0.94 };
    // 0.94 + 0.4 * (0.70 - 0.68) = 0.948, confident under any SEMANTIC_FLOOR setting.
    expect(isLowConfidence(scores, true, thresholds)).toBe(false);
    expect(isLowConfidence(scores, true, { ...thresholds, SEMANTIC_FLOOR: 0.77 })).toBe(false);
    expect(isLowConfidence(scores, false, thresholds)).toBe(true);
  });

  it('accepts an adjusted MaxSim at the configured threshold', () => {
    const scores = { semantic: CLS_SEMANTIC_FLOOR, keyword: 0, rerank: RERANK_CONFIDENCE_FLOOR };
    expect(isLowConfidence(scores, true, thresholds)).toBe(false);
    expect(isLowConfidence(scores, true, { ...thresholds, RERANK_CONFIDENCE_FLOOR: 0.96 })).toBe(true);
  });

  // Rounded score tuples from the offline product-docs run in eval/golden/CONFIDENCE.md.
  it.each([
    ['hom-002 OpenROAD', 0.710400, 0, 0.927923, true],
    ['hom-027 VMware CloudHealth', 0.724498, 0, 0.906595, true],
    ['hom-055 OpenHands', 0.695217, 0, 0.929572, true],
    ['pd-002 golden answer with cosine support', 0.733945, 0, 0.928746, false],
    ['pd-028 golden answer with a weak keyword match', 0.699763, 0.000386, 0.932081, true],
    ['pd-075 golden answer with strong MaxSim', 0.677583, 0, 0.950582, false],
  ] as const)('classifies %s', (_id, semantic, keyword, rerank, low) => {
    expect(isLowConfidence({ semantic, keyword, rerank }, true, thresholds)).toBe(low);
  });
});

describe('Voyage 4 search confidence (#36)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['unity lock concurrent builds GPD (org-skills)', 0.506, 0, 0.7052, false],
    ['openbao externalsecret secretstore (infra-runbooks)', 0.506, 0, 0.7359, false],
    ['postgres backup restore barman (infra-runbooks)', 0.5506, 0, 0.758, false],
    ['strong semantic + moderate rerank hit', 0.55, 0, 0.63, false],
    ['low-cosine rerank spike', 0.28, 0, 0.65, true],
    ['homonym OpenROAD', 0.298, 0, 0.3267, true],
    ['homonym VMware CloudHealth', 0.317, 0, 0.4813, true],
    ['homonym Mozilla HTTP Observatory', 0.363, 0, 0.4763, true],
    ['homonym OpenCost', 0.519, 0, 0.5783, true],
    ['homonym Golden Retriever Jira', 0.548, 0, 0.6129, true],
    ['unanswerable Kafka retention', 0.404, 0, 0.4076, true],
    ['unanswerable Redis eviction', 0.342, 0, 0.5021, true],
  ] as const)('classifies Voyage 4 %s', (_label, semantic, keyword, rerank, low) => {
    expect(isLowConfidence({ semantic, keyword, rerank }, true, v4Thresholds())).toBe(low);
  });

  it('uses V4_SEMANTIC_FLOOR as the cosine reference when V4_RERANK_COSINE_WEIGHT is configured', () => {
    vi.stubEnv('V4_SEMANTIC_FLOOR', '0.42');
    vi.stubEnv('V4_RERANK_FLOOR', '0.68');
    vi.stubEnv('V4_RERANK_COSINE_WEIGHT', '0');
    expect(isLowConfidence({ semantic: 0.55, keyword: 0, rerank: 0.65 }, true, v4Thresholds())).toBe(true);
    vi.stubEnv('V4_RERANK_COSINE_WEIGHT', '0.4');
    // 0.65 + 0.4 * (0.55 - 0.42) = 0.702 >= 0.68
    expect(isLowConfidence({ semantic: 0.55, keyword: 0, rerank: 0.65 }, true, v4Thresholds())).toBe(false);
  });
});

describe('rate limit tiers (#36)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses standard capacities by default and higher capacities for configured sync principals', () => {
    expect(rateLimitCapacity({ name: 'product-docs-reader-theo' }, false)).toBe(60);
    expect(rateLimitCapacity({ name: 'product-docs-reader-theo' }, true)).toBe(20);
    expect(rateLimitCapacity({ name: 'infra-docs-sync' }, true)).toBe(20);

    vi.stubEnv('RATE_LIMIT_SYNC_PRINCIPALS', 'infra-docs-sync, docs-ingest-ci');
    vi.stubEnv('RATE_LIMIT_SYNC_READS_PER_MIN', '600');
    vi.stubEnv('RATE_LIMIT_SYNC_WRITES_PER_MIN', '300');
    expect(rateLimitCapacity({ name: 'infra-docs-sync' }, false)).toBe(600);
    expect(rateLimitCapacity({ name: 'infra-docs-sync' }, true)).toBe(300);
    expect(rateLimitCapacity({ name: 'docs-ingest-ci' }, false)).toBe(600);
    expect(rateLimitCapacity({ name: 'docs-ingest-ci' }, true)).toBe(300);
    expect(rateLimitCapacity({ name: 'product-docs-reader-theo' }, false)).toBe(60);
    expect(rateLimitCapacity({ name: 'product-docs-reader-theo' }, true)).toBe(20);
  });
});
