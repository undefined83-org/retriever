<script lang="ts">
  import '@retriever/design-system/tokens/semantic.css';
  import '@retriever/design-system/tokens/themes/retriever';
  let { children } = $props();
</script>

<main>{@render children()}</main>

<style>
  :global(:root) {
    font-family: var(--font-sans);
    color-scheme: light;
    color: var(--color-text);
    background: var(--color-bg);
    line-height: 1.6;
  }
  :global(:root[data-theme='dark']) {
    color-scheme: dark;
  }
  :global(body) {
    margin: 0;
  }
  main {
    max-width: 1040px;
    padding: 3rem 1.5rem;
    margin: auto;
  }
  :global(a) {
    color: var(--color-link);
  }
  :global(h1) {
    font-size: 2.2rem;
    line-height: 1.2;
  }
  :global(h2) {
    margin-top: 2.4rem;
  }
  :global(pre) {
    overflow: auto;
    background: var(--color-code-bg);
    color: var(--color-code-text);
    padding: 1rem;
    border-radius: var(--radius-md);
    font-size: 0.85rem;
  }
  :global(code) {
    overflow-wrap: anywhere;
  }
  :global(table) {
    border-collapse: collapse;
    width: 100%;
    font-size: 0.9rem;
    display: block;
    overflow: auto;
  }
  :global(th),
  :global(td) {
    text-align: left;
    border-bottom: 1px solid var(--color-hairline);
    padding: 0.6rem;
    vertical-align: top;
  }
  :global(input),
  :global(button) {
    font: inherit;
    color: var(--color-text);
    background: var(--color-surface);
    padding: 0.55rem 0.8rem;
    border: 1px solid var(--color-border-strong);
    border-radius: var(--radius-sm);
    margin: 0.3rem;
  }
  :global(input) {
    min-width: 18rem;
    max-width: 75vw;
  }
  :global(button) {
    cursor: pointer;
  }
  :global(nav) {
    margin: 1rem 0;
  }
</style>
