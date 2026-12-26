// Pan and zoom for drawn diagrams. A diagram opens fitted to the column (never
// enlarged past its natural size); pinch, Ctrl+wheel, double-click, the +/−
// buttons and the + - 0 keys zoom it, and once it is zoomed one finger or the
// mouse pans it. The full-screen button shows it alone, fitted to the screen.

export type Size = { w: number; h: number };
/** Scale and offset of the drawing inside its view, in CSS pixels. */
export type View = { s: number; x: number; y: number };

export const MAX_SCALE = 4;
const STEP = 1.5;

/** Scale that shows the whole drawing: column width inline, the whole screen in full screen. */
export function fitScale(content: Size, box: Size, full: boolean): number {
  if (!content.w || !content.h || !box.w) return 1;
  return full && box.h
    ? Math.min(box.w / content.w, box.h / content.h, 2)
    : Math.min(box.w / content.w, 1);
}

/** Keep the scale in [min, MAX_SCALE], centre a dimension that fits and keep the drawing covering the view. */
export function clampView(v: View, content: Size, box: Size, min: number): View {
  const s = Math.min(Math.max(v.s, min), Math.max(MAX_SCALE, min));
  const axis = (pos: number, len: number, room: number) =>
    len <= room ? (room - len) / 2 : Math.min(0, Math.max(room - len, pos));
  return { s, x: axis(v.x, content.w * s, box.w), y: axis(v.y, content.h * s, box.h) };
}

/** Scale by `factor` keeping the drawing point under (px, py) in place. */
export function zoomAround(v: View, factor: number, px: number, py: number): View {
  const s = v.s * factor;
  return { s, x: px - (px - v.x) * factor, y: py - (py - v.y) * factor };
}

const ICONS = {
  out: '<path d="M5 12h14"/>',
  in: '<path d="M12 5v14M5 12h14"/>',
  fit: '<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>',
  full: '<path d="M8 3H3v5M21 8V3h-5M16 21h5v-5M3 16v5h5"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
};
const icon = (k: keyof typeof ICONS) =>
  `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[k]}</svg>`;

type Controller = { view: HTMLElement; reset(): void; destroy(): void };
const controllers = new WeakMap<HTMLElement, Controller>();

/** Undo `zoomable`: close full screen, release the page and remove the controls and listeners. */
export function unzoom(figure: HTMLElement) {
  controllers.get(figure)?.destroy();
}

/**
 * Make the drawing in `figure > .diagram-view > .diagram-svg` zoomable, or
 * refit it after a redraw. `unzoom` removes it again.
 */
export function zoomable(figure: HTMLElement) {
  const view = figure.querySelector<HTMLElement>('.diagram-view');
  const existing = controllers.get(figure);
  if (existing?.view === view) return existing.reset();
  existing?.destroy();
  const layer = view?.querySelector<HTMLElement>('.diagram-svg');
  if (!view || !layer || !figure.isConnected) return;

  const life = new AbortController();
  const { signal } = life;
  let content: Size = { w: 0, h: 0 };
  let v: View = { s: 1, x: 0, y: 0 };
  let min = 1;
  let fitted = true;
  let opener: HTMLElement | null = null;
  const full = () => figure.classList.contains('diagram-full');
  const box = (): Size => ({ w: view.clientWidth, h: view.clientHeight });
  const atMin = () => v.s <= min * 1.001;

  const tools = document.createElement('div');
  tools.className = 'diagram-tools';
  const button = (k: keyof typeof ICONS, label: string, on: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = icon(k);
    b.setAttribute('aria-label', label);
    b.title = label;
    b.addEventListener('click', on);
    tools.append(b);
    return b;
  };
  const outBtn = button('out', 'Zoom out', () => zoomBy(1 / STEP));
  const inBtn = button('in', 'Zoom in', () => zoomBy(STEP));
  const fitBtn = button('fit', 'Fit', () => fit());
  const fullBtn = button('full', 'Full screen', () => setFull(!full()));
  figure.append(tools);

  function apply() {
    layer!.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.s})`;
    const zoomed = !fitted && !atMin();
    view!.style.touchAction = zoomed ? 'none' : 'pan-y';
    view!.classList.toggle('is-zoomed', zoomed);
    outBtn.disabled = atMin();
    inBtn.disabled = v.s >= Math.max(MAX_SCALE, min) * 0.999;
    fitBtn.disabled = fitted;
  }
  function set(next: View, isFit = false) {
    fitted = isFit;
    v = clampView(next, content, box(), min);
    apply();
  }
  function measure() {
    const svg = layer!.querySelector('svg');
    const vb = svg?.viewBox.baseVal;
    content = vb && vb.width && vb.height ? { w: vb.width, h: vb.height } : { w: 0, h: 0 };
    if (svg && content.w) {
      svg.removeAttribute('style');
      svg.setAttribute('width', String(content.w));
      svg.setAttribute('height', String(content.h));
    }
    layer!.style.width = `${content.w}px`;
    layer!.style.height = `${content.h}px`;
  }
  /** Size the view for the current column or screen and recompute the fit scale. */
  function layout() {
    const inline = fitScale(content, { w: view!.clientWidth, h: 0 }, false);
    // Inline the view is as tall as the fitted drawing; zooming happens inside it.
    const height = full() ? '' : `${Math.ceil(content.h * inline)}px`;
    if (view!.style.height !== height) view!.style.height = height;
    min = fitScale(content, box(), full());
  }
  function fit() {
    layout();
    set({ s: min, x: 0, y: 0 }, true);
  }
  function zoomBy(factor: number, px = box().w / 2, py = box().h / 2) {
    set(zoomAround(v, factor, px, py));
  }
  function setFull(on: boolean) {
    if (on === full()) return;
    figure.classList.toggle('diagram-full', on);
    document.documentElement.classList.toggle('diagram-open', on);
    figure.setAttribute('aria-modal', String(on));
    if (on) figure.setAttribute('role', 'dialog');
    else figure.removeAttribute('role');
    fullBtn.innerHTML = icon(on ? 'close' : 'full');
    const label = on ? 'Close full screen' : 'Full screen';
    fullBtn.setAttribute('aria-label', label);
    fullBtn.title = label;
    fit();
    if (on) {
      opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      figure.focus({ preventScroll: true });
    } else {
      (opener?.isConnected ? opener : fullBtn).focus({ preventScroll: true });
      opener = null;
    }
  }

  // Full screen is modal: Tab stays on the diagram and its buttons, Escape closes it.
  document.addEventListener(
    'keydown',
    (e) => {
      if (!full()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        setFull(false);
      } else if (e.key === 'Tab') {
        const stops = [figure, ...tools.querySelectorAll<HTMLElement>('button:not(:disabled)')];
        const i = stops.indexOf(document.activeElement as HTMLElement);
        const next = e.shiftKey ? (i <= 0 ? stops.length - 1 : i - 1) : (i + 1) % stops.length;
        e.preventDefault();
        stops[next].focus();
      }
    },
    { signal },
  );

  // Pointers: two fingers pinch, one finger or the mouse pans a zoomed drawing.
  const pointers = new Map<number, { x: number; y: number }>();
  const local = (e: { clientX: number; clientY: number }) => {
    const r = view.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  view.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      pointers.set(e.pointerId, local(e));
      if (pointers.size === 2 || !fitted || e.pointerType === 'mouse') {
        // Capture keeps a drag on the drawing when the pointer leaves it; it fails for a lifted pointer.
        try {
          view.setPointerCapture(e.pointerId);
        } catch {
          // setPointerCapture throws if the pointer was already lifted.
        }
      }
    },
    { signal },
  );
  view.addEventListener(
    'pointermove',
    (e) => {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      if (e.pointerType === 'mouse' && !(e.buttons & 1)) {
        pointers.delete(e.pointerId);
        return;
      }
      const now = local(e);
      if (pointers.size === 2) {
        const [a, b] = [...pointers.entries()].map(([id, p]) => (id === e.pointerId ? now : p));
        const [pa, pb] = [...pointers.values()];
        const d0 = Math.hypot(pa.x - pb.x, pa.y - pb.y);
        const d1 = Math.hypot(a.x - b.x, a.y - b.y);
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const mid0 = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
        const z = zoomAround(v, d0 ? d1 / d0 : 1, mid0.x, mid0.y);
        set({ s: z.s, x: z.x + mid.x - mid0.x, y: z.y + mid.y - mid0.y });
        e.preventDefault();
      } else if (pointers.size === 1 && !fitted) {
        set({ s: v.s, x: v.x + now.x - prev.x, y: v.y + now.y - prev.y });
        e.preventDefault();
      }
      pointers.set(e.pointerId, now);
    },
    { signal },
  );
  // Releases are heard on the window too, so a press that ends outside the drawing is not left behind.
  const lift = (e: PointerEvent) => {
    if (!pointers.delete(e.pointerId)) return;
    if (!fitted && atMin()) set({ s: min, x: 0, y: 0 }, true);
  };
  for (const type of ['pointerup', 'pointercancel'] as const)
    window.addEventListener(type, lift, { signal });
  view.addEventListener('lostpointercapture', lift, { signal });
  // Trackpad pinch arrives as Ctrl+wheel; a plain wheel keeps scrolling the page.
  view.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const p = local(e);
      zoomBy(Math.exp(-e.deltaY * 0.01), p.x, p.y);
    },
    { passive: false, signal },
  );
  view.addEventListener(
    'dblclick',
    (e) => {
      const p = local(e);
      if (fitted) zoomBy(2, p.x, p.y);
      else fit();
    },
    { signal },
  );
  figure.addEventListener(
    'keydown',
    (e) => {
      if (e.target !== figure && e.target !== view) return;
      const pan = 40;
      const keys: Record<string, () => void> = {
        '+': () => zoomBy(STEP),
        '=': () => zoomBy(STEP),
        '-': () => zoomBy(1 / STEP),
        '0': () => fit(),
        ArrowLeft: () => set({ ...v, x: v.x + pan }),
        ArrowRight: () => set({ ...v, x: v.x - pan }),
        ArrowUp: () => set({ ...v, y: v.y + pan }),
        ArrowDown: () => set({ ...v, y: v.y - pan }),
      };
      const run = keys[e.key];
      if (!run || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.startsWith('Arrow') && fitted) return;
      e.preventDefault();
      run();
    },
    { signal },
  );
  // A new column or screen size refits a fitted drawing and re-clamps a zoomed one.
  const resize = new ResizeObserver(() => {
    if (fitted) return fit();
    layout();
    set(v);
  });
  resize.observe(view);

  const controller: Controller = {
    view,
    reset() {
      measure();
      fit();
    },
    destroy() {
      setFull(false);
      // Closing full screen may have focused a button that is about to go.
      const refocus = tools.contains(document.activeElement);
      life.abort();
      resize.disconnect();
      pointers.clear();
      tools.remove();
      if (refocus && figure.isConnected) figure.focus({ preventScroll: true });
      controllers.delete(figure);
    },
  };
  controllers.set(figure, controller);
  controller.reset();
}
