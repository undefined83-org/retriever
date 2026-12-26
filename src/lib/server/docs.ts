import { marked } from 'marked';
import { z } from 'zod';
import template from '../docs/agent-docs.md?raw';
import { definitions, errorSchema } from './tools';
import { LIMITS, config, origin, semanticFloor } from './config';
import { PAGE_FETCH } from './page-fetch';
import pkg from '../../../package.json';
export function docsMarkdown() {
  const tools = Object.entries(definitions)
    .map(
      ([name, d]) =>
        `### ${name}\n\n${d.description}\n\nInput:\n\n\`\`\`json\n${JSON.stringify(z.toJSONSchema(d.input), null, 2)}\n\`\`\`\n\nOutput:\n\n\`\`\`json\n${JSON.stringify(z.toJSONSchema(d.output), null, 2)}\n\`\`\``,
    )
    .join('\n\n');
  const limits = `- Parser: PDF max ${LIMITS.pdfPages} pages; ${LIMITS.parserQueueTimeoutMs / 1000}s queue wait (retryable rate_limited), then ${LIMITS.parserTimeoutMs / 1000}s execution deadline (permanent parse_failed); max ${LIMITS.parserWorkers} active workers and ${LIMITS.parserQueue} queued. PDF/HTML run in isolated worker threads with 256 MiB V8 old-generation limits.\n- Upload: ${LIMITS.upload} bytes (20 MiB); extracted text: ${LIMITS.text} UTF-8 bytes (2 MB); at most ${LIMITS.chunks} chunks per source.\n- Chunk target: ${LIMITS.chunkChars} characters with ${LIMITS.overlap} overlap (~15%); headings and page boundaries take precedence.\n- Search: top_k default ${LIMITS.topK}, max ${LIMITS.maxTopK}; passage max ${LIMITS.passage} characters.\n- Fetch: context_chars default 0, max ${LIMITS.context} total surrounding characters, at most ${LIMITS.passage + LIMITS.context} returned characters.\n- Lists: default 25, max 100; opaque forward cursor.\n- Per principal, shared across server replicas: ${LIMITS.searchPerMinute} read requests/minute and ${LIMITS.mutationPerMinute} mutations/minute, token buckets with burst up to the respective capacity.\n- URL: HTTP(S) only; max five redirects, ten-second total deadline, max 20 MiB. Public globally routed addresses only, checked on every redirect and pinned per request. Accepted types: HTML, text/plain, text/markdown, application/pdf.\n- URL scanning (when on): pieces of at most ${config().LLM_FIREWALL_MAX_CHARS} characters, ${PAGE_FETCH.scanAttemptMs / 1000}s per firewall request and ${PAGE_FETCH.scanDeadlineMs / 1000}s for a whole page, transient failures retried ${PAGE_FETCH.retries} times with jitter; a Firecrawl render gets ${PAGE_FETCH.renderAttemptMs / 1000}s per attempt and ${PAGE_FETCH.renderDeadlineMs / 1000}s in all.`;
  return template
    .replace('{{VERSION}}', `${pkg.version} (${config().BUILD_SHA})`)
    .replaceAll('{{ORIGIN}}', origin())
    .replace('{{FLOOR}}', String(semanticFloor()))
    .replace('{{LIMITS}}', limits)
    .replace(
      '{{TOOLS}}',
      tools +
        `\n\n### Structured tool errors\n\n\`\`\`json\n${JSON.stringify(z.toJSONSchema(errorSchema), null, 2)}\n\`\`\`\n`,
    );
}
export function docsHtml() {
  return marked.parse(docsMarkdown()) as string;
}
