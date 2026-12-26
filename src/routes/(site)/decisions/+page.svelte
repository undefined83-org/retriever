<script lang="ts">
  import { COPY } from '#lib/site/messages';
  let { data } = $props();

  const href = (scope: string, sup: boolean) => {
    const p = new URLSearchParams();
    if (scope !== 'all') p.set('scope', scope);
    if (sup) p.set('superseded', '1');
    const qs = p.toString();
    return qs ? `/decisions?${qs}` : '/decisions';
  };
  const scopes = [
    { id: 'all', label: COPY.scopeAll },
    { id: 'org', label: COPY.scopeOrg },
    { id: 'product', label: COPY.scopeProduct },
    { id: 'agent', label: COPY.scopeAgent },
  ];
</script>

<svelte:head><title>{COPY.decisionsTitle} · {COPY.brand}</title></svelte:head>

<div class="kn-wrap">
  <div class="head">
    <div>
      <h1 class="kn-h1">{COPY.decisionsTitle}</h1>
      <p class="kn-lede">
        {COPY.decisionsLede}
        ({data.activeCount.toLocaleString('en')} / {data.supersededCount.toLocaleString('en')})
      </p>
    </div>
    <a class="kn-pill" class:active={data.includeSuperseded} href={href(data.scope, !data.includeSuperseded)}>
      {COPY.includeSuperseded}
    </a>
  </div>

  <div class="kn-pills">
    {#each scopes as s (s.id)}
      <a class="kn-pill" class:active={data.scope === s.id} href={href(s.id, data.includeSuperseded)}>
        {s.label}
      </a>
    {/each}
  </div>

  {#if data.items.length > 0}
    <div class="list">
      {#each data.items as r (r.key)}
        <a class="kn-hit" class:superseded={r.status === 'superseded'} href={r.href}>
          <div class="kn-hit-meta">
            <span class="kn-badge" class:ok={r.status === 'active'}>{r.status}</span>
            <span class="kn-badge accent">{r.scope}</span>
            {#if r.effectiveDate}<span class="kn-mono">{r.effectiveDate}</span>{/if}
            {#if r.supersededBy}
              <span class="kn-badge warn">{COPY.supersededBy} {r.supersededBy}</span>
            {/if}
            <span class="kn-hit-score">{r.updatedAgo}</span>
          </div>
          <div class="kn-hit-title">{r.title}</div>
          <span class="kn-mono kn-subtle">{r.key}</span>
        </a>
      {/each}
    </div>
  {:else}
    <div class="kn-card"><p class="kn-lede">{COPY.noDecisions}</p></div>
  {/if}
</div>

<style>
  .head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-sm);
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
  }
  .superseded {
    opacity: 0.72;
  }
</style>
