<script lang="ts">
  import { COPY } from '#lib/site/messages';
  let { data, form } = $props();
</script>

<svelte:head><title>{COPY.jobsTitle} · {COPY.brand}</title></svelte:head>

<div class="kn-wrap">
  <div>
    <h1 class="kn-h1">{COPY.jobsTitle}</h1>
    <p class="kn-lede">{COPY.jobsLede}</p>
  </div>

  {#if form?.queued}
    <div class="kn-badge ok" style="align-self:flex-start">{COPY.refreshQueued}</div>
  {/if}

  {#if data.scheduledUrls.length > 0}
    <div class="kn-table-wrap">
      <table class="kn-table">
        <thead>
          <tr>
            <th>{COPY.colScheduledUrl}</th>
            <th class="hide-sm">{COPY.colCadence}</th>
            <th>{COPY.colStatus}</th>
            <th>{COPY.colAction}</th>
          </tr>
        </thead>
        <tbody>
          {#each data.scheduledUrls as u (u.id)}
            <tr>
              <td>
                <a class="src-link" href="/s/{u.id}/">{u.title}</a>
                <div class="kn-subtle sub">{u.collection} · {u.lastRefreshAgo}</div>
              </td>
              <td class="hide-sm">{u.cadence}</td>
              <td>
                <span
                  class="kn-badge"
                  class:err={u.status === 'failing'}
                  class:warn={u.status === 'stale'}
                  class:ok={u.status === 'ok'}
                >
                  {u.status}
                </span>
              </td>
              <td>
                <form method="POST" action="?/refresh">
                  <input type="hidden" name="source_id" value={u.id} />
                  <button class="kn-btn" type="submit">{COPY.refreshBtn}</button>
                </form>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <div class="kn-card"><p class="kn-lede">{COPY.noScheduledUrls}</p></div>
  {/if}

  {#if data.recentJobs.length > 0}
    <div class="kn-table-wrap">
      <table class="kn-table">
        <thead>
          <tr>
            <th>{COPY.colRecentJob}</th>
            <th>{COPY.colKind}</th>
            <th>{COPY.colStatus}</th>
          </tr>
        </thead>
        <tbody>
          {#each data.recentJobs as j (j.id)}
            <tr>
              <td>
                <div class="src-title">{j.source}</div>
                <div class="kn-subtle sub">
                  {j.collection} · {j.when}{#if j.note} · {j.note}{/if}
                </div>
              </td>
              <td><span class="kn-badge">{j.kind}</span></td>
              <td>
                <span
                  class="kn-badge"
                  class:err={j.status === 'failed'}
                  class:ok={j.status === 'succeeded'}
                >
                  {j.status}
                </span>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <div class="kn-card"><p class="kn-lede">{COPY.noRecentJobs}</p></div>
  {/if}
</div>

<style>
  .src-link {
    font-weight: 600;
    color: var(--color-link);
    text-decoration: none;
  }
  .src-link:hover { text-decoration: underline; }
  .src-title { font-weight: 550; }
  .sub { font-size: 0.78rem; }
  @media (max-width: 720px) {
    .hide-sm { display: none; }
  }
</style>
