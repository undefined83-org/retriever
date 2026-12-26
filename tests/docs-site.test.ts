import { describe, expect, it } from 'vitest';
import {
  parseOrigin,
  splitTitle,
  summaryOf,
  pageHref,
  slugify,
  snippet,
} from '#lib/server/docs-site';
import { attributes, dedent, renderPage, safeHref } from '#lib/server/markdown';
import { clampView, fitScale, MAX_SCALE, zoomAround } from '#lib/site/zoom';
import { cleanSvg, cssText } from '#lib/site/diagrams';
import { parseHTML } from 'linkedom';

describe('docs site origins', () => {
  it('maps GitLab Starlight pages to project paths', () => {
    expect(
      parseOrigin(
        'https://gitlab.example/upstream/-/blob/main/docs/src/content/docs/features/private-agents.md',
      ),
    ).toEqual({ project: 'ao-next', path: 'features/private-agents', dir: 'features' });
    expect(
      parseOrigin(
        'https://gitlab.example/example/observatory/-/blob/main/docs/src/content/docs/index.mdx',
      ),
    ).toEqual({ project: 'observatory', path: '', dir: '' });
    expect(
      parseOrigin(
        'https://gitlab.example/example/x/-/blob/main/docs/src/content/docs/guide/index.md',
      ),
    ).toEqual({ project: 'x', path: 'guide', dir: 'guide' });
  });
  it('maps GitHub docs folders', () => {
    expect(
      parseOrigin('https://github.com/sample/sample/blob/dev/docs/current/ARCHITECTURE.md'),
    ).toEqual({
      project: 'sample',
      path: 'ARCHITECTURE',
      dir: '',
    });
  });
  it('finds the docs root after a ref with slashes', () => {
    expect(
      parseOrigin(
        'https://gitlab.example/g/p/-/blob/release/2026.11/docs/src/content/docs/a/b.md',
      ),
    ).toEqual({ project: 'p', path: 'a/b', dir: 'a' });
  });
  it('counts generic docs roots only right after the ref', () => {
    expect(
      parseOrigin('https://gitlab.example/g/p/-/blob/main/manual/docs/intro.md'),
    ).toEqual({ project: 'p', path: 'manual/docs/intro', dir: 'manual/docs' });
    expect(parseOrigin('https://gitlab.example/g/p/-/blob/main/docs/a/b.md')).toEqual({
      project: 'p',
      path: 'a/b',
      dir: 'a',
    });
  });
  it('skips origins that do not decode', () => {
    expect(parseOrigin('https://gitlab.example/g/p/-/blob/main/docs/100%.md')).toBeNull();
  });
  it('encodes page paths in hrefs', () => {
    expect(pageHref({ project: 'p', path: 'a/x#y' })).toBe('/p/p/a/x%23y/');
  });
  it('rejects non-pages and traversal', () => {
    expect(parseOrigin('https://example.com/a.pdf')).toBeNull();
    expect(parseOrigin('not a url')).toBeNull();
    expect(
      parseOrigin('https://gitlab.example/g/p/-/blob/main/docs/a%2F..%2Fx.md'),
    ).toBeNull();
  });
  it('splits product titles and builds hrefs', () => {
    expect(splitTitle('AO-Next: Private agents', 'ao-next')).toEqual(['AO-Next', 'Private agents']);
    expect(splitTitle('Plain', 'p')).toEqual(['p', 'Plain']);
    expect(pageHref({ project: 'auth', path: '' })).toBe('/p/auth/');
    expect(pageHref({ project: 'auth', path: 'guides/adopting' })).toBe('/p/auth/guides/adopting/');
    expect(slugify('Run `npm ci` — now!')).toBe('run-npm-ci-now');
  });
  it('takes the first prose paragraph as the summary', () => {
    expect(summaryOf('# Auth\n\nShared sign-in for **every** [product](/x/).\n\n## More')).toBe(
      'Shared sign-in for every product.',
    );
    expect(summaryOf('# T\n\n:::note\nx\n:::\n\n- list\n\nReal text.')).toBe('Real text.');
    expect(summaryOf('# T\n\n' + 'a'.repeat(400)).length).toBe(260);
  });
});

describe('docs renderer', () => {
  const page = `# Title <x>

Desc with <b>bold</b> & [link](/using/x/) [bad](javascript:alert(1)) [rel](../a.md#h)

<CardGrid>
<script>alert(1)</script>

:::note[Heads up]
Inside **aside** <img src=x onerror=1>
:::

## Section A
## Section A

\`\`\`mermaid
graph TD; A-->B
\`\`\`

\`\`\`ts
const a = 1 < 2;
\`\`\`
`;
  const r = renderPage(page, 'auth', 'using/y', 'using');
  it('takes the H1 as title and leaves it out of the body', () => {
    expect(r.title).toBe('Title <x>');
    expect(r.html).not.toMatch(/<h1/);
  });
  it('never emits raw HTML from the page', () => {
    expect(r.html).not.toMatch(/<script|<b>|<img src=x|onerror=1"|<CardGrid/);
    expect(r.html).toContain('&lt;script&gt;');
    expect(r.html).toContain('&lt;b&gt;bold&lt;/b&gt;');
  });
  it('drops unsafe links and rewrites site links', () => {
    expect(r.html).not.toContain('javascript:');
    expect(r.html).toContain('href="/p/auth/using/x/"');
    expect(r.html).toContain('href="/p/auth/a/#h"');
  });
  it('renders asides, unique heading ids and diagrams', () => {
    expect(r.html).toMatch(/<aside class="aside aside-note" aria-label="Heads up">/);
    expect(r.html).toContain('<strong>aside</strong>');
    expect(r.headings.map((h) => h.id)).toEqual(['section-a', 'section-a-1']);
    expect(r.diagrams).toBe(true);
    expect(r.html).toContain('data-diagram="mermaid">graph TD; A--&gt;B</pre>');
    expect(r.html).toContain('<code class="language-ts">const a = 1 &lt; 2;</code>');
  });
  it('limits link schemes', () => {
    expect(safeHref('https://a.b/c', 'p')).toBe('https://a.b/c');
    expect(safeHref('mailto:x@y', 'p')).toBe('mailto:x@y');
    expect(safeHref('data:text/html,x', 'p')).toBeNull();
    expect(safeHref('//evil.example/x', 'p')).toBeNull();
    expect(safeHref('/p/other/', 'p')).toBe('/p/other/');
    expect(safeHref('#frag', 'p')).toBe('#frag');
  });
  it('refuses URLs a browser would read differently', () => {
    expect(safeHref('java\tscript:alert(1)', 'p')).toBeNull();
    expect(safeHref('jav\nascript:alert(1)', 'p')).toBeNull();
    expect(safeHref('t\tel:123', 'p')).toBeNull();
    expect(safeHref('\\\\evil.example', 'p')).toBeNull();
    expect(safeHref('JavaScript:alert(1)', 'p')).toBeNull();
  });
  it('resolves .md links from the source folder and others from the page', () => {
    // guides/setup.md is shown at /p/p/guides/setup/
    expect(safeHref('sibling.md', 'p', 'guides/setup', 'guides')).toBe('/p/p/guides/sibling/');
    expect(safeHref('../ref/x.md#a', 'p', 'guides/setup', 'guides')).toBe('/p/p/ref/x/#a');
    expect(safeHref('sub/index.md', 'p', 'guides', 'guides')).toBe('/p/p/guides/sub/');
    expect(safeHref('../other/', 'p', 'guides/setup', 'guides')).toBe('/p/p/guides/other/');
    expect(safeHref('/guides/x/', 'p', 'a', 'a')).toBe('/p/p/guides/x/');
    expect(safeHref('../../../../x.md', 'p', 'a', 'a')).toBe('/x/');
  });
  it('keeps folders with URL delimiters and judges only the path as .md', () => {
    expect(safeHref('child.md', 'p', 'a#b/x', 'a#b')).toBe('/p/p/a%23b/child/');
    expect(safeHref('?tab=api.md', 'p', 'guides/setup', 'guides')).toBe(
      '/p/p/guides/setup/?tab=api.md',
    );
  });
  it('never returns a link that leaves the site', () => {
    expect(safeHref('../../../..//evil.example/x', 'p', 'a', 'a')).toBeNull();
  });
});

describe('snippet', () => {
  it('drops markdown syntax and table rules, clips at a word', () => {
    expect(snippet('| A | B |\n|---|---|\n| `x` | **y** [z](/q) |')).toBe('A · B x · y z');
    const s = snippet('word '.repeat(80), 24);
    expect(s.endsWith('word…')).toBe(true);
    expect(s.length).toBeLessThanOrEqual(25);
  });
});

describe('diagram css', () => {
  it('reads escapes and comments the way the browser does', () => {
    expect(cssText('u\\72 l(https://x)')).toBe('url(https://x)');
    expect(cssText('ur/**/l(\\68ttps://x)')).toBe('url(https://x)');
    expect(cssText('url(#a)')).toBe('url(#a)');
  });
  it('strips CSS breakout escapes, @import, image-set, SVG data URLs, and SMIL elements in cleanSvg', () => {
    const raw = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">
      <style>
        \\3c /style\\3e \\3c img src=x onerror=alert(1)\\3e ;
        @import "https://evil.example/leak.css";
        .a { background: image-set("https://evil.example/bg.png" 1x); }
        .b { fill: url(data:image/svg+xml;base64,PHN2Zy8+); }
        .c { src: url(data:font/woff2;base64,d09GMg==); fill: url(#grad); }
        .d { background: url(https://evil.example/x.png); }
      </style>
      <set attributeName="href" to="javascript:alert(1)" />
      <animate attributeName="xlink:href" values="https://evil.example/x" />
      <rect style="background: -webkit-image-set('https://evil.example/p.png' 1x)" formaction="https://evil.example" />
      <a href="https://evil.example"><text>keep text</text></a>
    </svg>`;
    const svg = parseHTML(raw).document.querySelector('svg') as unknown as SVGElement;
    const cleaned = cleanSvg(svg);
    expect(cleaned.hasAttribute('onload')).toBe(false);
    expect(cleaned.querySelectorAll('set, animate, a')).toHaveLength(0);
    expect(cleaned.querySelector('text')?.textContent).toBe('keep text');
    const rect = cleaned.querySelector('rect')!;
    expect(rect.hasAttribute('style')).toBe(false);
    expect(rect.hasAttribute('formaction')).toBe(false);
    const css = cleaned.querySelector('style')!.textContent ?? '';
    expect(css).not.toMatch(/[<>]|@import|evil\.example|image-set|svg\+xml/i);
    expect(css).toContain('url(data:font/woff2;base64,d09GMg==)');
    expect(css).toContain('url(#grad)');
  });
});

describe('Starlight components', () => {
  const page = `# Home

import { CardGrid, LinkCard } from '@astrojs/starlight/components';

## What it does

<CardGrid>
	<LinkCard
		title="Agents and groups"
		description="An agent is a named harness."
		href="/features/agents/"
	/>
	<LinkCard title="Base" href={\`\${import.meta.env.BASE_URL}guides/adopting/\`} />
	<LinkCard title="Bad <b>" href="javascript:alert(1)" />
	<LinkCard title="Expr" href={someVar} />
</CardGrid>

<Steps>

1. Open it.

   Indented step text.

2. Then this.

</Steps>

<Tabs>
<TabItem label="In the browser">
Click **go**.
</TabItem>
<TabItem label="API">
\`\`\`sh
curl <id>
\`\`\`
</TabItem>
</Tabs>

<Aside type="caution" title="Today">
	Only the **contract** exists.
</Aside>

<Badge text="new" />
`;
  const r = renderPage(page, 'ao-next', '', '');
  it('draws link cards in a grid with site links', () => {
    expect(r.html).toContain(
      '<div class="card-grid"><a class="link-card" href="/p/ao-next/features/agents/">',
    );
    expect(r.html).toContain(
      '<span class="link-card-title">Agents and groups</span><span class="link-card-text">An agent is a named harness.</span>',
    );
    expect(r.html).toContain('<a class="link-card" href="/p/ao-next/guides/adopting/">');
  });
  it('keeps unsafe and unknown hrefs out of link cards', () => {
    expect(r.html).not.toContain('javascript:');
    expect(r.html).toContain(
      '<div class="link-card"><span class="link-card-title">Bad &lt;b&gt;</span></div>',
    );
    expect(r.html).toContain(
      '<div class="link-card"><span class="link-card-title">Expr</span></div>',
    );
  });
  it('draws steps, tabs and asides, and drops imports and unknown tags', () => {
    expect(r.html).toMatch(
      /<div class="steps"><ol>\s*<li><p>Open it.<\/p>\s*<p>Indented step text.<\/p>/,
    );
    expect(r.html).toContain(
      '<div class="tabs" data-tabs><section class="tab-panel" data-label="In the browser"><p class="tab-label">In the browser</p><p>Click <strong>go</strong>.</p>',
    );
    expect(r.html).toContain('<code class="language-sh">curl &lt;id&gt;</code>');
    expect(r.html).toMatch(
      /<aside class="aside aside-caution" aria-label="Today"><p class="aside-title">Today<\/p><p>Only the <strong>contract<\/strong> exists.<\/p>/,
    );
    expect(r.html).not.toMatch(
      /&lt;\/?(CardGrid|LinkCard|Steps|Tabs|TabItem|Aside|Badge)|import \{|<pre><code>/,
    );
  });
  it('reads tag attributes', () => {
    expect(
      attributes(` a="x" b='y' c={"z"} d={\`\${import.meta.env.BASE_URL}w/\`} e={v} f`),
    ).toEqual({ a: 'x', b: 'y', c: 'z', d: '/w/', f: '' });
  });
  it('removes shared indentation only', () => {
    expect(dedent('\t<A />\n\n\t\t<B />')).toBe('<A />\n\n\t<B />');
    expect(dedent('x\n  y')).toBe('x\n  y');
  });
});

describe('diagram zoom', () => {
  const content = { w: 1000, h: 2000 };
  it('fits the column without enlarging, and the screen in full screen', () => {
    expect(fitScale(content, { w: 340, h: 0 }, false)).toBeCloseTo(0.34);
    expect(fitScale({ w: 200, h: 100 }, { w: 340, h: 0 }, false)).toBe(1);
    expect(fitScale(content, { w: 390, h: 700 }, true)).toBeCloseTo(0.35);
  });
  it('centres what fits and keeps a zoomed drawing covering the view', () => {
    const box = { w: 340, h: 680 };
    expect(clampView({ s: 0.34, x: 50, y: 9 }, content, box, 0.34)).toEqual({
      s: 0.34,
      x: 0,
      y: 0,
    });
    expect(clampView({ s: 1, x: 100, y: -5000 }, content, box, 0.34)).toEqual({
      s: 1,
      x: 0,
      y: -1320,
    });
    expect(clampView({ s: 0.1, x: 0, y: 0 }, content, box, 0.34).s).toBe(0.34);
    expect(clampView({ s: 1, x: 0, y: 0 }, { w: 200, h: 100 }, { w: 340, h: 100 }, 1)).toEqual({
      s: 1,
      x: 70,
      y: 0,
    });
    expect(clampView({ s: 99, x: 0, y: 0 }, content, box, 0.34).s).toBe(MAX_SCALE);
  });
  it('zooms around the pointer', () => {
    expect(zoomAround({ s: 1, x: 0, y: 0 }, 2, 100, 50)).toEqual({ s: 2, x: -100, y: -50 });
  });
});

describe('Starlight component edge cases', () => {
  const html = (s: string) => renderPage(s, 'p', '', '').html;
  it('ignores tags inside fenced code and quoted ">"', () => {
    expect(html('<Steps>\n\n~~~xml\n</Steps>\n~~~\n\n1. Do this.\n\n</Steps>')).toBe(
      '<div class="steps"><pre tabindex="0"><code class="language-xml">&lt;/Steps&gt;</code></pre>\n<ol>\n<li>Do this.</li>\n</ol>\n</div>\n',
    );
    expect(html('<Card>\n<Card title="A > B" />\n</Card>')).toBe(
      '<div class="card"><div class="card"><p class="card-title">A &gt; B</p></div>\n</div>\n',
    );
  });
  it('keeps imports inside longer fences', () => {
    expect(html('~~~~\n```\nimport sample from "module";\n~~~~')).toContain('import sample from');
  });
  it('falls back to a note for inherited Aside types', () => {
    expect(html('<Aside type="toString">\ny\n</Aside>')).toContain(
      '<aside class="aside aside-note" aria-label="Note">',
    );
  });
  it('drops unmatched tag lines', () => {
    expect(html('</Card>\ntext')).toBe('<p>text</p>\n');
    expect(html('<Card>\ntext')).toBe('<p>text</p>\n');
  });
  it('limits nesting and scanning work', () => {
    const deep = '<Card>\n'.repeat(20) + 'x\n' + '</Card>\n'.repeat(20);
    expect(html(deep).match(/class="card"/g)).toHaveLength(8);
    const t = performance.now();
    html('<Card>\n'.repeat(20000) + 'x');
    html(('<Card>\n' + 'a\n'.repeat(50)).repeat(5000));
    expect(performance.now() - t).toBeLessThan(2000);
  });
  it('stays linear on long pages without components', () => {
    // 1.6 MB of short paragraphs; searching the rest of the page per paragraph took ~18 s.
    const page = 'Some words in a paragraph here.\n\n'.repeat(50000) + '<Card>\nend\n</Card>';
    const t = performance.now();
    expect(html(page)).toContain('<div class="card"><p>end</p>\n</div>');
    expect(performance.now() - t).toBeLessThan(3000);
  });
  it('renders a card without a link when the href is malformed', () => {
    expect(safeHref('/p/../.md', 'p', '', '')).toBeNull();
    expect(html('<LinkCard title="Docs" href="/p/../.md" />')).toBe(
      '<div class="link-card"><span class="link-card-title">Docs</span></div>\n',
    );
  });
  it('nests a component whose opening tag spans lines', () => {
    expect(
      html('<Card title="Outer">\n<Card\n  title="Inner"\n>\nin\n</Card>\nafter\n</Card>'),
    ).toBe(
      '<div class="card"><p class="card-title">Outer</p><div class="card"><p class="card-title">Inner</p><p>in</p>\n</div>\n<p>after</p>\n</div>\n',
    );
  });
  it('reads indented fences and backtick info strings as CommonMark does', () => {
    expect(html('- item\n\n    ```mdx\n    <Badge />\n    ```')).toContain('&lt;Badge /&gt;');
    expect(html('<Card>\n  ```mdx\n  <Badge />\n  ```\n</Card>')).toContain('&lt;Badge /&gt;');
    const page = html('``` a`b\n\nimport X from "x";\n\n<Card>\nkept\n</Card>');
    expect(page).not.toContain('import X');
    expect(page).toContain('<div class="card"><p>kept</p>');
  });
});
