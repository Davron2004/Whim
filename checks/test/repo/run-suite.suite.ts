/**
 * A green suite ran to its end (`scripts/lib/run-suite.mjs`). Node exits 0 once nothing is left to
 * wait for, so a test that never settles under an unawaited `main()` used to look like a pass.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, assert } from '../harness';

const ROOT = process.cwd();
const HELPER = pathToFileURL(path.join(ROOT, 'scripts/lib/run-suite.mjs')).href;

/** Runs `suites` one after the other in one process through `runSuite`, then `after`. */
function runSuites(suites: string[], options = '', after = ''): { status: number | null; out: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-run-suite-'));
  try {
    const files = suites.map((body, i) => {
      const file = path.join(dir, `suite-${i}.mjs`);
      fs.writeFileSync(file, `import { suiteFinished } from ${JSON.stringify(HELPER)};\n${body}\n`);
      return file;
    });
    const runner = `import { runSuite } from ${JSON.stringify(HELPER)};\nfor (const file of ${JSON.stringify(files)}) await runSuite(file${options});\nconsole.log('runner done');\n${after}`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-'], { encoding: 'utf8', input: runner, timeout: 30_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The runner files behind the npm scripts that run a bundled suite. */
function suiteRunners(): string[] {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  const named = Object.values(scripts).flatMap((command) => /^node (\S+\/test\/\S*run\.mjs)$/.exec(command)?.[1] ?? []);
  return [...named, 'server/test/firestore.run.mjs']; // started by scripts/firestore-emulator-test.mjs
}

export async function run(): Promise<void> {
  await test('run-suite: a suite that reached its final report passes, whether it returns or exits 0 there', () => {
    for (const body of ['await null; suiteFinished();', 'await null; suiteFinished(); process.exit(0);']) {
      const r = runSuites([body]);
      assert(r.status === 0, `${body} exited ${r.status}: ${r.out}`);
    }
  });

  await test('run-suite: a suite that stops before its final report fails, however it stops', () => {
    const NEVER = 'await new Promise(() => {});';
    for (const [what, body] of [
      ['a test that never settles, main() not awaited', `async function main() { ${NEVER} suiteFinished(); } main();`],
      ['a test that never settles, main().then()', `async function main() { ${NEVER} } main().then(() => { suiteFinished(); process.exit(0); });`],
      ['a test that never settles, awaited', `${NEVER} suiteFinished();`],
      ['process.exit(0) halfway', 'await null; process.exit(0);'],
      ['no final report', 'await null;'],
      ['a main() that finishes later', 'async function main() { await new Promise((r) => setTimeout(r, 50)); suiteFinished(); } main();'],
    ]) {
      const r = runSuites([body]);
      assert(r.status !== 0 && r.status !== null, `${what}: exited ${r.status}: ${r.out}`);
      assert(!r.out.includes('runner done'), `${what}: the runner went on`);
    }
  });

  await test('run-suite: a failing exit keeps its status', () => {
    const r = runSuites(['process.exit(7);']);
    assert(r.status === 7, `exited ${r.status}: ${r.out}`);
  });

  await test('run-suite: several suites in one process are each held to it, and the runner may exit 0 afterwards', () => {
    const done = 'suiteFinished();';
    assert(runSuites([done, done], '', 'process.exit(0);').status === 0, 'two finished suites pass');
    assert(runSuites([done, 'process.exit(0);']).status === 1, "the first suite's report does not stand in for the second's");
    const plain = ', { reports: false }';
    assert(runSuites(['await null;', 'await null;'], plain).status === 0, 'suites without a report pass once they settled');
    assert(runSuites(['await null;', 'process.exit(0);'], plain).status === 1, 'and one of them stopped halfway fails');
  });

  await test('run-suite: every runner of a bundled suite goes through it, and imports no bundle on its own', () => {
    const runners = suiteRunners();
    assert(runners.length >= 11, `found only ${runners.join(', ')}: the scan reads the wrong thing`);
    for (const file of runners) {
      const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
      assert(/^ *await runSuite\(/m.test(source), `${file} does not await runSuite`);
      assert(!/\bimport\(/.test(source), `${file} imports a bundle past runSuite`);
      // Only the SDK's suites have no final report: all their checks run at the top level.
      assert(!source.includes('reports: false') || file === 'src/sdk/test/run.mjs', `${file} runs its suite without asking for its final report`);
    }
  });
}
