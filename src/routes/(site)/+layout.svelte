<script lang="ts">
  import '@retriever/design-system/tokens/semantic.css';
  import '@retriever/design-system/tokens/themes/retriever';
  import '@retriever/design-system/svelte/styles.css';
  import '../../lib/site/site.css';
  import '../../lib/site/rail.css';
  import { page } from '$app/state';
  import { afterNavigate } from '$app/navigation';
  import { COPY } from '#lib/site/messages';
  import { buildTree, type TreeNode } from '#lib/site/tree';

  let { data, children } = $props();

  let drawer = $state(false);
  let collapsed = $state(false);
  let theme = $state<'light' | 'dark'>('light');
  $effect(() => {
    theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  });
  afterNavigate(() => (drawer = false));

  function toggleTheme() {
    theme = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('retriever-theme', theme);
    } catch {
      // localStorage may be unavailable in restricted or private browsing contexts.
    }
    window.dispatchEvent(new CustomEvent('retriever-theme'));
  }

  function toggleSidebar() {
    if (typeof window !== 'undefined' && window.innerWidth <= 900) drawer = !drawer;
    else collapsed = !collapsed;
  }

  const current = $derived(page.url.pathname);
  const onHome = $derived(current === '/');
  const inProductDocs = $derived(
    current.startsWith('/p/') || current === '/c/product-docs',
  );
  const q = $derived(page.url.searchParams.get('q') ?? '');
  const trees = $derived(
    data.projects.map((p) => ({
      ...p,
      home: p.pages.find((x) => x.path === ''),
      tree: buildTree(p.pages),
    })),
  );
  const contains = (n: TreeNode): boolean => n.page?.href === current || n.children.some(contains);
</script>

{#snippet branch(nodes: TreeNode[])}
  <ul>
    {#each nodes as n (n.key)}
      <li>
        {#if n.children.length && !n.page}
          <details open={contains(n)}>
            <summary>{n.label}</summary>
            {@render branch(n.children)}
          </details>
        {:else if n.page}
          <a href={n.page.href} aria-current={n.page.href === current ? 'page' : undefined}>
            {n.label}
          </a>
          {#if n.children.length}{@render branch(n.children)}{/if}
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

<svelte:window onkeydown={(e) => e.key === 'Escape' && (drawer = false)} />

<div class="rail-shell" class:drawer-open={drawer} class:collapsed>
  <header class="rail-top">
    <button
      class="rail-icon-btn"
      type="button"
      aria-label={COPY.navToggleLabel}
      aria-controls="sidebar"
      aria-expanded={drawer || !collapsed}
      onclick={toggleSidebar}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" /></svg>
    </button>
    <a class="rail-brand" href="/">
      <img
        class="rail-logo rail-logo-light"
        src="/brand/rag-retriever-light.png"
        alt=""
        width="28"
        height="28"
      />
      <img
        class="rail-logo rail-logo-dark"
        src="/brand/rag-retriever-dark.png"
        alt=""
        width="28"
        height="28"
      />
      <span>{COPY.brand}</span>
    </a>

    {#if !onHome}
      <form class="rail-top-search" action="/" method="GET" role="search">
        <input
          type="search"
          name="q"
          value={q}
          placeholder={COPY.topbarJumpPlaceholder}
          aria-label={COPY.topbarJumpAria}
          autocomplete="off"
          maxlength="500"
        />
      </form>
    {/if}

    <div class="rail-top-right">
      {#if onHome && data.syncedAt}
        <span class="rail-top-meta">
          {COPY.rerankTag} · {COPY.syncedPrefix} {data.syncedAgo}
        </span>
      {/if}
      <button
        class="rail-icon-btn"
        type="button"
        aria-label={theme === 'dark' ? COPY.lightTheme : COPY.darkTheme}
        onclick={toggleTheme}
      >
        {#if theme === 'dark'}
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2" />
            <path d="M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
          </svg>
        {:else}
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />
          </svg>
        {/if}
      </button>
      <form method="POST" action="/auth/logout" data-sveltekit-reload>
        <button class="rail-icon-btn" type="submit" aria-label={COPY.signOut} title={COPY.signOut}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M14 4.5h4.5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H14M10 8l-4 4 4 4M6 12h10" />
          </svg>
        </button>
      </form>
    </div>
  </header>

  <button
    class="rail-scrim"
    type="button"
    tabindex="-1"
    aria-hidden="true"
    onclick={() => (drawer = false)}
  ></button>

  <aside class="rail-sidebar" id="sidebar">
    <ul class="rail-nav-list">
      <li>
        <a class="rail-nav-link" href="/" aria-current={onHome ? 'page' : undefined}>
          <span class="rail-nav-label">{COPY.navSearch}</span>
          <span class="kn-badge">{data.totalSources.toLocaleString('en')}</span>
        </a>
      </li>
    </ul>

    <nav aria-label={COPY.navKnowledge}>
      <h2 class="rail-section-title">{COPY.navKnowledge}</h2>
      <ul class="rail-nav-list">
        {#each data.collections as col (col.id)}
          {@const active =
            current === col.href ||
            (col.id === 'product-docs' && current.startsWith('/p/'))}
          <li>
            <a class="rail-nav-link" href={col.href} aria-current={active ? 'page' : undefined}>
              <span class="rail-nav-label">{col.label}</span>
              <span class="kn-badge">{col.count.toLocaleString('en')}</span>
            </a>
          </li>
        {/each}
      </ul>
    </nav>

    <nav aria-label={COPY.navOperations}>
      <h2 class="rail-section-title">{COPY.navOperations}</h2>
      <ul class="rail-nav-list">
        <li>
          <a
            class="rail-nav-link"
            href="/quality"
            aria-current={current === '/quality' ? 'page' : undefined}
          >
            <span class="rail-nav-label">{COPY.navQuality}</span>
            {#if data.weakCount > 0}
              <span class="kn-badge warn">{data.weakCount.toLocaleString('en')}</span>
            {/if}
          </a>
        </li>
        <li>
          <a
            class="rail-nav-link"
            href="/jobs"
            aria-current={current === '/jobs' ? 'page' : undefined}
          >
            <span class="rail-nav-label">{COPY.navJobs}</span>
            {#if data.failingUrlCount > 0}
              <span class="kn-badge err">{data.failingUrlCount.toLocaleString('en')}</span>
            {/if}
          </a>
        </li>
      </ul>
    </nav>

    {#if inProductDocs && trees.length > 0}
      <div class="rail-tree">
        {#each trees as p (p.slug)}
          {@const here = current.startsWith(`/p/${p.slug}/`)}
          <details open={here}>
            <summary>
              <span>{p.name}</span>
              <span class="kn-badge">{p.pages.length}</span>
            </summary>
            {#if p.home}
              <ul>
                <li>
                  <a
                    href={p.home.href}
                    aria-current={p.home.href === current ? 'page' : undefined}
                  >
                    {COPY.openProductHome}
                  </a>
                </li>
              </ul>
            {/if}
            {@render branch(p.tree)}
          </details>
        {/each}
      </div>
    {/if}

    <div class="rail-footer">
      <span>
        {data.totalSources.toLocaleString('en')} {COPY.sourcesLabel} · {COPY.syncedPrefix}
        {#if data.syncedAt}
          <time datetime={data.syncedAt} title={data.syncedAt}>{data.syncedAgo}</time>
        {:else}
          {data.syncedAgo}
        {/if}
      </span>
      <div><span class="kn-badge ok">{COPY.sessionBadge}</span></div>
    </div>
  </aside>

  <main class="rail-main" id="main">{@render children()}</main>
</div>
