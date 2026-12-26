<script lang="ts">
  import { COPY } from '#lib/site/messages';
  let { data } = $props();
</script>

<svelte:head><title>{data.meta.label} · {COPY.brand}</title></svelte:head>

<div class="kn-wrap">
  <div class="head">
    <div>
      <h1 class="kn-h1">{data.meta.label}</h1>
      <p class="kn-lede">{data.meta.description}</p>
    </div>
    <span class="kn-badge accent">
      {data.meta.count.toLocaleString('en')} {COPY.sourcesLabel} · {COPY.syncedPrefix} {data.meta.updatedAgo}
    </span>
  </div>

  <div class="kn-grid-3">
    {#each data.groups as g (g.slug)}
      <article class="kn-card group-card">
        <div class="group-top">
          <a class="group-title" href={g.href}>{g.name}</a>
          <span class="kn-badge">{g.count.toLocaleString('en')}</span>
        </div>
        {#if g.summary}<p class="group-summary">{g.summary}</p>{/if}
        {#if g.items.length > 1}
          <ul class="group-items">
            {#each g.items.slice(0, 4) as item (item.id)}
              <li><a href={item.href}>{item.title}</a></li>
            {/each}
          </ul>
        {/if}
      </article>
    {/each}
  </div>
</div>

<style>
  .head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-sm);
  }
  .group-card {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
  }
  .group-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-xs);
  }
  .group-title {
    font-weight: 650;
    font-size: 0.98rem;
    color: var(--color-link);
    text-decoration: none;
  }
  .group-title:hover {
    text-decoration: underline;
  }
  .group-summary {
    margin: 0;
    font-size: 0.85rem;
    color: var(--color-text-muted);
  }
  .group-items {
    list-style: none;
    margin: var(--space-2xs) 0 0;
    padding: var(--space-xs) 0 0;
    border-top: 1px solid var(--color-hairline);
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 0.82rem;
  }
  .group-items a {
    color: var(--color-text-muted);
    text-decoration: none;
  }
  .group-items a:hover {
    color: var(--color-link);
  }
</style>
