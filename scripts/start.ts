import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/lib/server/config';

// Migrations run once per rollout in the `migrate` init container (`build/scripts/migrate.js up`),
// never at app start (example/status-page#47). `/readyz` stays 503 until the schema is current.
// A bad or missing setting stops the process here with an error that names it (retriever#19).
loadConfig('web');
await import(pathToFileURL(path.resolve('build/index.js')).href);
