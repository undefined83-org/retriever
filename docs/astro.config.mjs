// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import mermaid from 'astro-mermaid';
import starlightLinksValidator from 'starlight-links-validator';
import starlightLlmsTxt from 'starlight-llms-txt';
import baseLinks from './src/plugins/base-links.mjs';

// ─── Product block ──────────────────────────────────────────────────────────
const product = {
	title: 'Retriever',
	description:
		'Retriever is the scoped RAG and MCP search service at retriever.example: '
			+ 'hybrid pgvector + full-text search, citation locators, records API, URL firewall scanning, and human docs site.',
	logo: {
		light: './src/assets/logo-light.png',
		dark: './src/assets/logo-dark.png',
		replacesTitle: false,
	},
	repository: 'https://github.com/undefined83-org/retriever',
	branch: 'main',
};
// ────────────────────────────────────────────────────────────────────────────

const pagesUrl = process.env.CI_PAGES_URL ? new URL(process.env.CI_PAGES_URL) : undefined;
const base = pagesUrl ? pagesUrl.pathname.replace(/\/$/, '') || '/' : '/';

export default defineConfig({
	site: pagesUrl?.origin ?? 'https://pages.example',
	base,
	trailingSlash: 'always',
	integrations: [
		baseLinks({ base }),
		mermaid({ theme: 'neutral', autoTheme: true, enableLog: false }),
		starlight({
			title: product.title,
			description: product.description,
			logo: product.logo,
			favicon: '/favicon.ico',
			social: [{ icon: 'gitlab', label: 'Repository', href: product.repository }],
			editLink: { baseUrl: `${product.repository}/-/edit/${product.branch}/docs/` },
			lastUpdated: false,
			customCss: ['./src/styles/docs.css'],
			routeMiddleware: './src/route-middleware.ts',
			components: { SiteTitle: './src/components/SiteTitle.astro' },
			plugins: [starlightLinksValidator({ errorOnFallbackPages: false }), starlightLlmsTxt()],
			sidebar: [
				{ label: 'Getting started', items: [{ autogenerate: { directory: 'getting-started' } }] },
				{ label: `Using ${product.title}`, items: [{ autogenerate: { directory: 'using' } }] },
				{ label: 'Features', items: [{ autogenerate: { directory: 'features' } }] },
				{ label: 'Integrations', items: [{ autogenerate: { directory: 'integrations' } }] },
				{ label: 'Operations', items: [{ autogenerate: { directory: 'operations' } }] },
				{ label: 'Developer guide', items: [{ autogenerate: { directory: 'developer' } }] },
				{ label: 'Reference', items: [{ autogenerate: { directory: 'reference' } }] },
			],
		}),
	],
});
