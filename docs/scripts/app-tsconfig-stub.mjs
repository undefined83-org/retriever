// The app's root tsconfig.json extends $app/tsconfig (node_modules/$app/tsconfig.json), which only
// `svelte-kit sync` creates. Astro loads astro.config.mjs through Vite (a plugin
// ships TypeScript), and Vite reads that root tsconfig, so a clean checkout
// fails with "Tsconfig not found". Write an empty stub only when the file is
// missing; `svelte-kit sync` replaces it.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

const dir = new URL('../../node_modules/$app/', import.meta.url);
const file = new URL('tsconfig.json', dir);
if (!existsSync(file)) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(file, '{}\n', { flag: 'wx' }); // write-once build input
}
