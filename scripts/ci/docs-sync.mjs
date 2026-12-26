// Publishes the docs of a repository outside this GitLab (Sample on GitHub) to Retriever's
// `product-docs` collection (undefined83-org/retriever#1). GitLab products use the shared include
// ci-templates retriever-docs.yml; this keeps its page handling but always runs a full sync:
// every page is sent (Retriever deduplicates unchanged ones), every ingest job must succeed, and
// only then are sources under this repository's link base whose page is gone deleted.
//
// Env: DOCS_CHECKOUT (cloned repository), DOCS_REPO (owner/name), DOCS_BRANCH, DOCS_DIR,
// DOCS_PRODUCT, DOCS_EXCLUDE (comma-separated page paths left out), RETRIEVER_URL, RETRIEVER_DOCS_COLLECTION, RETRIEVER_DOCS_TOKEN.
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pRetry, { AbortError } from 'p-retry';
import { parseAllDocuments } from 'yaml';

/**
 * `gitlab` set: the repository is on that GitLab (web URL, no trailing slash) instead of GitHub.
 * `kind` 'nextao-skill': the folder holds NextAO Skill manifests (YAML), and each one's
 * `spec.files` entry `SKILL.md` is the page.
 * @typedef {{ repo: string, branch: string, dir: string, product: string, collection: string,
 *   gitlab?: string, kind?: 'markdown' | 'nextao-skill' }} Config
 */
/** @typedef {{ collection: string, title: string, text: string, format: 'markdown', external_key: string, origin: string }} Doc */
/** @typedef {(name: string, args: Record<string, unknown>) => Promise<any>} Call */

/** Starlight's 404 page has no content to search. @param {string} p */
export const isPage = (p) => /\.mdx?$/.test(p) && !/(^|\/)404\.mdx?$/.test(p);

/** A NextAO Skill manifest. @param {string} p */
export const isSkillManifest = (p) => /\.ya?ml$/.test(p);

/** The pages of a folder of this kind. @param {Config} cfg */
export const pageFilter = (cfg) => (cfg.kind === 'nextao-skill' ? isSkillManifest : isPage);

/** Where links to this repository's files start, on any branch. @param {Config} cfg */
const blobBase = (cfg) => (cfg.gitlab ? `${cfg.gitlab}/${cfg.repo}/-/blob/` : `https://github.com/${cfg.repo}/blob/`);

/** @param {Config} cfg */
export const originBase = (cfg) => `${blobBase(cfg)}${cfg.branch}/${cfg.dir}/`;

/** Blob URL of a page, each path segment encoded so names with # or ? stay one path. @param {Config} cfg @param {string} page */
export const pageOrigin = (cfg, page) => originBase(cfg) + page.split('/').map(encodeURIComponent).join('/');

/** Key namespace this publisher owns; it omits the branch, so a branch change keeps each page's identity. @param {Config} cfg */
export const keyBase = (cfg) => `${cfg.gitlab ? new URL(cfg.gitlab).host : 'github.com'}/${cfg.repo}/${cfg.dir}/`;

/** Link prefix of every page of this repository on any branch (branch names may contain `/`). @param {Config} cfg */
export const repoLinkBase = (cfg) => blobBase(cfg);

/**
 * The docs folder inside the checkout, refusing a symlink at the checkout, the folder or any folder
 * between them: a linked folder would stand in for the real inventory.
 * @param {string} checkout @param {string} dir
 */
export function docsRoot(checkout, dir) {
  let path = checkout;
  for (const part of ['', ...dir.split('/').filter(Boolean)]) {
    if (part === '.' || part === '..') throw new Error(`${dir} must not contain . or ..`);
    path = part ? join(path, part) : path;
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${path} is not a real directory`);
  }
  return path;
}

/** Pages minus the excluded ones; an excluded page that was published before is then deleted. @param {string[]} pages @param {string} [exclude] */
export const withoutExcluded = (pages, exclude = '') => {
  const out = new Set(exclude.split(',').map((p) => p.trim()).filter(Boolean));
  return pages.filter((p) => !out.has(p));
};

/**
 * Pages under `root`, as sorted paths relative to it. Anything that is neither a directory nor a
 * regular file (a symlink, for one) throws: an inventory that skipped it would delete that page.
 * @param {string} root @param {(p: string) => boolean} [keep] @returns {string[]}
 */
export function listPages(root, keep = isPage) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} rel */
  const walk = (rel) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else if (!e.isFile()) throw new Error(`${p} is not a regular file or directory`);
      else if (keep(p)) out.push(p);
    }
  };
  walk('');
  return out.sort();
}

/**
 * The raw value of a one-line front matter field: what follows `key:` up to the end of that line
 * (`\s*` may cross into the next line when the key has no value on its own line), trimmed, still
 * quoted. Empty when the field is missing. @param {string} fm @param {string} key
 */
export const frontMatterValue = (fm, key) => fm.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1].trim() ?? '';

/** A front matter value without its surrounding quotes. @param {string} value */
export const unquote = (value) => value.replace(/^(['"])(.*)\1$/, '$2');

/**
 * How ingest reads a page: front matter `title`/`description`, MDX import/export lines blanked
 * (their line breaks stay), the body trimmed, and `# <title>` plus the description put in front
 * when the body does not open with a `# ` line.
 * `prefix` is the length of that added text; the rest of `text` is the source from line `bodyLine`
 * (one-based) on, with the same line breaks. `titleFrom` says where the title came from.
 * @param {string} page @param {string} raw
 * @returns {{ title: string, description: string, text: string, prefix: number, bodyLine: number,
 *   titleFrom: 'front matter' | 'heading' | 'file name', frontMatter: string | null }}
 */
export function readPage(page, raw) {
  let text = raw.replace(/^\uFEFF/, '');
  let title = '';
  let description = '';
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (fm) {
    text = text.slice(fm[0].length);
    title = unquote(frontMatterValue(fm[1], 'title'));
    description = unquote(frontMatterValue(fm[1], 'description'));
  }
  if (page.endsWith('.mdx')) text = text.replace(/^(import|export)\s.+$/gm, '');
  const lead = text.length - text.trimStart().length;
  const bodyLine = ((fm?.[0] ?? '') + text.slice(0, lead)).split('\n').length;
  text = text.trim();
  const h1 = text.match(/^#\s+(.+)$/m);
  const titleFrom = title ? 'front matter' : h1 ? 'heading' : 'file name';
  if (!title) title = h1 ? h1[1].trim() : page.replace(/\.mdx?$/, '');
  const prefix = /^#\s/.test(text) ? '' : `# ${title}\n\n${description ? `${description}\n\n` : ''}`;
  return { title, description, text: prefix + text, prefix: prefix.length, bodyLine, titleFrom, frontMatter: fm ? fm[1] : null };
}

/** The Skill documents of a manifest file (a file may hold several, separated by `---`). @param {string} raw */
const skillDocs = (raw) =>
  parseAllDocuments(raw)
    .map((d) => {
      if (d.errors.length) throw new Error(d.errors[0].message.split('\n')[0]);
      return d.toJS();
    })
    .filter((d) => d?.kind === 'Skill');

/** A skill's name: `metadata.name`, else `spec.name`. @param {any} doc */
const skillName = (doc) => String(doc?.metadata?.name ?? doc?.spec?.name ?? '').trim();

/** The inline SKILL.md entry of a Skill, if it has one. @param {any} doc */
const skillFile = (doc) => (doc?.spec?.files ?? []).find((/** @type {{ path?: string }} */ f) => f?.path === 'SKILL.md');

/**
 * The pages of NextAO Skill manifest files: one per Skill that carries its SKILL.md inline, as
 * `<file>#<skill name>`. Only a Skill fetched from elsewhere (`spec.source` and no inline files) is
 * left out. Every other Skill must hold exactly one non-empty inline SKILL.md, and its name must be
 * valid and unique in its file; anything else throws, so the whole folder is skipped before pruning
 * and a broken manifest never deletes a published skill.
 * @param {string[]} files @param {(file: string) => string} read @returns {string[]}
 */
export function skillPages(files, read) {
  /** @type {string[]} */
  const out = [];
  for (const file of files) {
    const seen = new Set();
    for (const doc of skillDocs(read(file))) {
      const name = skillName(doc);
      if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || seen.has(name)) throw new Error(`${file}: Skill name "${name}" is missing, invalid or repeated`);
      seen.add(name);
      const files = doc?.spec?.files ?? [];
      if (!files.length && doc?.spec?.source) continue;
      const md = files.filter((/** @type {{ path?: string }} */ f) => f?.path === 'SKILL.md');
      if (md.length !== 1 || typeof md[0]?.content !== 'string' || !md[0].content.trim())
        throw new Error(`${file}: Skill "${name}" needs exactly one non-empty inline SKILL.md, or spec.source and no files`);
      out.push(`${file}#${name}`);
    }
  }
  return out.sort();
}

/** The manifest file of a skill page (`<file>#<name>`), and the skill's name. @param {string} page */
export const splitSkillPage = (page) => {
  const at = page.lastIndexOf('#');
  return at < 0 ? { file: page, name: '' } : { file: page.slice(0, at), name: page.slice(at + 1) };
};

/**
 * The SKILL.md text of one Skill in a NextAO manifest file (`kind: Skill`, `spec.files[].path`
 * `SKILL.md`), with the skill's name and description under its title: they say when to use the
 * skill, and readPage drops a front matter description once the body has its own `# ` line.
 * Throws when there is no such Skill or it has no SKILL.md, so the page fails loudly instead of
 * being published empty. `raw` is the whole file; `page` is `<file>#<name>` (or the file alone
 * when it holds one Skill).
 * @param {string} raw @param {string} page
 */
export function skillMarkdown(raw, page) {
  const { name } = splitSkillPage(page);
  const docs = skillDocs(raw);
  const doc = name ? docs.find((d) => skillName(d) === name) : docs.length === 1 ? docs[0] : undefined;
  if (!doc) throw new Error(`${page} is not a Skill manifest`);
  const file = skillFile(doc);
  if (typeof file?.content !== 'string' || !file.content.trim()) throw new Error(`${page} has no SKILL.md`);
  const description = String(doc.spec?.description ?? '').trim();
  const lead = [skillName(doc) && `Skill \`${skillName(doc)}\`.`, description].filter(Boolean).join(' ');
  const page0 = readPage('SKILL.md', file.content);
  const { text } = page0;
  // A SKILL.md with neither a front matter title nor a `# ` heading used to be titled "SKILL",
  // so every such skill shared one title and weighted title search could not tell them apart
  // (retriever#32). Use its front matter name, then the manifest's skill name.
  const fmName = page0.frontMatter ? unquote(frontMatterValue(page0.frontMatter, 'name')) : '';
  const title = page0.titleFrom === 'file name' ? fmName || skillName(doc) || page0.title : page0.title;
  const body = text.replace(/^#\s+.+\n*/, '');
  return `# ${title}\n\n${lead ? `${lead}\n\n` : ''}${body}`;
}

/** @param {string} page @param {string} raw @param {Config} cfg @returns {Doc} */
export function toDocument(page, raw, cfg) {
  const { title, text } = readPage(page, cfg.kind === 'nextao-skill' ? skillMarkdown(raw, page) : raw);
  return {
    collection: cfg.collection,
    title: `${cfg.product}: ${title}`.slice(0, 200),
    text,
    format: 'markdown',
    external_key: keyBase(cfg) + page,
    // A skill links to its manifest file; several skills may share one.
    origin: pageOrigin(cfg, cfg.kind === 'nextao-skill' ? splitSkillPage(page).file : page),
  };
}

/**
 * Sends every page, waits for every ingest job, then removes this repository's sources whose page
 * is gone. Nothing is removed when there are no pages or any page failed.
 * @param {{ pages: string[], read: (page: string) => string, call: Call, cfg: Config,
 *   sleep?: (s: number) => Promise<void>, timeoutMs?: number }} o
 */
export async function sync({ pages, read, call, cfg, sleep = (s) => new Promise((r) => setTimeout(r, s * 1000)), timeoutMs = 10 * 60_000 }) {
  /** @type {string[]} */
  const failures = [];
  if (pages.length === 0) {
    failures.push(`${cfg.dir} on ${cfg.branch} has no pages, so nothing was sent or removed`);
    return { sent: 0, fresh: 0, deleted: 0, failures };
  }
  /** @type {{ page: string, job_id: string, status: string, deduplicated?: boolean }[]} */
  const jobs = [];
  for (const page of pages) {
    try {
      const doc = toDocument(page, read(page), cfg);
      if (doc.external_key.length > 200) throw new Error('external_key is longer than 200 characters');
      jobs.push({ page, ...(await call('ingest_text', doc)) });
    } catch (e) {
      failures.push(`${page}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const deadline = Date.now() + timeoutMs;
  let pending = [];
  for (const j of jobs) {
    if (j.status === 'queued' || j.status === 'running') pending.push(j);
    else if (j.status !== 'succeeded') failures.push(`${j.page}: ingest ${j.status ?? 'returned no status'}`);
  }
  while (pending.length && Date.now() < deadline) {
    await sleep(2);
    const next = [];
    for (const j of pending) {
      if (Date.now() >= deadline) {
        next.push(j);
        continue;
      }
      const s = await call('get_job', { job_id: j.job_id });
      if (s.status === 'queued' || s.status === 'running') next.push(j);
      else if (s.status === 'succeeded') j.status = 'succeeded';
      else failures.push(`${j.page}: ingest ${s.status}: ${s.error?.code ?? ''} ${s.error?.message ?? ''}`);
    }
    pending = next;
  }
  for (const j of pending) failures.push(`${j.page}: ingest job ${j.job_id} still ${j.status} after ${timeoutMs / 60_000} minutes`);

  // Candidates are this repository's links on any branch, except current pages on this branch. A
  // source is deleted only when get_source confirms this publisher's key for a page that is gone.
  let deleted = 0;
  if (!failures.length) {
    const keep = new Set(pages);
    // Skills share their file's link, so a skill removed from a file that still exists keeps a
    // current link: for skills every source of this repository is checked by its key instead.
    const byKey = cfg.kind === 'nextao-skill';
    const current = new Set(byKey ? [] : pages.map((p) => pageOrigin(cfg, p)));
    /** @type {string[]} */
    const candidates = [];
    let cursor;
    do {
      const res = await call('list_sources', { collection: cfg.collection, limit: 100, ...(cursor ? { cursor } : {}) });
      for (const s of res.sources) {
        const origin = s.origin ?? '';
        if (!s.deleted && origin.startsWith(repoLinkBase(cfg)) && !current.has(origin)) candidates.push(s.source_id);
      }
      cursor = res.next_cursor;
    } while (cursor);
    for (const id of candidates) {
      try {
        const src = await call('get_source', { source_id: id });
        const key = typeof src.external_key === 'string' ? src.external_key : '';
        if (src.deleted || !key.startsWith(keyBase(cfg)) || keep.has(key.slice(keyBase(cfg).length))) continue;
        await call('delete_source', { source_id: id });
        deleted++;
      } catch (e) {
        if (/** @type {{ code?: string }} */ (e).code !== 'not_found') failures.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  const fresh = jobs.filter((j) => !j.deduplicated).length;
  return { sent: jobs.length, fresh, deleted, failures };
}

/** Waits `ms`, ending early with the signal's reason. The one sleep in this script. @param {number} ms @param {AbortSignal} signal */
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const done = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', done);
      resolve(undefined);
    }, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

const RETRYABLE_HTTP = new Set([408, 429, 502, 503, 504]);
const TRANSIENT_RETRIES = 5;
/** @typedef {Error & { code?: string, status?: number, retryAfterMs?: number }} CallError */

/**
 * MCP tools/call over Streamable HTTP through p-retry (retries-timeouts skill).
 * A network failure or HTTP 0/408/429/502/503/504 is retried up to 5 times with
 * jittered backoff; a `rate_limited` tool result waits its retry_after_seconds and
 * does not spend a retry. Everything runs under one deadline per call, which also
 * ends a Retry-After wait. ingest_text carries external_key, so a retried write
 * is deduplicated by the server.
 * @param {string} url @param {string} token
 * @param {{ deadlineMs?: number, attemptMs?: number, minTimeout?: number }} [options]
 * @returns {Call}
 */
export function mcpClient(url, token, { deadlineMs = 300_000, attemptMs = 60_000, minTimeout = 2_000 } = {}) {
  let rpcId = 0;
  return async (name, args) => {
    const deadline = AbortSignal.timeout(deadlineMs);
    let transientLeft = TRANSIENT_RETRIES;
    /** @param {CallError} err */
    const transient = (err) => {
      if (transientLeft-- <= 0) throw new AbortError(err);
      throw err;
    };
    const attempt = async () => {
      let res, body;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
          signal: AbortSignal.any([deadline, AbortSignal.timeout(attemptMs)]),
        });
        body = await res.text();
      } catch (e) {
        if (deadline.aborted) throw e;
        // A permanent status stays permanent even when its body never arrives.
        if (res && res.status !== 200 && !RETRYABLE_HTTP.has(res.status)) throw new AbortError(`${name}: HTTP ${res.status}`);
        return transient(Object.assign(new Error(`${name}: HTTP ${res?.status ?? 0}: ${String(e)}`), { status: res?.status ?? 0 }));
      }
      if (res.status !== 200) {
        /** @type {CallError} */
        const err = Object.assign(new Error(`${name}: HTTP ${res.status}: ${body.slice(0, 200)}`), { status: res.status });
        if (!RETRYABLE_HTTP.has(res.status)) throw new AbortError(err);
        const after = Number(res.headers.get('retry-after'));
        if (after > 0) err.retryAfterMs = after * 1000;
        return transient(err);
      }
      let msg;
      try {
        const line = body.split('\n').find((l) => l.startsWith('data:'));
        msg = JSON.parse(line ? line.slice(5) : body);
      } catch {
        throw new AbortError(`${name}: response is not JSON-RPC: ${body.slice(0, 200)}`);
      }
      if (msg.error) throw new AbortError(`${name}: ${msg.error.message}`);
      const out = msg.result.structuredContent;
      if (!msg.result.isError) return out;
      /** @type {CallError} */
      const err = Object.assign(new Error(`${name}: ${out?.code ?? 'error'}: ${out?.message ?? ''}`), { code: out?.code });
      if (out?.code !== 'rate_limited') throw new AbortError(err);
      err.retryAfterMs = (Math.max(1, out.retry_after_seconds ?? 3) + 0.5) * 1000;
      throw err;
    };
    return pRetry(attempt, {
      // Counted above: transient failures get TRANSIENT_RETRIES, rate limits only the deadline.
      retries: Infinity,
      factor: 2,
      minTimeout,
      maxTimeout: minTimeout * 16,
      randomize: true,
      signal: deadline,
      // A rate limit is the server pacing us: wait as told, bounded by the deadline.
      shouldConsumeRetry: ({ error }) => /** @type {CallError} */ (error).code !== 'rate_limited',
      onFailedAttempt: async ({ error, attemptNumber, retriesLeft, retryDelay }) => {
        const e = /** @type {CallError} */ (error);
        console.log(JSON.stringify({ event: 'retry', tool: name, attemptNumber, retriesLeft, retryDelay, retryAfterMs: e.retryAfterMs ?? 0, cause: e.message.slice(0, 200) }));
        if (e.retryAfterMs) await delay(e.retryAfterMs, deadline);
      },
    });
  };
}

async function main() {
  const env = process.env;
  const token = env.RETRIEVER_DOCS_TOKEN;
  if (!token) {
    console.log('RETRIEVER_DOCS_TOKEN is not set; nothing was published.');
    process.exit(3);
  }
  const need = (/** @type {string} */ k) => env[k] || (console.log(`${k} is not set.`), process.exit(1));
  const checkout = need('DOCS_CHECKOUT');
  /** @type {Config} */
  const cfg = {
    repo: need('DOCS_REPO'),
    branch: need('DOCS_BRANCH'),
    dir: need('DOCS_DIR').replace(/\/+$/, ''),
    product: need('DOCS_PRODUCT'),
    collection: need('RETRIEVER_DOCS_COLLECTION'),
  };
  let root = '';
  let pages = /** @type {string[]} */ ([]);
  try {
    root = docsRoot(checkout, cfg.dir);
    pages = withoutExcluded(listPages(root, pageFilter(cfg)), env.DOCS_EXCLUDE);
  } catch (e) {
    console.log(`Cannot list ${cfg.dir} in ${cfg.repo}@${cfg.branch}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  const r = await sync({ pages, read: (p) => readFileSync(join(root, p), 'utf8'), call: mcpClient(need('RETRIEVER_URL'), token), cfg });
  console.log(
    `${cfg.repo}@${cfg.branch} -> ${cfg.collection}: ${pages.length} pages found, ${r.sent} sent, ` +
      `${r.fresh} new versions, ${r.sent - r.fresh} unchanged, ${r.deleted} deleted, ${r.failures.length} failed.`,
  );
  for (const f of r.failures) console.log(`FAILED ${f}`);
  process.exit(r.failures.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
