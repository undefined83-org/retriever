import { Lexer } from 'marked';
import { LIMITS } from './config';
import { ServiceError } from './errors';
export type Page = { text: string; page: number | null };
export type Chunk = {
  ordinal: number;
  text: string;
  heading_path: string[];
  page: number | null;
  char_start: number;
  char_end: number;
};
/** An ATX heading line: up to 3 spaces, 1 to 6 `#`, a space, the heading text. */
const HEADING = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
/** A heading line of a page: its offset, its length without the line ending, depth and text. */
export type HeadingLine = { index: number; length: number; depth: number; title: string };
/** A top-level Markdown block: its marked token type and its first and past-last line. */
export type Block = { type: string; line: number; end: number };
/**
 * The top-level blocks of a page as marked's CommonMark lexer parses it, by line of `text`
 * (`\r\n`, `\r` and `\n` all end a line). Each token's `raw` is found in order in the page;
 * text the lexer leaves out of every token (a repeated link definition) belongs to no block.
 * Returns null if a token's text is not found, so callers can fall back to a plain scan.
 */
export function markdownBlocks(text: string): Block[] | null {
  const norm = text.replace(/\r\n?/g, '\n');
  const starts = [0];
  for (let i = 0; i < norm.length; i++) if (norm[i] === '\n') starts.push(i + 1);
  const lineOf = (pos: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const out: Block[] = [];
  let at = 0;
  for (const t of new Lexer({ gfm: true }).lex(norm)) {
    if (!t.raw) continue;
    const idx = norm.startsWith(t.raw, at) ? at : norm.indexOf(t.raw, at);
    if (idx < 0) return null;
    const last = idx + t.raw.length;
    out.push({
      type:
        t.type === 'heading' && !String((t as { text?: string }).text ?? '').trim()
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
 */
export function headingLines(text: string): HeadingLine[] {
  const starts = [0];
  for (const m of text.matchAll(/\r\n?|\n/g)) starts.push(m.index + m[0].length);
  const line = (n: number) => {
    const from = starts[n];
    const to = n + 1 < starts.length ? starts[n + 1] : text.length;
    return text.slice(from, to).replace(/\r?\n$|\r$/, '');
  };
  const blocks = markdownBlocks(text);
  const lines = blocks
    ? blocks.filter((b) => b.type === 'heading').map((b) => b.line)
    : starts.map((_, n) => n);
  const out: HeadingLine[] = [];
  for (const n of lines) {
    const m = HEADING.exec(line(n));
    if (m) out.push({ index: starts[n], length: line(n).length, depth: m[1].length, title: m[2] });
  }
  return out;
}
export function chunkPages(pages: Page[], format: string): Chunk[] {
  const chunks: Chunk[] = [];
  for (const page of pages) {
    // `heading`: length of the block's own heading line at its start (0 when it has none).
    const boundaries: { start: number; end: number; headings: string[]; heading: number }[] = [];
    if (format === 'markdown') {
      const headings: string[] = [];
      let start = 0;
      let previous: string[] = [];
      const found = headingLines(page.text);
      const lineLength = new Map(found.map((m) => [m.index, m.length]));
      const headingAt = (at: number) => lineLength.get(at) ?? 0;
      for (const match of found) {
        if (match.index > start)
          boundaries.push({
            start,
            end: match.index,
            headings: previous,
            heading: headingAt(start),
          });
        headings.length = match.depth - 1;
        headings[match.depth - 1] = match.title;
        previous = headings.filter(Boolean);
        start = match.index;
      }
      boundaries.push({
        start,
        end: page.text.length,
        headings: previous,
        heading: headingAt(start),
      });
    } else boundaries.push({ start: 0, end: page.text.length, headings: [], heading: 0 });
    for (const block of boundaries) {
      let start = block.start;
      while (start < block.end) {
        let end = Math.min(start + LIMITS.chunkChars, block.end);
        if (end < block.end) end = snapEnd(page.text, start, end, block.start + block.heading);
        const text = page.text.slice(start, end);
        // Only the block's own heading line counts as a heading; a "# comment" in code is text.
        // A window that is still inside a long heading line has no text of its own either.
        const body = page.text.slice(Math.max(start, block.start + block.heading), end);
        if (text.trim() && (format !== 'markdown' || body.trim()))
          chunks.push({
            ordinal: chunks.length,
            text,
            heading_path: block.headings,
            page: page.page,
            char_start: start,
            char_end: end,
          });
        if (chunks.length > LIMITS.chunks)
          throw new ServiceError('too_large', `Source exceeds ${LIMITS.chunks} chunks`);
        if (end === block.end) break;
        start = Math.max(start + 1, end - LIMITS.overlap);
      }
    }
  }
  return chunks;
}
/** Joins the page title and heading path in the embedded prefix. */
export const CONTEXT_SEPARATOR = ' › ';
/** One title or heading longer than this is shortened with an ellipsis before token counting. */
export const CONTEXT_SEGMENT_CHARS = 80;
/**
 * Budget for the whole prefix, separators and ellipses included, counted with the pinned
 * tokenizer: under a tenth of bge-small's 512-token input.
 */
export const CONTEXT_PREFIX_TOKENS = 48;
export type TokenCount = (text: string) => number;
const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
/**
 * "Page title › H1 › H2", embedded before each chunk's text (retriever#10). A heading equal
 * to the one before it (usually the H1 repeating the title) appears once. A prefix over
 * CONTEXT_PREFIX_TOKENS first drops middle headings as "…" (keeping the title and the nearest
 * headings), then drops whole trailing parts, then cuts characters off the title.
 */
export function contextPrefix(
  title: string | null | undefined,
  headings: string[],
  countTokens: TokenCount,
) {
  const parts: string[] = [];
  for (const raw of [title ?? '', ...headings]) {
    let part = normalize(raw);
    if (part.length > CONTEXT_SEGMENT_CHARS)
      part = part.slice(0, CONTEXT_SEGMENT_CHARS - 1).trimEnd() + '…';
    if (part && part.toLowerCase() !== parts.at(-1)?.toLowerCase()) parts.push(part);
  }
  if (!parts.length) return '';
  const fits = (prefix: string) => countTokens(prefix) <= CONTEXT_PREFIX_TOKENS;
  const join = (list: string[]) => list.join(CONTEXT_SEPARATOR);
  if (fits(join(parts))) return join(parts);
  // Keep the title and as many of the nearest headings as fit, eliding the middle.
  for (let keep = parts.length - 2; keep >= 1; keep--) {
    const elided = join([parts[0], '…', ...parts.slice(-keep)]);
    if (fits(elided)) return elided;
  }
  // Then drop whole trailing parts.
  for (let count = parts.length - 1; count >= 1; count--) {
    const leading = join(parts.slice(0, count));
    if (fits(leading)) return leading;
  }
  // Then cut characters off the title, ending in an ellipsis.
  const first = parts[0];
  let low = 0,
    high = first.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(first.slice(0, mid).trimEnd() + '…')) low = mid;
    else high = mid - 1;
  }
  return low ? first.slice(0, low).trimEnd() + '…' : '';
}
/** The text given to the embedder. Stored and returned passages stay the original chunk text. */
export function embeddingText(
  title: string | null | undefined,
  chunk: Pick<Chunk, 'text' | 'heading_path'>,
  countTokens: TokenCount,
) {
  const prefix = contextPrefix(title, chunk.heading_path, countTokens);
  return prefix ? `${prefix}\n\n${chunk.text}` : chunk.text;
}
export function citation(sourceId: string, version: number, ordinal: number) {
  return `${sourceId}@v${version}#c${ordinal}`;
}
export function parseCitation(value: string) {
  const m = /^(src_[A-Za-z0-9_-]+)@v([1-9]\d*)#c(0|[1-9]\d*)$/.exec(value);
  if (!m || !Number.isSafeInteger(Number(m[2])) || !Number.isSafeInteger(Number(m[3])))
    throw new ServiceError('invalid_input', 'Invalid citation id');
  return { sourceId: m[1], version: Number(m[2]), ordinal: Number(m[3]) };
}

/**
 * End a window at the strongest break in its last 30%: blank line, line end, sentence end, then space (#32).
 * Breaks inside the heading line (before `bodyStart`) never count, so a window keeps text of its own.
 */
export function snapEnd(text: string, start: number, end: number, bodyStart = start): number {
  let body = bodyStart;
  while (body < end && /\s/.test(text[body])) body++; // the window's own text starts after this
  const floor = Math.max(start + Math.floor((end - start) * 0.7), body);
  for (const mark of ['\n\n', '\n', '. ', ' ']) {
    const at = text.lastIndexOf(mark, end - mark.length);
    if (at > floor) return at + mark.length;
  }
  return end;
}
