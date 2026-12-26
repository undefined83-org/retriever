<script lang="ts">
  let { data } = $props();
</script>

<svelte:head
  ><title>Retriever — agent docs</title><meta
    name="description"
    content="Connect agents to Retriever MCP. Tool schemas, citations, permissions and lifecycle."
  /></svelte:head
>
<article>
  <picture
    ><source srcset="/brand/rag-retriever-dark.png" media="(prefers-color-scheme: dark)" /><img
      src="/brand/rag-retriever-light.png"
      alt="Retriever"
      width="88"
      height="88"
    /></picture
  >
  <nav>
    <a href="/console">Console</a> · <a href="/docs.md">Markdown</a> · <a href="/llms.txt">llms.txt</a>
  </nav>
  {@html data.html}
</article>
