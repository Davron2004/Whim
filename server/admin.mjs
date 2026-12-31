/**
 * Dev runner for the operator command (@whim/server, design D11). Mirrors `server/dev.mjs`:
 * bundles src/admin/main.ts → a temp ESM file, then imports it so the command runs and exits.
 * Node built-ins and the server's declared runtime packages are kept external.
 *
 *   node server/admin.mjs reports list --since 7
 *   node server/admin.mjs usage --days 7 --json
 */

import { build } from 'esbuild';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { serverBundleTarget } from './build.mjs';
import { nodeTarget } from '../scripts/lib/node-major.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, 'src', 'admin', 'main.ts');
const bundle = serverBundleTarget('admin-cli', here);

// The server's declared runtime packages stay external, as in the production bundle
// (`server/build.mjs`): pino and @google-cloud/firestore are CJS that cannot bundle into ESM.
await build({
  entryPoints: [entry],
  ...bundle,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: nodeTarget(),
  logLevel: 'warning',
});

await import(pathToFileURL(bundle.outfile));
