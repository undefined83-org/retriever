<script lang="ts">
  let { data, form } = $props();
</script>

<svelte:head><title>Retriever — console</title></svelte:head>
<header>
  <picture
    ><source srcset="/brand/rag-retriever-dark.png" media="(prefers-color-scheme: dark)" /><img
      src="/brand/rag-retriever-light.png"
      width="64"
      height="64"
      alt="Retriever"
    /></picture
  >
  <h1>Retriever</h1>
  <p>Evidence for your agents.</p>
  <a href="/docs" data-sveltekit-reload>Agent documentation →</a> · <a href="/" data-sveltekit-reload>Product docs →</a>
</header>
{#if !data.principal}
  <h2>Open your collections</h2>
  <p>
    Request a collection-scoped token through IAM. This console shows the evidence and jobs
    available to your principal.
  </p>
  <form method="POST" action="?/login">
    <label
      >Bearer token <input
        type="password"
        name="token"
        required
        autocomplete="off"
        placeholder="rtv_…"
      /></label
    ><button>Sign in</button>
  </form>
  {#if form?.error}<p role="alert">{form.error}</p>{/if}
{:else}
  <p>Signed in as <strong>{data.principal}</strong></p>
  <form method="POST" action="?/logout"><button>Sign out</button></form>
  <h2>Collections</h2>
  <table>
    <thead><tr><th>Name</th><th>Access</th><th>Sources</th><th>Description</th></tr></thead><tbody
      >{#each data.collections as c}<tr
          ><td>{c.collection}</td><td>{c.role}</td><td>{c.source_count}</td><td>{c.description}</td
          ></tr
        >{/each}</tbody
    >
  </table>
  <h2>Sources</h2>
  <p>First 25 per collection. Use list_sources over MCP to page further.</p>
  <table>
    <thead><tr><th>Title</th><th>Version</th><th>State</th><th>Source</th></tr></thead><tbody
      >{#each data.sources as s}<tr
          ><td>{s.title}</td><td>{s.current_version}</td><td
            >{s.deleted ? 'deleted' : s.current_version ? 'indexed' : 'pending'}</td
          ><td><code>{s.source_id}</code></td></tr
        >{/each}</tbody
    >
  </table>
  <h2>Recent jobs</h2>
  <table>
    <thead><tr><th>Job</th><th>Kind</th><th>Status</th><th>Attempts</th><th>Failure</th></tr></thead
    ><tbody
      >{#each data.jobs as j}<tr
          ><td><code>{j.id}</code></td><td>{j.kind}</td><td>{j.status}</td><td>{j.attempts}</td><td
            >{j.error_code ?? ''} {j.error_message ?? ''}</td
          ></tr
        >{/each}</tbody
    >
  </table>
{/if}
