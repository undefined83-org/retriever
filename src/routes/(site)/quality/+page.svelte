<script lang="ts">
  import { COPY } from '#lib/site/messages';
  let { data } = $props();
</script>

<svelte:head><title>{COPY.qualityTitle} · {COPY.brand}</title></svelte:head>

<div class="kn-wrap">
  <div>
    <h1 class="kn-h1">{COPY.qualityTitle}</h1>
    <p class="kn-lede">{COPY.qualityLede}</p>
  </div>

  <div class="kn-kpi-grid">
    <div class="kn-kpi">
      <div class="kn-kpi-k">{COPY.kpiSearches}</div>
      <div class="kn-kpi-v">{data.totalSearches.toLocaleString('en')}</div>
      <div class="kn-kpi-s">p95 {data.p95Ms.toLocaleString('en')} ms</div>
    </div>
    <div class="kn-kpi">
      <div class="kn-kpi-k">{COPY.kpiConfident}</div>
      <div class="kn-kpi-v ok">{data.confidentPct}%</div>
      <div class="kn-kpi-s">{COPY.rerankTag}</div>
    </div>
    <div class="kn-kpi">
      <div class="kn-kpi-k">{COPY.kpiLowConf}</div>
      <div class="kn-kpi-v warn">{data.lowConfCount.toLocaleString('en')}</div>
      <div class="kn-kpi-s">{data.unindexedCount.toLocaleString('en')} unindexed</div>
    </div>
    <div class="kn-kpi">
      <div class="kn-kpi-k">{COPY.kpiNoMatch}</div>
      <div class="kn-kpi-v err">{data.noMatchCount.toLocaleString('en')}</div>
      <div class="kn-kpi-s">{COPY.kpiSearches}</div>
    </div>
  </div>

  {#if data.weakQueries.length > 0}
    <div class="kn-table-wrap">
      <table class="kn-table">
        <thead>
          <tr>
            <th>{COPY.colQuery}</th>
            <th>{COPY.colCollection}</th>
            <th class="hide-sm">{COPY.colCaller}</th>
            <th>{COPY.colOutcome}</th>
          </tr>
        </thead>
        <tbody>
          {#each data.weakQueries as w, i (i)}
            <tr>
              <td>
                <div class="q-text">{w.query}</div>
                <div class="kn-subtle q-sub">
                  {w.ago}{#if w.unindexedProject} · {w.unindexedProject}{/if}
                </div>
              </td>
              <td><span class="kn-badge accent">{w.collection}</span></td>
              <td class="hide-sm kn-mono">{w.principal}</td>
              <td>
                <span class="kn-badge" class:err={w.kind === 'no_match'} class:warn={w.kind !== 'no_match'}>
                  {#if w.kind === 'no_match'}
                    {COPY.outcomeNoMatch}
                  {:else}
                    {w.topSemantic ?? 'low'}
                  {/if}
                </span>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <div class="kn-card"><p class="kn-lede">{COPY.noRecentMisses}</p></div>
  {/if}
</div>

<style>
  .ok { color: var(--color-success-text); }
  .warn { color: var(--color-warning-text); }
  .err { color: var(--color-danger-text); }
  .q-text { font-weight: 550; }
  .q-sub { font-size: 0.78rem; }
  @media (max-width: 720px) {
    .hide-sm { display: none; }
  }
</style>
