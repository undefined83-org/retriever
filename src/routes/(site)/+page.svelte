<script lang="ts">
  import { COPY } from '#lib/site/messages';
  let { data } = $props();

  const colHref = (colId: string) => {
    const p = new URLSearchParams();
    if (data.q) p.set('q', data.q);
    if (data.mode !== 'auto') p.set('mode', data.mode);
    if (colId !== 'all') p.set('col', colId);
    const qs = p.toString();
    return qs ? `/?${qs}` : '/';
  };
</script>

<svelte:head><title>{COPY.brand}</title></svelte:head>

<div class="kn-wrap">
  <div>
    <h1 class="kn-h1">{COPY.homeTitle}</h1>
    <p class="kn-lede">{COPY.homeLede}</p>
  </div>

  <form class="kn-search-hero" action="/" method="GET" role="search">
    {#if data.col !== 'all'}
      <input type="hidden" name="col" value={data.col} />
    {/if}
    <input
      type="search"
      name="q"
      value={data.q}
      placeholder={COPY.homeSearchPlaceholder}
      aria-label={COPY.topbarJumpAria}
      autocomplete="off"
      maxlength="500"
    />
    {#key data.mode}
      <select name="mode" aria-label={COPY.modeAria}>
        <option value="auto" selected={data.mode === 'auto'}>{COPY.modeAuto}</option>
        <option value="keyword" selected={data.mode === 'keyword'}>{COPY.modeKeyword}</option>
        <option value="semantic" selected={data.mode === 'semantic'}>{COPY.modeSemantic}</option>
      </select>
    {/key}
  </form>

  <div class="kn-pills">
    <a class="kn-pill" class:active={data.col === 'all'} href={colHref('all')}>
      <span>{COPY.allCollections}</span>
      <span>{data.totalSources.toLocaleString('en')}</span>
    </a>
    {#each data.collections as col (col.id)}
      <a class="kn-pill" class:active={data.col === col.id} href={colHref(col.id)}>
        <span>{col.short}</span>
        <span>{col.count.toLocaleString('en')}</span>
      </a>
    {/each}
  </div>

  <div>
    <div class="section-bar">
      <span class="rail-section-title" style="padding:0">
        {data.q ? COPY.resultsHeading : COPY.featuredHeading} ({data.hits.length})
      </span>
      <span class="kn-subtle" style="font-size:0.78rem">{COPY.rerankTag}</span>
    </div>

    {#if data.hits.length > 0}
      <div class="hit-list">
        {#each data.hits as h (h.href + h.title)}
          <a class="kn-hit" href={h.href}>
            <div class="kn-hit-meta">
              <span class="kn-badge accent">{h.collection}</span>
              {#if h.record}
                <span class="kn-badge ok">{h.record.scope} · {h.record.status}</span>
              {/if}
              <span>{h.where}</span>
              {#if h.score || h.updatedAgo}
                <span class="kn-hit-score">
                  {#if h.score}{h.score}{/if}{#if h.score && h.updatedAgo} · {/if}{h.updatedAgo}
                </span>
              {/if}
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
  </div>

  <div class="kn-split">
    <section class="kn-card">
      <div class="card-head">
        <strong>{COPY.recentDecisionsTitle}</strong>
        <a class="kn-btn" href="/decisions">{COPY.allDecisionsLink}</a>
      </div>
      {#if data.recentDecisions.length > 0}
        <div class="dec-list">
          {#each data.recentDecisions as dec (dec.key)}
            <a class="dec-row" href={dec.href}>
              <div class="kn-hit-meta">
                <span class="kn-badge accent">{dec.scope}</span>
                {#if dec.effectiveDate}<span class="kn-mono">{dec.effectiveDate}</span>{/if}
              </div>
              <div class="dec-title">{dec.title}</div>
            </a>
          {/each}
        </div>
      {:else}
        <p class="kn-lede">{COPY.noDecisions}</p>
      {/if}
    </section>

    <section class="kn-card">
      <div class="card-head">
        <strong>{COPY.healthCardTitle}</strong>
        <a class="kn-btn" href="/quality">{COPY.healthOpenLink}</a>
      </div>
      <div class="mini-kpis">
        <div class="mini-kpi">
          <div class="kn-kpi-k">{COPY.kpiConfidentShort}</div>
          <div class="mini-val ok">{data.quality.confidentPct}%</div>
        </div>
        <div class="mini-kpi">
          <div class="kn-kpi-k">{COPY.kpiUrlRefreshShort}</div>
          <div class="mini-val" class:err={data.failingUrlCount > 0} class:ok={data.failingUrlCount === 0}>
            {#if data.failingUrlCount > 0}
              {data.failingUrlCount.toLocaleString('en')}
            {:else}
              {COPY.urlRefreshHealthy}
            {/if}
          </div>
        </div>
      </div>
      <p class="kn-lede" style="margin-top:var(--space-xs)">
        {#if data.quality.latestMiss}
          {COPY.latestMissPrefix} <strong>{data.quality.latestMiss}</strong>
        {:else}
          {COPY.noRecentMisses}
        {/if}
      </p>
    </section>
  </div>
</div>

<style>
  .section-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: var(--space-xs);
  }
  .hit-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-xs);
    margin-bottom: var(--space-xs);
  }
  .dec-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
  }
  .dec-row {
    display: block;
    padding-top: var(--space-xs);
    border-top: 1px solid var(--color-hairline);
    color: inherit;
    text-decoration: none;
  }
  .dec-row:hover .dec-title {
    color: var(--color-link);
  }
  .dec-title {
    font-size: 0.88rem;
    font-weight: 550;
    margin-top: 2px;
  }
  .mini-kpis {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--space-xs);
  }
  .mini-kpi {
    padding: var(--space-xs) var(--space-sm);
    border-radius: var(--radius-control);
    background: var(--color-bg-alt);
  }
  .mini-val {
    font-size: 1.1rem;
    font-weight: 700;
  }
  .mini-val.ok {
    color: var(--color-success-text);
  }
  .mini-val.err {
    color: var(--color-danger-text);
  }
</style>
