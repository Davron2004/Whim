/**
 * Node test runner for the launcher core (task 5.4). esbuild-bundles the TypeScript acceptance
 * suite (keeping the pure-JS git deps external so they resolve from node_modules) and runs it.
 * Mirrors the version-store runner idiom. Exits non-zero on any failed check.
 *
 *   npm run launcher:test
 */

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpBundlePath } from '../../../../scripts/lib/tmp-bundle.mjs';
import { parseOnly, entryFilter } from '../../../../scripts/lib/only-filter.mjs';
import { runSuite } from '../../../../scripts/lib/run-suite.mjs';
import { guardConsole } from '../../../../scripts/lib/console-guard.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, 'acceptance.ts');
const outfile = tmpBundlePath('launcher-acceptance');
const only = parseOnly();
const filter = only && entryFilter(entry, only);

await build({
  entryPoints: [entry],
  plugins: filter ? [filter.plugin] : [],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  // Keep the runtime deps external — they resolve from node_modules at run time (store-access
  // exercises the real VersionStore over MemoryFs, which pulls isomorphic-git). React's Node
  // build must keep its native require('timers'): async act otherwise falls back to MessageChannel
  // in the ESM bundle and leaves ports open after the suite completes. esbuild itself is called by
  // the data-copy crash suite, to bundle the child process it kills mid-copy. typescript is the
  // server checker's parser (the version-record suite runs a change request through it), and
  // cannot be bundled into ESM (its dynamic require of fs).
  external: ['isomorphic-git', 'pako', 'sha.js', 'crc-32', 'buffer', 'text-encoding-polyfill', 'react', 'react-test-renderer', 'react-error-boundary', 'esbuild', 'typescript'],
  alias: {
    'react-native': path.join(here, 'native-host.tsx'),
    'react-native-safe-area-context': path.join(here, 'native-host.tsx'),
    'react-native-webview': path.join(here, 'native-host.tsx'),
    'react-native-svg': path.join(here, 'native-svg.tsx'),
    'react-native-reanimated': path.join(here, 'native-reanimated.tsx'),
    'react-native-worklets': path.join(here, 'native-reanimated.tsx'),
    'react-native-gesture-handler': path.join(here, 'native-gesture-handler.tsx'),
    'react-native-keyboard-controller': path.join(here, 'native-keyboard-controller.tsx'),
    'react-native-screens': path.join(here, 'native-screens.tsx'),
    'react-native-mmkv': path.join(here, 'native-storage.ts'),
    '@op-engineering/op-sqlite': path.join(here, 'native-storage.ts'),
  },
  define: { __DEV__: 'false' },
  logLevel: 'warning',
});

filter?.assertMatched();

// Printed on purpose: the logging seam's console mirror (`[whim:gen] …`; tests read those records
// from its ring), and the harness's own failure lines.
guardConsole([/^\[whim(:[a-z]+)?\] /, /^ {2}✗ /]);

await runSuite(outfile);
