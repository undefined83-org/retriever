<script lang="ts">
  import { COPY } from '#lib/site/messages';
  let { data } = $props();
</script>

<svelte:head><title>{data.q ? `${data.q} · ` : ''}{COPY.navSearch} · {COPY.brand}</title></svelte:head>

<section class="kn-wrap" aria-labelledby="results-title">
  <h1 class="kn-h1" id="results-title">{data.q || COPY.navSearch}</h1>
  {#if data.q}
    {#if data.hits.length}
      <div class="list">
        {#each data.hits as h (h.href + h.title)}
          <a class="kn-hit" href={h.href}>
            <div class="kn-hit-meta">
              <span class="kn-badge accent">{h.collection}</span>
              {#if h.record}
                <span class="kn-badge ok">{h.record.scope} · {h.record.status}</span>
              {/if}
              <span>{h.where}</span>
              {#if h.score}<span class="kn-hit-score">{h.score}</span>{/if}
            </div>
            <div class="kn-hit-title">{h.title}</div>
            {#if h.passage}<p class="kn-hit-passage">{h.passage}</p>{/if}
          </a>
        {/each}
      </div>
    {:else}
      <div class="kn-card">
        <strong>{COPY.noResultsTitle}</strong>
        <p class="kn-lede">{COPY.noResultsBody}</p>
      </div>
    {/if}
  {/if}
</section>

<style>
  .list {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
  }
</style>
