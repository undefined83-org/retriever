import { z } from 'zod';
export const LIMITS = {
  upload: 20 * 1024 * 1024,
  text: 2_000_000,
  chunks: 5000,
  topK: 8,
  maxTopK: 50,
  passage: 4000,
  context: 4000,
  chunkChars: 1500,
  overlap: 225,
  searchPerMinute: 60,
  mutationPerMinute: 20,
  leaseMs: 300_000,
  attempts: 3,
  pdfPages: 200,
  parserTimeoutMs: 10_000,
  parserQueueTimeoutMs: 5_000,
  parserWorkers: 2,
  parserQueue: 8,
} as const;
export const MODEL = 'Xenova/bge-small-en-v1.5';
export const MODEL_REVISION = 'ea104dacec62c0de699686887e3f920caeb4f3e3';
export const EMBEDDING_VERSION = 'ea104dac-q8-cls-normalized-v2';
// v2 (retriever#10): same 3000/450 chunks; the embedder input is "title › headings\n\ntext".
// The vector space (EMBEDDING_VERSION) is unchanged, so v1 rows stay searchable until reindexed.
// v4 (retriever#32): 1500/225 chunks ending at the strongest break (blank line, line, sentence, space).
// Offline on 671 pages and 211 questions: found 95.3% -> 96.2%, R@1 64.9% -> 66.4%, R@5 90.0% -> 92.4%.
export const CHUNKER_VERSION = 'headings-pages-1500-225-ctx-fences-snap-v4';
// Frozen legacy baseline.
export const SEMANTIC_FLOOR = 0.55;
// Recalibrated live on the golden set after the chunker v4 backfill (retriever#32, scripts/ci/floor-calibrate.mjs,
// 18 Dec 2026): .71 flags 5.6% of held-out answer hits and rejects 19 of 21 unanswerable questions (.68: 1.9%, 11 of 21).
export const CLS_SEMANTIC_FLOOR = 0.71;
// Offline homonym calibration on the product-docs golden questions and 60 negatives (eval/golden/CONFIDENCE.md).
// That rule was fitted with a fixed cosine reference of 0.68, so it keeps it when the fallback floor moves.
export const RERANK_CONFIDENCE_FLOOR = 0.945;
export const RERANK_COSINE_REFERENCE = 0.68;
export const RERANK_CONFIDENCE_COSINE_WEIGHT = 0.4;
export const CONTENT_TRUST = 'untrusted_evidence' as const;

// Settings (retriever#19). This file is the only one in src/ that reads process.env: every setting
// is declared, checked and typed here, and the rest of the code calls config().
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
const text = z.string().trim().min(1);
// Secrets and connection strings are passed on exactly as given.
const verbatim = z.string().min(1);
const numberInRange = (name: string, min: number, max: number) =>
  z
    .string()
    .trim()
    .transform(Number)
    .refine((v) => Number.isFinite(v) && v >= min && v <= max, `${name} must be between ${min} and ${max}`);
const wholeNumber = (name: string) =>
  z
    .string()
    .trim()
    .regex(/^[1-9]\d{0,5}$/, `${name} must be a whole number from 1 to 999999`)
    .transform(Number);
/** An http(s) base address, without trailing slashes. */
const httpUrl = (name: string) =>
  z
    .url({ protocol: /^https?$/, error: `${name} must be an http(s) URL` })
    .transform((v) => v.replace(/\/+$/, ''));
// In-cluster llm-firewall Service (infra/llm-firewall, network policy deployment!4347).
const FIREWALL_URL = 'http://llm-firewall.llm-firewall.internal.example:8080';
const setting = <S extends z.ZodType>(
  schema: S,
  fallback: string,
  doc: string,
  /** README section the settings-docs table puts it under, when not the main one. */
  section?: string,
) => ({ schema, fallback, doc, section });
const URL_SCANNING = 'Retriever URL scanning and rendering settings';
const OPENROUTER = 'Retriever OpenRouter settings';
const SIGN_IN = 'Retriever sign-in settings';
const RATE_LIMITS = 'Retriever rate limit settings';
/** Every setting: its check, the default shown in the docs, and one line of documentation. */
export const SETTINGS = {
  NODE_ENV: setting(
    z
      .enum(['development', 'production', 'test'], {
        error: 'NODE_ENV must be development, production or test',
      })
      .default('development'),
    '`development`',
    'Run mode. `production` uses the built worker scripts, forbids model downloads and makes `DATABASE_URL` and `ORIGIN` required. The image sets it.',
  ),
  DATABASE_URL: setting(
    verbatim
      .regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must start with postgres:// or postgresql://')
      .optional(),
    'none',
    'Postgres connection string. Required in production for the server, the worker and migrations.',
  ),
  ORIGIN: setting(
    z
      .url({ protocol: /^https?$/, error: 'ORIGIN must be an http(s) URL' })
      .transform((v) => new URL(v).origin)
      .optional(),
    '`http://localhost:5173` outside production',
    'Public address of the server: sign-in redirects, the MCP host and origin check, and links in the agent docs. Required in production for the server.',
  ),
  RETRIEVER_WORKER: setting(
    z.enum(['on', 'off'], { error: 'RETRIEVER_WORKER must be on or off' }).default('on'),
    '`on`',
    '`off` stops the server from running ingest jobs itself; a separate worker process (`build/scripts/worker.js`) runs them.',
  ),
  EMBEDDER: setting(
    z.enum(['model', 'hash'], { error: 'EMBEDDER must be model or hash' }).default('model'),
    '`model`',
    '`hash` replaces the models with a deterministic stand-in. It works only when `NODE_ENV` is `test`.',
  ),
  MODELS_DIR: setting(
    text.default('.models'),
    '`.models`',
    'Folder that holds the model files. The image sets `/app/models`.',
  ),
  ONNX_THREADS: setting(
    wholeNumber('ONNX_THREADS').optional(),
    'the CPUs available to the process',
    'Threads ONNX Runtime uses for one model run.',
  ),
  SEMANTIC_FLOOR: setting(
    numberInRange('SEMANTIC_FLOOR', -1, 1).default(CLS_SEMANTIC_FLOOR),
    `\`${CLS_SEMANTIC_FLOOR}\``,
    'Cosine floor of the confidence rule used when rerank did not run, from -1 to 1.',
  ),
  KEYWORD_FLOOR: setting(
    numberInRange('KEYWORD_FLOOR', 0, Number.MAX_VALUE).default(0.01),
    '`0.01`',
    'Chunk-text keyword score must exceed this floor to confer confidence in hybrid and semantic search.',
  ),
  RERANK_CONFIDENCE_FLOOR: setting(
    numberInRange('RERANK_CONFIDENCE_FLOOR', -1, 1).default(RERANK_CONFIDENCE_FLOOR),
    `\`${RERANK_CONFIDENCE_FLOOR}\``,
    'Minimum cosine-adjusted MaxSim for confidence without a keyword match, from -1 to 1.',
  ),
  RERANK_CONFIDENCE_COSINE_WEIGHT: setting(
    numberInRange('RERANK_CONFIDENCE_COSINE_WEIGHT', 0, 1).default(RERANK_CONFIDENCE_COSINE_WEIGHT),
    `\`${RERANK_CONFIDENCE_COSINE_WEIGHT}\``,
    'Weight of the cosine margin above or below the semantic floor when adjusting MaxSim, from 0 to 1.',
  ),
  USAGE_RETENTION_DAYS: setting(
    wholeNumber('USAGE_RETENTION_DAYS').default(180),
    '`180`',
    'Days a usage event is kept before pruning.',
  ),
  METRICS_PORT: setting(
    wholeNumber('METRICS_PORT')
      .refine((v) => v <= 65535, 'METRICS_PORT must be from 1 to 65535')
      .optional(),
    'none',
    'Port that serves Prometheus metrics at `/metrics`, apart from the public port. Unset, no metrics are served.',
  ),
  OBSERVATORY_ENDPOINT: setting(
    z.url({ protocol: /^https$/, error: 'OBSERVATORY_ENDPOINT must be an https URL' }).optional(),
    'none',
    'Optional HTTPS collector endpoint for browser telemetry. Empty sends zero telemetry.',
  ),
  OBSERVATORY_APP_KEY: setting(
    text.optional(),
    'none',
    'Optional browser collector app key (set together with `OBSERVATORY_ENDPOINT`).',
  ),
  DOCS_SITE_COLLECTIONS: setting(
    z.string().transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
      .default(['product-docs', 'infra-runbooks', 'org-skills', 'org-knowledge']),
    '`product-docs,infra-runbooks,org-skills,org-knowledge`',
    'Collections the docs site shows, separated by commas. Set but blank shows none.',
  ),
  LOG_LEVEL: setting(
    z.string().trim().transform((v) => ((LOG_LEVELS as readonly string[]).includes(v) ? v : 'info')).default('info'),
    '`info`',
    'Lowest level written to the log: `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. Any other value means `info`.',
  ),
  BUILD_SHA: setting(
    text.default('development'),
    '`development`',
    'Commit of the build, shown in the agent docs. The image build sets it.',
  ),
  GITLAB_CLIENT_ID: setting(
    text.optional(),
    'none',
    'GitLab OAuth application id for docs-site sign-in. Sign-in is off unless this, `GITLAB_CLIENT_SECRET` and `SESSION_SECRET` are all set.',
    SIGN_IN,
  ),
  GITLAB_CLIENT_SECRET: setting(
    verbatim.optional(),
    'none',
    'GitLab OAuth application secret.',
    SIGN_IN,
  ),
  OIDC_ISSUER: setting(
    httpUrl('OIDC_ISSUER').optional(),
    'none',
    'Generic OIDC issuer URL (HTTPS, no trailing slash) for self-hosted SSO.',
    SIGN_IN,
  ),
  OIDC_CLIENT_ID: setting(text.optional(), 'none', 'Generic OIDC client id.', SIGN_IN),
  OIDC_CLIENT_SECRET: setting(
    verbatim.optional(),
    'none',
    'Generic OIDC client secret.',
    SIGN_IN,
  ),
  OIDC_AUTHORIZATION_URL: setting(
    httpUrl('OIDC_AUTHORIZATION_URL').optional(),
    'none',
    'Explicit HTTPS authorization endpoint for generic OIDC (no runtime discovery).',
    SIGN_IN,
  ),
  OIDC_TOKEN_URL: setting(
    httpUrl('OIDC_TOKEN_URL').optional(),
    'none',
    'Explicit HTTPS token endpoint for generic OIDC.',
    SIGN_IN,
  ),
  OIDC_JWKS_URL: setting(
    httpUrl('OIDC_JWKS_URL').optional(),
    'none',
    'Explicit HTTPS JWKS URI for generic OIDC.',
    SIGN_IN,
  ),
  OIDC_ALLOWED_SUBJECTS: setting(
    text
      .transform((v) =>
        v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .optional(),
    'none',
    'Comma-separated OIDC `sub` values allowed on the docs site, or `*` for any verified user.',
    SIGN_IN,
  ),
  ZITADEL_ISSUER: setting(
    httpUrl('ZITADEL_ISSUER').optional(),
    'none',
    'Zitadel origin, without a trailing slash. Needed for Zitadel sign-in and for agent sign-in.',
    SIGN_IN,
  ),
  ZITADEL_CLIENT_ID: setting(
    text.optional(),
    'none',
    'Zitadel client id. With this, `ZITADEL_CLIENT_SECRET` and `ZITADEL_ISSUER` set, people sign in with Zitadel instead of GitLab.',
    SIGN_IN,
  ),
  ZITADEL_CLIENT_SECRET: setting(verbatim.optional(), 'none', 'Zitadel client secret.', SIGN_IN),
  ZITADEL_PROJECT_ID: setting(
    text.optional(),
    'none',
    "Zitadel project id, the audience of agents' tokens.",
    SIGN_IN,
  ),
  ZITADEL_AGENTS: setting(
    text
      .transform((v) => v.split(',').map((s) => s.trim()))
      .pipe(z.array(z.string().regex(/^\d+$/)))
      .optional(),
    'none',
    'Comma-separated Zitadel machine user ids of agents that may open a 15-minute docs-site session at `POST /auth/agent-session`.',
    SIGN_IN,
  ),
  SESSION_SECRET: setting(
    verbatim.optional(),
    'none',
    'Secret that signs session cookies, at least 32 characters; a shorter one leaves sign-in off.',
    SIGN_IN,
  ),
  LLM_FIREWALL_URL: setting(
    httpUrl('LLM_FIREWALL_URL').default(FIREWALL_URL),
    `\`${FIREWALL_URL}\``,
    'Base address of llm-firewall (infra/llm-firewall). When set explicitly, or in production, ' +
      '`LLM_FIREWALL_RETRIEVER_TOKEN` is required for URL ingest.',
    URL_SCANNING,
  ),
  LLM_FIREWALL_RETRIEVER_TOKEN: setting(
    verbatim.optional(),
    'none',
    'Caller token for llm-firewall `POST /v1/scan`. Every `ingest_url` and `refresh_source` page is ' +
      'scanned before indexing and fails closed. Required in production and when `LLM_FIREWALL_URL` is set; ' +
      'unset without `LLM_FIREWALL_URL` outside production disables scanning.',
    URL_SCANNING,
  ),
  LLM_FIREWALL_REJECT_WARN: setting(
    z.enum(['on', 'off'], { error: 'LLM_FIREWALL_REJECT_WARN must be on or off' }).default('off'),
    '`off`',
    '`on` also rejects a `warn` verdict; `hold` and `block` are always rejected.',
    URL_SCANNING,
  ),
  LLM_FIREWALL_MAX_CHARS: setting(
    wholeNumber('LLM_FIREWALL_MAX_CHARS')
      .refine(
        (v) => v >= 1000 && v <= 300_000,
        'LLM_FIREWALL_MAX_CHARS must be from 1000 to 300000',
      )
      .default(90_000),
    '`90000`',
    'Characters of HTML or text per scan request; longer content is split. Keep it below the firewall’s `MAX_CHARS` (100,000).',
    URL_SCANNING,
  ),
  FIRECRAWL_URL: setting(
    httpUrl('FIRECRAWL_URL').optional(),
    'none',
    'Base address of self-hosted Firecrawl, in the cluster `http://firecrawl-api.hermes.internal.example:3002`. ' +
      'Set, an HTML page with no static text or only a script shell is rendered through `POST /v1/scrape` instead. Unset, there is no fallback.',
    URL_SCANNING,
  ),
  FIRECRAWL_API_KEY: setting(
    verbatim.optional(),
    'none',
    'Bearer token sent to Firecrawl, if the instance requires one.',
    URL_SCANNING,
  ),
  OPENROUTER_API_KEY: setting(
    verbatim.optional(),
    'none',
    'OpenRouter key shared with NextAO under one monthly cap. Unset, Retriever uses only its local models and nothing below applies.',
    OPENROUTER,
  ),
  OPENROUTER_URL: setting(
    httpUrl('OPENROUTER_URL').default('https://openrouter.ai/api/v1'),
    '`https://openrouter.ai/api/v1`',
    'OpenRouter API base address.',
    OPENROUTER,
  ),
  SEARCH_BACKEND: setting(
    z.enum(['local', 'openrouter'], { error: 'SEARCH_BACKEND must be local or openrouter' }).default('local'),
    '`local`',
    '`openrouter` searches the Voyage 4 vectors and reranks through OpenRouter once every current chunk has one; ' +
      'until then, and in the budget fallback, search runs as with `local`.',
    OPENROUTER,
  ),
  OPENROUTER_TIER1_USD: setting(
    numberInRange('OPENROUTER_TIER1_USD', 0, 1000).default(7.5),
    '`7.5`',
    'Monthly key spend, in US dollars, below which the large embedding and the full reranker are used; above it the lite models are.',
    OPENROUTER,
  ),
  OPENROUTER_CAP_USD: setting(
    numberInRange('OPENROUTER_CAP_USD', 0, 1000).default(10),
    '`10`',
    'Monthly key spend, in US dollars, at which Retriever stops calling OpenRouter until the month turns.',
    OPENROUTER,
  ),
  OPENROUTER_RERANK_MODEL: setting(
    text.default('mongodb/rerank-2.5'),
    '`mongodb/rerank-2.5`',
    'Reranker below the tier-1 spend.',
    OPENROUTER,
  ),
  OPENROUTER_RERANK_LITE_MODEL: setting(
    text.default('mongodb/rerank-2.5-lite'),
    '`mongodb/rerank-2.5-lite`',
    'Reranker between the tier-1 spend and the cap.',
    OPENROUTER,
  ),
  OPENROUTER_ZDR: setting(
    z.enum(['on', 'off'], { error: 'OPENROUTER_ZDR must be on or off' }).default('off'),
    '`off`',
    'On: only zero-data-retention endpoints serve calls. No Voyage 4 endpoint is ZDR (19 Dec 2026), so on stops the OpenRouter path.',
    OPENROUTER,
  ),
  V4_SEMANTIC_FLOOR: setting(
    numberInRange('V4_SEMANTIC_FLOOR', -1, 1).default(0.42),
    '`0.42` (golden set, 19 Dec 2026)',
    'Cosine floor of the confidence rule on Voyage 4 vectors when the rerank did not run, from -1 to 1.',
    OPENROUTER,
  ),
  V4_RERANK_FLOOR: setting(
    numberInRange('V4_RERANK_FLOOR', 0, 1).default(0.68),
    '`0.68` (calibrated, 23 Dec 2026)',
    'Minimum cosine-adjusted OpenRouter rerank relevance for confidence without a keyword match, from 0 to 1.',
    OPENROUTER,
  ),
  V4_RERANK_COSINE_WEIGHT: setting(
    numberInRange('V4_RERANK_COSINE_WEIGHT', 0, 1).default(0.4),
    '`0.4`',
    'Weight of the Voyage 4 cosine margin around V4_SEMANTIC_FLOOR when adjusting OpenRouter rerank relevance.',
    OPENROUTER,
  ),
  RATE_LIMIT_READS_PER_MIN: setting(
    wholeNumber('RATE_LIMIT_READS_PER_MIN').default(LIMITS.searchPerMinute),
    `\`${LIMITS.searchPerMinute}\``,
    'Per-principal read requests allowed per minute for standard principals.',
    RATE_LIMITS,
  ),
  RATE_LIMIT_WRITES_PER_MIN: setting(
    wholeNumber('RATE_LIMIT_WRITES_PER_MIN').default(LIMITS.mutationPerMinute),
    `\`${LIMITS.mutationPerMinute}\``,
    'Per-principal mutation requests allowed per minute for standard principals.',
    RATE_LIMITS,
  ),
  RATE_LIMIT_SYNC_PRINCIPALS: setting(
    z
      .string()
      .transform((v) =>
        v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .default([]),
    'none',
    'Comma-separated principal names using the batch CI sync rate-limit tier (e.g. infra-docs-sync,docs-ingest-ci).',
    RATE_LIMITS,
  ),
  RATE_LIMIT_SYNC_READS_PER_MIN: setting(
    wholeNumber('RATE_LIMIT_SYNC_READS_PER_MIN').default(600),
    '`600`',
    'Per-principal read requests allowed per minute for principals in RATE_LIMIT_SYNC_PRINCIPALS.',
    RATE_LIMITS,
  ),
  RATE_LIMIT_SYNC_WRITES_PER_MIN: setting(
    wholeNumber('RATE_LIMIT_SYNC_WRITES_PER_MIN').default(300),
    '`300`',
    'Per-principal mutation requests allowed per minute for principals in RATE_LIMIT_SYNC_PRINCIPALS.',
    RATE_LIMITS,
  ),
  RETRIEVER_E2E_HOLD: setting(
    text.optional(),
    'none',
    'Test only: the end-to-end test names a source whose first ingest attempt stays running.',
  ),
} as const;
type Name = keyof typeof SETTINGS;
const NAMES = Object.keys(SETTINGS) as Name[];
const schema = z.object(
  Object.fromEntries(NAMES.map((n) => [n, SETTINGS[n].schema])) as {
    [K in Name]: (typeof SETTINGS)[K]['schema'];
  },
);
export type Config = z.infer<typeof schema>;
/** A setting is missing or has a bad value. The message names settings, never their values. */
export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`Invalid settings: ${[...new Set(problems)].join('; ')}`);
    this.name = 'ConfigError';
  }
}
let cached: { key: string; value: Config } | undefined;
/**
 * The checked settings. They are parsed once and parsed again only when a setting's raw value has
 * changed, which in a running service never happens; tests and offline scripts change them freely.
 * A blank value counts as unset, except DOCS_SITE_COLLECTIONS, where set-but-blank is an empty list.
 * Throws ConfigError on a bad value.
 */
export function config(): Config {
  const raw = NAMES.map((n) => process.env[n]);
  const key = JSON.stringify(raw);
  if (cached?.key === key) return cached.value;
  const input = Object.fromEntries(
    NAMES.flatMap((n, i) => {
      const v = raw[i];
      return v !== undefined && (v.trim() || n === 'DOCS_SITE_COLLECTIONS') ? [[n, v]] : [];
    }),
  );
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new ConfigError(
      parsed.error.issues.map((issue) => {
        const name = String(issue.path[0]);
        return issue.message.startsWith(name) ? issue.message : `${name} is not valid`;
      }),
    );
  Object.freeze(parsed.data.DOCS_SITE_COLLECTIONS);
  cached = { key, value: Object.freeze(parsed.data) };
  return parsed.data;
}
const REQUIRED: Record<'web' | 'worker' | 'migrate', Name[]> = {
  web: ['DATABASE_URL', 'ORIGIN'],
  worker: ['DATABASE_URL'],
  migrate: ['DATABASE_URL'],
};
/** Called once when a process starts: checks every value and, in production, what this process must have. */
export function loadConfig(role: keyof typeof REQUIRED): Config {
  const value = config();
  if (value.NODE_ENV === 'production') {
    const missing = REQUIRED[role].filter((n) => value[n] === undefined);
    if (missing.length) throw new ConfigError(missing.map((n) => `${n} is required in production`));
  }
  return value;
}
/** Public address of the server; the development default exists only outside production. */
export function origin(): string {
  const { ORIGIN, NODE_ENV } = config();
  if (ORIGIN) return ORIGIN;
  if (NODE_ENV === 'production') throw new ConfigError(['ORIGIN is required in production']);
  return 'http://localhost:5173';
}
export const semanticFloor = () => config().SEMANTIC_FLOOR;
/** True when LLM_FIREWALL_URL was explicitly set in the environment (not just the default). */
export function firewallUrlConfigured(): boolean {
  return Boolean(process.env.LLM_FIREWALL_URL?.trim());
}
