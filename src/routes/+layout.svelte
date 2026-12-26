<script lang="ts">
  import { page } from '$app/state';
  import { onMount } from 'svelte';
  import { shown, startTelemetry } from '#lib/telemetry';

  const screens: Record<string, string> = {
    '/(site)': 'docs_home',
    '/(site)/c/[collection]': 'collection_browse',
    '/(site)/s/[id]': 'source_view',
    '/(site)/decisions': 'standing_decisions',
    '/(site)/quality': 'search_quality',
    '/(site)/jobs': 'sources_jobs',
    '/(site)/p/[project]/[...path]': 'docs_page',
    '/(site)/search': 'docs_search',
    '/(plain)/console': 'console',
    '/(plain)/docs': 'agent_docs',
    '/signin': 'sign_in',
  };

  onMount(startTelemetry);
  $effect(() => {
    const screen = page.route.id && screens[page.route.id];
    if (screen && page.status < 400) shown(screen);
  });

  let { children } = $props();
</script>

<svelte:head>
  <link rel="icon" href="/brand/rag-retriever-light.ico" media="(prefers-color-scheme: light)" />
  <link rel="icon" href="/brand/rag-retriever-dark.ico" media="(prefers-color-scheme: dark)" />
</svelte:head>
{@render children()}
