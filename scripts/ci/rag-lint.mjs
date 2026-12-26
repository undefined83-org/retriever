// Checks Markdown pages against RAG-CONTENT.md, the writing standard for Retriever content
// (undefined83-org/retriever#10). It reads each page the way ingest does (`readPage` in docs-sync.mjs:
// front matter `title`/`description`, MDX import/export lines blanked, a `# title` line added when
// the page does not open with one), splits that ingested text into the sections the chunker sees
// (src/lib/server/chunker.ts: every top-level ATX heading, as marked's lexer parses the page, starts a section), and
// reports each finding at its line in the source file.
//
// Usage: npm run rag-lint -- <file or directory>...   (directories: every .md/.mdx page below)
// Exit: 0 when no errors (warnings are reported but do not fail), 1 on any error, 2 on bad usage.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { markdownBlocks, headingLines } from './markdown-blocks.mjs';
import { isPage, readPage, frontMatterValue } from './docs-sync.mjs';

/** Section ceiling (`section-too-long`). It was LIMITS.chunkChars until chunker v4 (#32) cut chunks to 1,500;
 * kept at 3,000 so docs pipelines in every repo keep passing. */
export const CHUNK_CHARS = 3000;
/** The pre-v4 overlap, kept with the ceiling above. */
export const OVERLAP = 450;
/**
 * Advisory only. bge-small reads 512 tokens (510 after [CLS] and [SEP]) and the feature-extraction
 * pipeline truncates the rest, which stays keyword-searchable only. This repo's docs average 3.5
 * characters per token (about 1,780 characters per 510 tokens), so 1,600 characters is a rough
 * proxy, not a token count: dense punctuation, code or non-English text reaches 512 tokens sooner
 * (300 repetitions of "?! " are 900 characters and 600 tokens).
 */
export const EMBED_CHARS = 1600;

/** The chunker's heading pattern, verbatim (src/lib/server/chunker.ts). */
const HEADING_LINE = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;

/** Pronouns that open a sentence without naming its subject; case-sensitive so `IT` stays a name. */
const PRONOUN =
  /^([Ii]t(?:s|'s|\u2019s)?|[Tt]hey|[Tt]heir|[Tt]hem|[Tt]his|[Tt]hese|[Tt]hat(?:'s|\u2019s)?|[Tt]hose|[Hh]e|[Ss]he)\b/;
/** YAML block scalar indicators: `|` or `>`, an optional indentation digit and chomping sign. */
const BLOCK_SCALAR = /^[|>]([1-9][-+]?|[-+][1-9]?)?$/;
/** Headings that say what kind of section follows but not what it is about. */
const GENERIC = new Set([
  'overview',
  'introduction',
  'intro',
  'usage',
  'configuration',
  'config',
  'setup',
  'set up',
  'installation',
  'install',
  'example',
  'examples',
  'note',
  'notes',
  'details',
  'summary',
  'background',
  'faq',
  'troubleshooting',
  'reference',
  'options',
  'parameters',
  'requirements',
  'prerequisites',
  'getting started',
  'how it works',
  'next steps',
  'see also',
  'related',
  'more information',
  'misc',
  'other',
  'general',
  'description',
  'features',
  'limitations',
  'known issues',
  'context',
  'steps',
  'commands',
  'errors',
]);

/** @typedef {'error' | 'warning'} Severity */
/** @typedef {{ line: number, severity: Severity, rule: string, message: string }} Finding */
/** @typedef {{ start: number, end: number, depth: number, heading: string, path: string[] }} Section */

/**
 * The sections the chunker builds: text before the first heading, then one per heading line up to
 * the next heading line. `path` is the chunk's `heading_path`.
 * @param {string} text @returns {Section[]}
 */
export function sections(text) {
  /** @type {Section[]} */
  const out = [];
  /** @type {string[]} */
  const headings = [];
  let start = 0;
  let depth = 0;
  let heading = '';
  /** @type {string[]} */
  let previous = [];
  for (const m of headingLines(text)) {
    if (m.index > start) out.push({ start, end: m.index, depth, heading, path: previous });
    headings.length = m.depth - 1;
    headings[m.depth - 1] = m.title;
    previous = headings.filter(Boolean);
    depth = m.depth;
    heading = m.title;
    start = m.index;
  }
  out.push({ start, end: text.length, depth, heading, path: previous });
  return out;
}

/** Heading text compared for duplicates: NFC, case and Markdown emphasis ignored. @param {string} s */
const norm = (s) =>
  s
    .normalize('NFC')
    .toLowerCase()
    .replace(/[`*_]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();

/** List item and block quote markers that can hold a fence: `- `, `1. `, `> `, nested. */
const CONTAINER = /^ {0,3}((?:(?:[-*+]|\d{1,9}[.)])[ \t]+|>[ \t]?) *)*/;

/**
 * Which lines are fenced code (the fence lines included), CommonMark style: a fence opens with
 * three or more backticks or tildes indented at most three spaces, at the start of a line or after
 * list item and block quote markers (a backtick fence's info string has no backtick), and closes
 * with at least as many of the same character, indented at most three spaces past the list item's
 * content, followed only by whitespace. An unclosed fence runs to the end of its top-level block
 * when `blocks` (markdownBlocks) is given, else to the end of the page.
 * @param {string[]} lines @param {import('./markdown-blocks.mjs').Block[] | null} [blocks] @returns {boolean[]}
 */
export function codeLines(lines, blocks) {
  if (blocks) {
    const out = lines.map(() => false);
    for (const b of blocks) {
      const part = lines.slice(b.line, b.end);
      const marks = b.type === 'code' ? part.map(() => true) : codeLines(part);
      marks.forEach((v, i) => (out[b.line + i] = v));
    }
    return out;
  }
  const out = lines.map(() => false);
  let fence = '';
  let indent = 0;
  lines.forEach((l, i) => {
    if (fence) {
      out[i] = true;
      const close = l.replace(/^(\s*>)+/, '').match(/^( *)(`{3,}|~{3,})[ \t]*$/);
      if (
        close &&
        close[1].length <= indent + 3 &&
        close[2][0] === fence[0] &&
        close[2].length >= fence.length
      )
        fence = '';
      return;
    }
    const lead = l.match(CONTAINER)?.[0] ?? '';
    const open = l.slice(lead.length).match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
    if (open && !(open[2][0] === '`' && open[3].includes('`'))) {
      fence = open[2];
      indent = lead.replace(/>[ \t]?/g, '').length;
      out[i] = true;
    }
  });
  return out;
}

const LIST = /^ {0,3}([-*+]|\d{1,9}[.)])([ \t]|$)/;
const BREAK = /^ {0,3}([-*_])([ \t]*\1){2,}[ \t]*$/;
/** HTML block starts (CommonMark types 1 to 7, simplified); the block runs to a blank line. */
const HTML_BLOCK = /^ {0,3}(<!--|<\?|<![A-Za-z]|<!\[CDATA\[|<\/?[A-Za-z][\w-]*(\s|\/?>|$))/;

/**
 * Setext headings the chunker does not see: an `===` or `---` line right under a paragraph line.
 * A paragraph is interrupted by an ATX heading, a fence, a block quote, an HTML block, a list item
 * with text and a thematic break; text after a list item continues that item, so a following
 * `---` is a rule, not an underline. Code (fenced or indented), tables and HTML blocks hold no
 * setext headings. @param {string[]} lines @param {boolean[]} code @returns {number[]} heading line indexes
 */
export function setextHeadings(lines, code) {
  /** @type {number[]} */
  const out = [];
  /** @type {'none' | 'para' | 'list' | 'html'} */
  let state = 'none';
  lines.forEach((l, i) => {
    if (!l.trim()) return void (state = 'none');
    if (state === 'html') return;
    if (code[i] || HEADING_LINE.test(l)) return void (state = 'none');
    if (state === 'para' && /^ {0,3}(=+|-+)[ \t]*$/.test(l)) {
      out.push(i - 1);
      return void (state = 'none');
    }
    if (HTML_BLOCK.test(l)) return void (state = 'html');
    if (BREAK.test(l) || /^ {0,3}[>|]/.test(l)) return void (state = 'none');
    if (LIST.test(l) && l.replace(LIST, '').trim()) return void (state = 'list');
    if (state !== 'none') return; // lazy continuation of a paragraph or list item, whatever its indent
    if (/^( {4}|\t)/.test(l) || LIST.test(l)) return;
    state = 'para';
  });
  return out;
}

/** A line without its leading quote markers, (nested) list markers, task boxes and emphasis. @param {string} line */
export function leadText(line) {
  let s = line.trim();
  for (let prev = ''; prev !== s;) {
    prev = s;
    s = s
      .replace(/^>\s?/, '')
      .replace(/^([-*+]|\d{1,9}[.)])(\s+|$)/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .replace(/^[*_]+/, '')
      .trimStart();
  }
  return s;
}

/**
 * First prose of a section: the first line, outside code, that is not a table, HTML, an image or
 * a link reference, without its list and quote markers. @param {string[]} lines @param {boolean[]} code
 * @param {number} from @param {number} to line indexes, `to` exclusive
 */
function firstProse(lines, code, from, to) {
  for (let i = from; i < to; i++) {
    if (code[i]) continue;
    const t = lines[i].trim();
    if (!t || /^(\||<|!\[|\[[^\]]*\]:)/.test(t)) continue;
    const lead = leadText(t);
    if (lead) return lead;
  }
  return '';
}

/**
 * Lints one page. `page` is its path (used, as by ingest, for the title fallback).
 * @param {string} page @param {string} raw @returns {{ title: string, findings: Finding[] }}
 */
export function lintPage(page, raw) {
  /** @type {Finding[]} */
  const findings = [];
  /** @param {number} line @param {Severity} severity @param {string} rule @param {string} message */
  const add = (line, severity, rule, message) => findings.push({ line, severity, rule, message });
  const doc = readPage(page, raw);
  const { title } = doc;
  // A bare CR ends a line for the chunker too; turning it into LF keeps every offset.
  const text = doc.text.replace(/\r(?!\n)/g, '\n');
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  /** @type {number[]} */
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1);
  /** Ingested line index of a text offset. @param {number} offset */
  const lineIndex = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  // Source line of an ingested line: the added title text maps to line 1, the body keeps its breaks.
  const prefixLines = lineIndex(doc.prefix);
  const { bodyLine } = doc;
  /** @param {number} k */
  const sourceLine = (k) => (k < prefixLines ? 1 : bodyLine + k - prefixLines);
  const code = codeLines(lines, markdownBlocks(text));

  // Title: ingest reads one-line front matter `title:`, else the first `# ` line, else the file name.
  const fm = doc.frontMatter;
  const rawTitle = fm ? frontMatterValue(fm, 'title') : '';
  // YAML allows a comment after a block scalar indicator (`>- # summary`); ingest takes it literally.
  if (BLOCK_SCALAR.test(rawTitle.replace(/[ \t]+#.*$/, '')))
    add(
      1,
      'error',
      'title-not-read',
      `Front matter title is a YAML block scalar ("${rawTitle}"); ingest reads only a one-line \`title: ...\`, so the page would be titled "${title}".`,
    );
  else if (fm && /^title:[ \t]*\r?$/m.test(fm) && rawTitle)
    add(
      1,
      'error',
      'title-not-read',
      `Front matter \`title:\` has no value on its line; ingest reads the next line instead and titles the page "${title}".`,
    );
  else if (doc.titleFrom === 'file name')
    add(
      1,
      'error',
      'missing-title',
      `No front matter title and no "# " heading; ingest would title the page with its file name ("${title}").`,
    );

  const all = sections(text);
  const headingLine = all.map((s) => lineIndex(s.start));
  // Every depth-one boundary the chunker makes (a "# comment" in fenced code is not one).
  const h1s = all.filter((s) => s.depth === 1).length;
  if (h1s > 1)
    add(
      1,
      'warning',
      'extra-h1',
      `The ingested text has ${h1s} "# " headings${doc.prefix ? ` (ingest added "# ${title}" because the page does not open with one)` : ''}; each one restarts the heading path. Keep one H1, as the first line.`,
    );
  if (doc.description && !doc.prefix)
    add(
      1,
      'warning',
      'description-dropped',
      'Front matter description is not ingested because the page opens with its own "# " heading; put that summary in the first paragraph.',
    );

  if (!all.some((s) => s.depth >= 2) && text.length > EMBED_CHARS)
    add(
      1,
      'error',
      'no-sections',
      `The page is ${text.length} characters with no "## " section headings; split it into sections of one fact or procedure each.`,
    );

  /** @type {Map<string, number>} */
  const seen = new Map();
  all.forEach((s, i) => {
    const k = headingLine[i];
    const line = sourceLine(k);
    const name = s.depth ? `"${s.heading}"` : 'Text before the first heading';
    const length = s.end - s.start;
    // The chunker drops a chunk with nothing but its own heading line; code comments are text.
    const body = text.slice(s.start, s.end);
    const content = (s.depth ? body.replace(/^[^\n]*/, '') : body).trim();
    if (s.depth) {
      const key = norm(s.heading);
      const first = seen.get(key);
      if (first !== undefined)
        add(
          line,
          'error',
          'duplicate-heading',
          `Heading ${name} repeats line ${first}; the chunk holds only its own heading line, so both passages look alike. Name the subject in each heading.`,
        );
      else seen.set(key, line);
      if (s.depth >= 2 && GENERIC.has(key))
        add(
          line,
          'warning',
          'generic-heading',
          `Heading ${name} does not name its subject; write e.g. "${s.heading} of <product or service>".`,
        );
      const next = all[i + 1];
      if (!content && !(next && next.depth > s.depth))
        add(
          line,
          'error',
          'empty-section',
          `Section ${name} has no text; the chunker drops a heading-only chunk, so the heading is never searchable.`,
        );
    }
    if (length > CHUNK_CHARS)
      add(
        line,
        'error',
        'section-too-long',
        `${name} is ${length} characters, over the ${CHUNK_CHARS}-character ceiling; the chunker cuts it into ` +
          'several chunks and only the first starts with the heading line. Split it.',
      );
    else if (length > EMBED_CHARS && content)
      add(
        line,
        'warning',
        'section-over-embedder',
        `${name} is ${length} characters, over the advisory ${EMBED_CHARS}: the embedder reads 512 tokens, about 1,750 characters of prose and fewer of code or punctuation, and the rest is keyword-only. Split or tighten it.`,
      );
    const end = i + 1 < all.length ? headingLine[i + 1] : lines.length;
    const prose = firstProse(lines, code, s.depth ? k + 1 : k, end);
    const lead = prose.match(PRONOUN);
    if (lead)
      add(
        line,
        'error',
        'pronoun-start',
        `${name} opens with "${prose.slice(0, 40)}"; a chunk is read alone, so name the subject (product, service, cluster) instead of "${lead[1]}".`,
      );
  });

  for (const k of setextHeadings(lines, code))
    add(
      sourceLine(k),
      'warning',
      'setext-heading',
      `"${lines[k].trim().slice(0, 40)}" is an underlined heading; the chunker sees only "#" headings. Use "## ...".`,
    );

  findings.sort(
    (a, b) => a.line - b.line || (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1),
  );
  return { title, findings };
}

/** Pages to lint: files as given, directories walked for .md/.mdx (skipping node_modules and dot folders). @param {string[]} args */
export function collect(args) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} p */
  const walk = (p) => {
    for (const e of readdirSync(p, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const q = join(p, e.name);
      if (e.isDirectory()) walk(q);
      else if (e.isFile() && isPage(e.name)) out.push(q);
    }
  };
  for (const a of args) statSync(a).isDirectory() ? walk(a) : out.push(a);
  return out;
}

/** @param {string[]} argv @param {(s: string) => void} log @returns {number} exit code */
export function main(argv, log = console.log) {
  if (!argv.length || argv.includes('--help')) {
    log('Usage: npm run rag-lint -- <file or directory>...');
    return 2;
  }
  /** @type {string[]} */
  let files;
  try {
    files = collect(argv);
  } catch (e) {
    log(`rag-lint: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  let errors = 0;
  let warnings = 0;
  let failed = 0;
  for (const f of files) {
    const { findings } = lintPage(f, readFileSync(f, 'utf8'));
    const e = findings.filter((x) => x.severity === 'error');
    const w = findings.filter((x) => x.severity === 'warning');
    errors += e.length;
    warnings += w.length;
    if (e.length) failed++;
    if (!findings.length) continue;
    log(relative(process.cwd(), f) || f);
    for (const x of e) log(`  ${x.line}  error    ${x.rule}  ${x.message}`);
    for (const x of w) log(`  ${x.line}  warning  ${x.rule}  ${x.message}`);
  }
  log(
    `rag-lint: ${files.length} files, ${errors} errors in ${failed} files, ${warnings} warnings.`,
  );
  return errors ? 1 : 0;
}

// exitCode, not process.exit(): a piped stdout must drain before the process ends.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main(process.argv.slice(2));
