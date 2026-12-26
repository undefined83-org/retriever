// Draws the diagrams of a rendered page in the browser. Mermaid draws in its
// hand-drawn look (rough.js, the Excalidraw style) with strict security;
// ```excalidraw blocks hold an Excalidraw scene drawn by @excalidraw/utils.
// Both libraries load only on pages that have a diagram. On failure the
// source stays visible as a code block.

import { unzoom, zoomable } from './zoom';

const token = (name: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

let mermaidReady: Promise<typeof import('mermaid').default> | undefined;
const loadMermaid = () =>
  (mermaidReady ??= import('mermaid').then((m) => m.default)).catch((e) => {
    mermaidReady = undefined;
    throw e;
  });

let drawn = 0;
let generation = 0;

async function drawMermaid(source: string, dark: boolean) {
  const mermaid = await loadMermaid();
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    look: 'handDrawn',
    theme: 'base',
    darkMode: dark,
    fontFamily: token('--font-sans'),
    themeVariables: {
      background: token('--color-surface'),
      primaryColor: token('--color-surface-2'),
      primaryTextColor: token('--color-text'),
      primaryBorderColor: token('--color-border-strong'),
      secondaryColor: token('--color-surface-3'),
      tertiaryColor: token('--color-bg-alt'),
      lineColor: token('--color-text-muted'),
      textColor: token('--color-text'),
      mainBkg: token('--color-surface-2'),
      clusterBkg: token('--color-bg-alt'),
      clusterBorder: token('--color-border-strong'),
      noteBkgColor: token('--color-surface-3'),
      noteTextColor: token('--color-text'),
      edgeLabelBackground: token('--color-surface'),
    },
  });
  const { svg } = await mermaid.render(`diagram-${++drawn}`, source);
  return svg;
}

const RASTER = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
const LOCAL_REF = (v: string) => v.startsWith('#') || RASTER.test(v);
const SAFE_STYLE_URL =
  new RegExp(
    "^url\\(\\s*['\"]?(?:#[A-Za-z0-9_.:-]+|data:(?:font\\/[a-z0-9.+-]+|application\\/(?:x-)?font-[a-z0-9.+-]+" +
    "|image\\/(?:png|jpeg|gif|webp));base64,[A-Za-z0-9+/=]+)['\"]?\\s*\\)$",
    "i",
  );
const BLOCKED_ELEMENTS =
  'script, foreignObject, iframe, object, embed, a, animate, animateMotion, animateTransform, set, mpath, handler, listener, base, meta, link';
/** CSS text as the browser reads it: escapes decoded, comments gone. */
export const cssText = (v: string) =>
  v
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\\([0-9a-f]{1,6})\s?|\\([\s\S])/gi, (_, hex, ch) =>
      hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff) || 0xfffd) : ch,
    );
const COLOR = /^(#[0-9a-f]{3,8}|[a-z]+|(rgba?|hsla?)\([\d\s.,%/+-]*\))$/i;

/**
 * Keep only drawing: no scripts, SMIL animations, foreign HTML, links or event
 * handlers, and references only to inline fonts/raster images or same-document ids.
 */
export function cleanSvg(svg: SVGElement) {
  for (const el of svg.querySelectorAll(BLOCKED_ELEMENTS))
    el.replaceWith(...(el.localName === 'a' ? [...el.childNodes] : []));
  for (const el of [svg, ...svg.querySelectorAll('*')]) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'formaction' || name === 'action' || name === 'srcdoc')
        el.removeAttribute(attr.name);
      else if (
        (name === 'href' || name === 'xlink:href' || name === 'src') &&
        !LOCAL_REF(attr.value.trim())
      )
        el.removeAttribute(attr.name);
      else if (/(?:url|(?:-webkit-)?image-set)\s*\(\s*['"]?(?!#)/i.test(cssText(attr.value)))
        el.removeAttribute(attr.name);
    }
  }
  for (const style of svg.querySelectorAll('style'))
    // Decode CSS escapes and comments, drop @import and external/SVG url() or image-set(),
    // and strip angle brackets so decoded escapes like `\3c /style\3e` can never close `<style>`.
    style.textContent = cssText(style.textContent ?? '')
      .replace(/@import\b[^;]*(?:;|$)/gi, '')
      .replace(/(?:-webkit-)?image-set\s*\([^)]*\)/gi, 'none')
      .replace(/url\([^)]*\)/gi, (match) => (SAFE_STYLE_URL.test(match) ? match : 'none'))
      .replace(/[<>]/g, '');
  return svg;
}

async function drawExcalidraw(source: string, dark: boolean): Promise<SVGElement> {
  const scene = JSON.parse(source) as {
    elements?: Record<string, unknown>[];
    files?: Record<string, { dataURL?: unknown }>;
  };
  if (!Array.isArray(scene.elements)) throw new Error('not an Excalidraw scene');
  // Elements lose their links; embedded files must be inline raster images.
  // Colours must be plain colours, not paint references.
  const elements = scene.elements.map((e) => {
    const out: Record<string, unknown> = { ...e, link: null };
    for (const k of ['strokeColor', 'backgroundColor'])
      if (k in out && !(typeof out[k] === 'string' && COLOR.test(out[k] as string))) delete out[k];
    return out;
  });
  const files = Object.fromEntries(
    Object.entries(scene.files ?? {}).filter(
      ([, f]) => typeof f?.dataURL === 'string' && RASTER.test(f.dataURL),
    ),
  );
  const { exportScene } = await import('@excalidraw/utils');
  const svg = await exportScene({
    type: 'svg',
    // The scene format is Excalidraw's own; the library restores the elements itself.
    data: { elements: elements as never, files: files as never },
    config: { theme: dark ? 'dark' : 'light', canvasBackgroundColor: false },
  });
  svg.removeAttribute('width');
  svg.removeAttribute('height');
  return cleanSvg(svg);
}

/** Draw (or redraw after a theme switch) every diagram inside `root`. */
export async function drawDiagrams(root: HTMLElement) {
  const run = ++generation;
  const dark = document.documentElement.dataset.theme === 'dark';
  for (const figure of root.querySelectorAll<HTMLElement>('figure.diagram')) {
    const pre = figure.querySelector<HTMLElement>('pre[data-diagram]');
    if (!pre) continue;
    const kind = pre.dataset.diagram;
    const source = pre.textContent ?? '';
    try {
      const svg =
        kind === 'mermaid' ? await drawMermaid(source, dark) : await drawExcalidraw(source, dark);
      if (run !== generation) return;
      let out = figure.querySelector<HTMLElement>('.diagram-svg');
      if (!out) {
        const view = document.createElement('div');
        view.className = 'diagram-view';
        out = document.createElement('div');
        out.className = 'diagram-svg';
        view.append(out);
        figure.prepend(view);
      }
      if (typeof svg === 'string') out.innerHTML = svg;
      else out.replaceChildren(svg);
      out.setAttribute('role', 'img');
      out.setAttribute('aria-label', `${kind === 'mermaid' ? 'Diagram' : 'Drawing'}`);
      figure.dataset.state = 'drawn';
      zoomable(figure);
    } catch (e) {
      console.warn(`diagram ${kind} not drawn:`, (e as Error)?.message ?? e);
      if (run !== generation) return;
      unzoom(figure);
      figure.querySelector('.diagram-view')?.remove();
      figure.dataset.state = 'failed';
    }
  }
}
