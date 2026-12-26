// Server-side Markdown for synced product docs. Page text is untrusted: raw
// HTML is shown as text, links are limited to safe schemes, and diagrams leave
// the server as inert text that the browser renders (Mermaid in strict mode,
// Excalidraw scenes through exportToSvg).
import { Marked, type Tokens, type TokenizerExtension, type RendererExtension } from 'marked';
import { slugify } from './docs-site';

export type Heading = { depth: number; text: string; id: string };
export type Rendered = { title: string; html: string; headings: Heading[]; diagrams: boolean };

const ASIDES: Record<string, string> = {
  note: 'Note',
  tip: 'Tip',
  caution: 'Caution',
  danger: 'Danger',
};

export const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
/** Plain text of rendered inline HTML; Svelte escapes it again where it is shown. */
export const unescapeHtml = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ENTITIES[e]);

const SITE = 'https://site.invalid';
const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

/**
 * Where a page link points, or null to drop it. `page` is the page's site path
 * and `dir` its source file's folder, both relative to the docs root. Links to
 * .md files resolve from the source folder; other relative links resolve from
 * the page URL, as on the published Starlight site.
 */
export function safeHref(href: string, project: string, page = '', dir = ''): string | null {
  const h = href.trim();
  // Browsers drop tabs and newlines inside URLs and read "\" as "/": refuse them
  // instead of judging a scheme the browser would read differently.
  if (!h || /[\u0000-\u001f\u007f\\]/.test(h)) return null;
  if (h.startsWith('#')) return h;
  if (h.startsWith('//')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(h)) {
    let u: URL;
    try {
      u = new URL(h);
    } catch {
      return null;
    }
    return SAFE_SCHEMES.has(u.protocol) ? u.href : null;
  }
  const folder = (x: string) => (x ? `${x.split('/').map(encodeURIComponent).join('/')}/` : '');
  const isDoc = /\.mdx?$/i.test(h.split(/[?#]/)[0]);
  const base = h.startsWith('/')
    ? `${SITE}/p/${project}/`
    : `${SITE}/p/${project}/${folder(isDoc ? dir : page)}`;
  let u: URL;
  try {
    u = new URL(h.startsWith('/') && !h.startsWith('/p/') ? h.slice(1) : h, base);
  } catch {
    return null;
  }
  if (u.origin !== SITE) return null;
  const path = u.pathname.replace(/\/index\.mdx?$/i, '/').replace(/\.mdx?$/i, '/');
  const out = path + u.search + u.hash;
  // Dot segments can leave "//host/..." or a bare "//" behind: judge the href the browser gets.
  try {
    return new URL(out, SITE).origin === SITE ? out : null;
  } catch {
    return null;
  }
}

/** Starlight components the site draws; any other component tag is dropped. */
const COMPONENTS = ['Aside', 'Card', 'CardGrid', 'LinkCard', 'Steps', 'TabItem', 'Tabs'] as const;
type Component = (typeof COMPONENTS)[number];
const KNOWN = new Set<string>(COMPONENTS);

/** Lines that are only a component tag we do not draw (<Badge/>, </Foo>), or an MDX import. */
const JSX_LINE = /^\s*<\/?([A-Z][\w.]*)(\s[^>]*)?\/?>\s*$/;
const IMPORT_LINE = /^import\s[^\n]*\sfrom\s*['"][^'"]+['"];?\s*$/;

type Fence = { char: string; len: number };
/**
 * The fence a line opens (```, ~~~~ …), or null. Any indentation counts: MDX
 * has no indented code, and fences inside list items or components are indented.
 * A backtick fence's info string cannot hold a backtick (CommonMark).
 */
const opensFence = (line: string): Fence | null => {
  const m = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m || (m[1][0] === '`' && m[2].includes('`'))) return null;
  return { char: m[1][0], len: m[1].length };
};
/** Whether `line` closes `fence`: the same character, at least as long, nothing after it. */
const closesFence = (f: Fence, line: string) =>
  new RegExp(String.raw`^[ \t]*[${f.char}]{${f.len},}[ \t]*$`).test(line);

function strip(markdown: string) {
  let fence: Fence | null = null;
  return markdown
    .split(/\r?\n/)
    .filter((line) => {
      if (fence) {
        if (closesFence(fence, line)) fence = null;
        return true;
      }
      if ((fence = opensFence(line))) return true;
      if (IMPORT_LINE.test(line)) return false;
      const m = JSX_LINE.exec(line);
      return !m || KNOWN.has(m[1]);
    })
    .join('\n');
}

/** An attribute value in braces, one level of nested braces deep: {"x"}, {`${a}x`}. */
const BRACED = String.raw`\{(?:[^{}]|\{[^{}]*\})*\}`;
const ATTR = String.raw`([A-Za-z_][\w-]*)(?:\s*=\s*("[^"]*"|'[^']*'|${BRACED}))?`;

/** A braced value as a string: a string literal, or a template whose only expression is Astro's base URL. */
function literal(expr: string): string | undefined {
  const m = /^\{\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)\s*\}$/.exec(expr);
  if (!m) return;
  if (m[3] === undefined) return m[1] ?? m[2];
  const t = m[3].replace(/\$\{\s*import\.meta\.env\.BASE_URL\s*\}/g, '/').replace(/^\/\//, '/');
  return t.includes('${') ? undefined : t;
}

/** Attributes of an MDX tag; values that are other expressions are left out. */
export function attributes(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of src.matchAll(new RegExp(ATTR, 'g'))) {
    const v = m[2];
    const value = v === undefined ? '' : v[0] === '{' ? literal(v) : v.slice(1, -1);
    if (value !== undefined) out[m[1]] = value;
  }
  return out;
}

/** Remove the indentation every non-blank line shares, so tab-indented children are not code. */
export function dedent(text: string) {
  const lines = text.split('\n');
  let common: string | undefined;
  for (const l of lines) {
    if (!l.trim()) continue;
    const ws = /^[ \t]*/.exec(l)![0];
    if (common === undefined) common = ws;
    else {
      let i = 0;
      while (i < common.length && i < ws.length && common[i] === ws[i]) i++;
      common = common.slice(0, i);
    }
    if (!common) return text;
  }
  return common
    ? lines.map((l) => l.slice(Math.min(common!.length, /^[ \t]*/.exec(l)![0].length))).join('\n')
    : text;
}

const ATTRS = String.raw`((?:\s+${ATTR.replace(/\((?!\?)/g, '(?:')})*)`;
const NAMES = COMPONENTS.join('|');
const OPEN = new RegExp(String.raw`^ {0,3}<(${NAMES})${ATTRS}\s*(/?)>[ \t]*(?:\n|$)`);
const CLOSE = new RegExp(String.raw`^ {0,3}</(${NAMES})\s*>[ \t]*(?:\n|$)`);

/** Nesting limit for components; deeper tags stay as escaped text. */
const MAX_DEPTH = 8;
/** Characters the component scanner may read per page, against pathological input. */
const SCAN_BUDGET = 4_000_000;
type Budget = { left: number };

/**
 * The text up to the line that closes `name`, counting nested `name` blocks.
 * Tags count only as whole lines outside fenced code; attribute values are
 * matched with their quotes, so "A > B" is not the end of a tag.
 */
function body(src: string, name: string, budget: Budget) {
  // Sticky, so a nested opening tag may span lines as the top-level one may.
  const open = new RegExp(String.raw`[ \t]*<${name}${ATTRS}\s*(/?)>[ \t]*(?:\n|$)`, 'y');
  const close = new RegExp(String.raw`^[ \t]*</${name}\s*>[ \t]*$`);
  let depth = 1;
  let fence: Fence | null = null;
  for (let pos = 0; pos < src.length;) {
    const nl = src.indexOf('\n', pos);
    const stop = nl < 0 ? src.length : nl;
    const line = src.slice(pos, stop);
    if ((budget.left -= line.length + 1) < 0) return;
    if (fence) {
      if (closesFence(fence, line)) fence = null;
    } else if (!(fence = opensFence(line))) {
      if (close.test(line)) {
        if (--depth === 0) return { inner: src.slice(0, pos), length: stop + (nl < 0 ? 0 : 1) };
      } else if (line.trimStart().startsWith(`<${name}`)) {
        open.lastIndex = pos;
        const m = open.exec(src);
        if (m) {
          if (!m[2]) depth++;
          if ((budget.left -= m[0].length) < 0) return;
          pos += m[0].length;
          continue;
        }
      }
    }
    pos = stop + 1;
  }
}

/**
 * Where a block extension may start, searched only up to the next blank line:
 * Marked uses the index only to cut the paragraph it is reading, so a tag
 * after the paragraph is found when that text is reached. Searching the whole
 * rest of the page on every paragraph made long pages quadratic.
 */
function startIn(src: string, re: RegExp) {
  const blank = /\n[ \t]*\n/.exec(src);
  return re.exec(blank ? src.slice(0, blank.index + 1) : src)?.index;
}

type ComponentToken = Tokens.Generic & { name: Component | null; attrs: Record<string, string> };

const aside: TokenizerExtension & RendererExtension = {
  name: 'aside',
  level: 'block',
  start: (src) => startIn(src, /^:::/m),
  tokenizer(src) {
    const m =
      /^:::(note|tip|caution|danger)(?:\[([^\]\n]*)\])?[^\n]*\n([\s\S]*?)\n:::[ \t]*(?:\n|$)/.exec(
        src,
      );
    if (!m) return;
    const token = {
      type: 'aside',
      raw: m[0],
      kind: m[1],
      label: m[2] || ASIDES[m[1]],
      tokens: [] as Tokens.Generic[],
    };
    this.lexer.blockTokens(m[3], token.tokens);
    return token;
  },
  renderer(token) {
    return `<aside class="aside aside-${token.kind}" aria-label="${escapeHtml(token.label)}"><p class="aside-title">${escapeHtml(token.label)}</p>${this.parser.parse(token.tokens!)}</aside>`;
  },
};

/**
 * Starlight components as site HTML: LinkCard is a link card, CardGrid a grid,
 * Steps a numbered list, Tabs a tab set (stacked until the page script makes
 * it a tablist), Aside an aside and Card a titled box.
 */
function components(link: (href: string) => string | null): TokenizerExtension & RendererExtension {
  const budget: Budget = { left: SCAN_BUDGET };
  let depth = 0;
  const START = new RegExp(String.raw`^ {0,3}</?(?:${NAMES})[\s/>]`, 'm');
  const drop = (raw: string): ComponentToken => ({ type: 'component', raw, name: null, attrs: {} });
  return {
    name: 'component',
    level: 'block',
    start: (src) => startIn(src, START),
    tokenizer(src) {
      if (depth >= MAX_DEPTH || budget.left <= 0) return;
      const closing = CLOSE.exec(src);
      // A close tag without its opening line is dropped, as other tag lines are.
      if (closing) return drop(closing[0]);
      const m = OPEN.exec(src);
      if (!m) return;
      if ((budget.left -= m[0].length) < 0) return;
      const name = m[1] as Component;
      const attrs = attributes(m[2]);
      let raw = m[0];
      let inner = '';
      if (!m[3]) {
        const b = body(src.slice(m[0].length), name, budget);
        // An opening line that never closes is dropped, as before components were drawn.
        if (!b) return budget.left < 0 ? undefined : drop(m[0]);
        inner = dedent(b.inner);
        raw += src.slice(m[0].length, m[0].length + b.length);
      }
      const token: ComponentToken = { type: 'component', raw, name, attrs, tokens: [] };
      if (inner.trim()) {
        depth++;
        try {
          this.lexer.blockTokens(inner, token.tokens);
        } finally {
          depth--;
        }
      }
      return token;
    },
    renderer(t) {
      const { name, attrs, tokens } = t as ComponentToken;
      if (!name) return '';
      const inner = tokens?.length ? this.parser.parse(tokens) : '';
      const title = attrs.title ? escapeHtml(attrs.title) : '';
      switch (name) {
        case 'CardGrid':
          return `<div class="card-grid">${inner}</div>\n`;
        case 'LinkCard': {
          const href = attrs.href ? link(attrs.href) : null;
          const text = `<span class="link-card-title">${title}</span>${attrs.description ? `<span class="link-card-text">${escapeHtml(attrs.description)}</span>` : ''}`;
          return href
            ? `<a class="link-card" href="${escapeHtml(href)}"${/^https?:/i.test(href) ? ' rel="noopener noreferrer"' : ''}>${text}</a>\n`
            : `<div class="link-card">${text}</div>\n`;
        }
        case 'Card':
          return `<div class="card">${title ? `<p class="card-title">${title}</p>` : ''}${inner}</div>\n`;
        case 'Steps':
          return `<div class="steps">${inner}</div>\n`;
        case 'Tabs':
          return `<div class="tabs" data-tabs>${inner}</div>\n`;
        case 'TabItem': {
          const label = escapeHtml(attrs.label ?? '');
          return `<section class="tab-panel" data-label="${label}"><p class="tab-label">${label}</p>${inner}</section>\n`;
        }
        case 'Aside': {
          const kind = attrs.type && Object.hasOwn(ASIDES, attrs.type) ? attrs.type : 'note';
          const label = attrs.title || ASIDES[kind];
          return `<aside class="aside aside-${kind}" aria-label="${escapeHtml(label)}"><p class="aside-title">${escapeHtml(label)}</p>${inner}</aside>\n`;
        }
      }
    },
  };
}

export function renderPage(markdown: string, project: string, page = '', dir = ''): Rendered {
  const headings: Heading[] = [];
  const ids = new Map<string, number>();
  let title = '';
  let diagrams = false;
  const md = new Marked({ gfm: true });
  md.use({
    extensions: [aside, components((href) => safeHref(href, project, page, dir))],
    renderer: {
      html: ({ text }) => escapeHtml(text),
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const plain = unescapeHtml(inner.replace(/<[^>]*>/g, ''));
        if (depth === 1 && !title) {
          title = plain;
          return '';
        }
        const base = slugify(plain);
        const n = ids.get(base) ?? 0;
        ids.set(base, n + 1);
        const id = n ? `${base}-${n}` : base;
        if (depth <= 3) headings.push({ depth, text: plain, id });
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}">${inner}</a></h${depth}>\n`;
      },
      code({ text, lang }) {
        const language = (lang ?? '').trim().split(/\s/)[0].toLowerCase();
        if (language === 'mermaid' || language === 'excalidraw') {
          diagrams = true;
          return `<figure class="diagram" tabindex="0"><pre class="diagram-source" tabindex="0" data-diagram="${language}">${escapeHtml(text)}</pre></figure>\n`;
        }
        const cls = /^[a-z0-9+#-]+$/.test(language) ? ` class="language-${language}"` : '';
        return `<pre tabindex="0"><code${cls}>${escapeHtml(text)}</code></pre>\n`;
      },
      link({ href, title: t, tokens }) {
        const inner = this.parser.parseInline(tokens);
        const safe = safeHref(href, project, page, dir);
        if (safe === null) return inner;
        const external = /^https?:/i.test(safe);
        return `<a href="${escapeHtml(safe)}"${t ? ` title="${escapeHtml(t)}"` : ''}${external ? ' rel="noopener noreferrer"' : ''}>${inner}</a>`;
      },
      image({ href, text }) {
        return /^https:\/\/[^\s\\]*$/i.test(href)
          ? `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}" loading="lazy" referrerpolicy="no-referrer">`
          : escapeHtml(text);
      },
    },
  });
  // Blocks that may scroll sideways must be reachable from the keyboard.
  const html = (md.parse(strip(markdown), { async: false }) as string).replaceAll(
    '<table>',
    '<table tabindex="0">',
  );
  return { title, html, headings, diagrams };
}
