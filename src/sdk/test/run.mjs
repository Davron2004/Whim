/**
 * Node acceptance runner for vc-sdk. Each `*.acceptance.ts` / `*.acceptance.tsx`
 * file is a standalone suite, bundled independently so feature chains never need
 * to edit a shared acceptance entry point.
 *
 *   npm run sdk:test
 */

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { tmpBundlePath } from '../../../scripts/lib/tmp-bundle.mjs';
import { parseOnly, matchesOnly, requireMatched } from '../../../scripts/lib/only-filter.mjs';
import { runSuite } from '../../../scripts/lib/run-suite.mjs';
import { guardConsole, takeConsoleProblems } from '../../../scripts/lib/console-guard.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const all = fs
  .readdirSync(here)
  .filter((name) => /\.acceptance\.tsx?$/.test(name))
  .sort((a, b) => a.localeCompare(b, 'en'));

if (all.length === 0) {
  throw new Error('SDK acceptance runner found no *.acceptance.ts(x) suites');
}

const only = parseOnly();
const entries = only ? all.filter((name) => matchesOnly(only, name)) : all;
if (only) requireMatched(only, entries, all);

guardConsole();

for (const entryName of entries) {
  const entry = path.join(here, entryName);
  const suiteName = entryName.replace(/\.acceptance\.tsx?$/, '');
  const outfile = tmpBundlePath(`sdk-${suiteName}`);

  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    tsconfigRaw: '{}',
    external: ['react', 'react-test-renderer'],
    logLevel: 'warning',
  });

  await runSuite(outfile, { reports: false });
  const problems = takeConsoleProblems();
  if (problems.length > 0) throw new Error([`${entryName} printed what it should not have:`, ...problems].join('\n  - '));
}
