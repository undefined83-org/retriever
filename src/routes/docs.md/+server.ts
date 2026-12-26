import { docsMarkdown } from '#lib/server/docs';
export const GET = () =>
  new Response(docsMarkdown(), { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } });
