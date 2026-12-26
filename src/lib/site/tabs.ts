// Turns the server's stacked <section class="tab-panel"> blocks of a Starlight
// <Tabs> into a tablist. Without the script each tab stays a labelled section.

let n = 0;
/** An id no element has yet; heading ids come from page text, so they could match. */
const freshId = () => {
  let id: string;
  do id = `rtv-tabs-${++n}`;
  while (document.getElementById(`${id}-tab`) || document.getElementById(`${id}-panel`));
  return id;
};

export function enhanceTabs(root: HTMLElement) {
  for (const tabs of root.querySelectorAll<HTMLElement>('.tabs[data-tabs]:not([data-ready])')) {
    const panels = [...tabs.children].filter((c): c is HTMLElement =>
      c.classList.contains('tab-panel'),
    );
    if (!panels.length) continue;
    const list = document.createElement('div');
    list.className = 'tab-list';
    list.setAttribute('role', 'tablist');
    const buttons = panels.map((panel, i) => {
      const id = freshId();
      const b = document.createElement('button');
      b.type = 'button';
      b.id = `${id}-tab`;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-controls', `${id}-panel`);
      b.textContent = panel.dataset.label || `${i + 1}`;
      panel.id = `${id}-panel`;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', b.id);
      // A panel of plain text still needs a keyboard stop after its tab.
      panel.tabIndex = 0;
      list.append(b);
      return b;
    });
    const select = (i: number, focus = false) => {
      buttons.forEach((b, j) => {
        b.setAttribute('aria-selected', String(i === j));
        b.tabIndex = i === j ? 0 : -1;
        panels[j].hidden = i !== j;
      });
      if (focus) buttons[i].focus();
    };
    buttons.forEach((b, i) => {
      b.addEventListener('click', () => select(i));
      b.addEventListener('keydown', (e) => {
        const last = buttons.length - 1;
        const to: Record<string, number> = {
          ArrowRight: i === last ? 0 : i + 1,
          ArrowLeft: i === 0 ? last : i - 1,
          Home: 0,
          End: last,
        };
        if (!(e.key in to)) return;
        e.preventDefault();
        select(to[e.key], true);
      });
    });
    tabs.prepend(list);
    tabs.dataset.ready = '';
    select(0);
  }
}
