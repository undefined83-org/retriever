<script lang="ts">
  import '@retriever/design-system/tokens/semantic.css';
  import '@retriever/design-system/tokens/themes/retriever';
  import '@retriever/design-system/svelte/styles.css';
  import '../../lib/site/site.css';
  import { page } from '$app/state';
  const refused = $derived(page.url.searchParams.has('refused'));
  const failed = $derived(page.url.searchParams.has('failed'));
</script>

<svelte:head><title>Sign in · Retriever</title></svelte:head>

<main class="signin">
  <img class="logo logo-light" src="/brand/rag-retriever-light.png" alt="" width="72" height="72" />
  <img class="logo logo-dark" src="/brand/rag-retriever-dark.png" alt="" width="72" height="72" />
  <h1>Retriever</h1>
  {#if refused}
    <p role="alert">This account has no access.</p>
  {:else if failed}
    <p role="alert">Sign-in did not finish. Try again.</p>
  {/if}
  <a class="ds-btn ds-btn--primary" href="/auth/login" data-sveltekit-reload>Sign in</a>
</main>

<style>
  .signin {
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--space-md);
    padding: var(--space-lg);
    text-align: center;
  }
  .logo {
    width: 4.5rem;
    height: 4.5rem;
  }
  .logo-dark,
  :global([data-theme='dark']) .logo-light {
    display: none;
  }
  :global([data-theme='dark']) .logo-dark {
    display: block;
  }
  h1 {
    margin: 0;
    font-family: var(--font-title);
    font-weight: var(--title-weight);
    letter-spacing: var(--title-track);
    font-size: 1.75rem;
  }
  p {
    margin: 0;
    color: var(--color-danger-text);
  }
  a {
    min-height: 2.75rem;
    padding-inline: var(--space-lg);
    font-size: 0.95rem;
    text-decoration: none;
  }
</style>
