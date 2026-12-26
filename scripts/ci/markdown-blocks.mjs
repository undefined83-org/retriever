// The chunker's markdownBlocks and headingLines, verbatim (src/lib/server/chunker.ts), for
// rag-lint, which must split pages exactly as ingest does. tests/rag-lint.test.ts checks they agree.
import { Lexer } from 'marked';

/** The chunker's heading pattern, verbatim. */
const HEADING_LINE = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;

/** @typedef {{ index: number, length: number, depth: number, title: string }} HeadingLine */
/** A top-level Markdown block: its marked token type and its first and past-last line.
 * @typedef {{ type: string, line: number, end: number }} Block
 */
/**
 * The top-level blocks of a page as marked's CommonMark lexer parses it, by line of `text`
 * (`\r\n`, `\r` and `\n` all end a line). Each token's `raw` is found in order in the page;
 * text the lexer leaves out of every token (a repeated link definition) belongs to no block.
 * Returns null if a token's text is not found, so callers can fall back to a plain scan.
 * @param {string} text @returns {Block[] | null}
 */
export function markdownBlocks(text) {
  const norm = text.replace(/\r\n?/g, '\n');
  const starts = [0];
  for (let i = 0; i < norm.length; i++) if (norm[i] === '\n') starts.push(i + 1);
  /** @param {number} pos */
  const lineOf = (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  /** @type {Block[]} */
  const out = [];
  let at = 0;
  for (const t of new Lexer({ gfm: true }).lex(norm)) {
    if (!t.raw) continue;
    const idx = norm.startsWith(t.raw, at) ? at : norm.indexOf(t.raw, at);
    if (idx < 0) return null;
    const last = idx + t.raw.length;
    out.push({
      type:
        t.type === 'heading' && !String(/** @type {{ text?: string }} */ (t).text ?? '').trim()
          ? 'empty_heading'
          : t.type,
      line: lineOf(idx),
      end: lineOf(Math.max(idx, last - 1)) + 1,
    });
    at = last;
  }
  return out;
}
/**
 * The ATX heading lines of a Markdown page that start a section (retriever#25): top-level,
 * non-empty headings as CommonMark parses them (marked's lexer), so a `# comment` inside fenced
 * code, a list item or a block quote is not a section. Setext headings are ignored. Offsets are
 * in `text` as given. If the lexer's tokens cannot be placed, every ATX line counts, as before v3.
 * @param {string} text @returns {HeadingLine[]}
 */
export function headingLines(text) {
  const starts = [0];
  for (const m of text.matchAll(/\r\n?|\n/g))
    starts.push(/** @type {number} */ (m.index) + m[0].length);
  /** @param {number} n */
  const line = (n) => {
    const from = starts[n];
    const to = n + 1 < starts.length ? starts[n + 1] : text.length;
    return text.slice(from, to).replace(/\r?\n$|\r$/, '');
  };
  const blocks = markdownBlocks(text);
  const lines = blocks
    ? blocks.filter((b) => b.type === 'heading').map((b) => b.line)
    : starts.map((_, n) => n);
  /** @type {HeadingLine[]} */
  const out = [];
  for (const n of lines) {
    const m = HEADING_LINE.exec(line(n));
    if (m) out.push({ index: starts[n], length: line(n).length, depth: m[1].length, title: m[2] });
  }
  return out;
}
