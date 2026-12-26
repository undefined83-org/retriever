<script lang="ts">
  import { COPY } from '#lib/site/messages';
  let { data } = $props();
</script>

<svelte:head><title>{data.renderedTitle} · {data.collectionLabel} · {COPY.brand}</title></svelte:head>

<article class="doc-wrap">
  <div class="doc-bar">
    <a class="kn-btn" href={data.collectionHref}>{COPY.backTo} {data.collectionLabel}</a>
    {#if data.record?.sourceUrl}
      <a class="kn-btn" href={data.record.sourceUrl} target="_blank" rel="noreferrer">{COPY.originLink}</a>
    {:else if data.origin && /^https?:\/\//.test(data.origin)}
      <a class="kn-btn" href={data.origin} target="_blank" rel="noreferrer">{COPY.originLink}</a>
    {/if}
  </div>

  <div class="kn-hit-meta">
    <span class="kn-badge accent">{data.collection}</span>
    {#if data.record}
      <span class="kn-badge" class:ok={data.record.status === 'active'}>{data.record.status}</span>
      <span class="kn-badge">{data.record.scope}</span>
      {#if data.record.effectiveDate}<span class="kn-mono">{data.record.effectiveDate}</span>{/if}
      {#if data.record.supersededBy}
        <span class="kn-badge warn">{COPY.supersededBy} {data.record.supersededBy}</span>
      {/if}
    {/if}
    <span>{COPY.syncedPrefix} {data.updatedAgo}</span>
  </div>

  <h1 class="kn-h1">{data.renderedTitle}</h1>

  <div class="prose">{@html data.html}</div>
</article>

<style>
  .doc-wrap {
    max-width: 50rem;
    display: flex;
    flex-direction: column;
    gap: var(--space-sm);
  }
  .doc-bar {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-xs);
  }
</style>
