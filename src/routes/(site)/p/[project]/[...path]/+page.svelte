<script lang="ts">
  import { drawDiagrams } from '#lib/site/diagrams';
  import { unzoom } from '#lib/site/zoom';
  import { enhanceTabs } from '#lib/site/tabs';
  let { data } = $props();
  let body: HTMLElement | undefined = $state();

  $effect(() => {
    data.html;
    if (body) enhanceTabs(body);
  });

  $effect(() => {
    data.html;
    if (!body || !data.diagrams) return;
    const el = body;
    const figures = [...el.querySelectorAll<HTMLElement>('figure.diagram')];
    const draw = () => void drawDiagrams(el);
    draw();
    window.addEventListener('retriever-theme', draw);
    return () => {
      window.removeEventListener('retriever-theme', draw);
      // Leaving the page closes a full-screen diagram and releases the page scroll.
      for (const f of figures) unzoom(f);
    };
  });

  const crumbs = $derived(
    data.path
      ? [
          { label: data.project.name, href: `/p/${data.project.slug}/` },
          ...data.path
            .split('/')
            .slice(0, -1)
            .map((s) => ({ label: s.replace(/[-_]+/g, ' '), href: null })),
        ]
      : [],
  );
</script>

<svelte:head><title>{data.title} · {data.project.name} · Retriever</title></svelte:head>

<article class="doc">
  {#if crumbs.length}
    <nav class="crumbs" aria-label="Breadcrumb">
      <ol>
        {#each crumbs as c}
          <li>
            {#if c.href}<a href={c.href}>{c.label}</a>{:else}<span>{c.label}</span>{/if}
          </li>
        {/each}
      </ol>
    </nav>
  {:else}
    <p class="crumbs">{data.project.name}</p>
  {/if}
  <h1>{data.title}</h1>
  <div class="prose" bind:this={body}>
    <!-- Server-rendered from untrusted Markdown: raw HTML escaped, links filtered (markdown.ts). -->
    {@html data.html}
  </div>
</article>

<style>
  .doc {
    max-width: 48rem;
  }
  .crumbs {
    margin: 0 0 var(--space-xs);
    font-size: 0.85rem;
    color: var(--color-text-subtle);
  }
  .crumbs ol {
    list-style: none;
    display: flex;
    flex-wrap: wrap;
    margin: 0;
    padding: 0;
  }
  .crumbs li + li::before {
    content: '/';
    margin: 0 var(--space-xs);
  }
  .crumbs span::first-letter {
    text-transform: uppercase;
  }
  .crumbs a {
    color: inherit;
  }
  h1 {
    margin: 0 0 var(--space-lg);
    font-family: var(--font-title);
    font-weight: var(--title-weight);
    letter-spacing: var(--title-track);
    font-size: 2rem;
    line-height: 1.2;
  }
</style>
