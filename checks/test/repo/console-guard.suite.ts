/**
 * An unexpected console line fails its test (`scripts/lib/console-guard.mjs`): React reports an update
 * outside `act`, or two children with one key, nowhere else.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, assert } from '../harness';

const HELPER = pathToFileURL(path.join(process.cwd(), 'scripts/lib/console-guard.mjs')).href;

/** Runs `body` under the guard, with React at hand and `App`, whose `bump()` updates its state, and
 *  says which problems it left and what it printed on stderr. */
function guarded(body: string, printed = '[]'): { problems: string[]; stderr: string } {
  const script = `
import { guardConsole, expectConsole, takeConsoleProblems } from ${JSON.stringify(HELPER)};
guardConsole(${printed});
import React from 'react';
import { act, create } from 'react-test-renderer';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let bump;
function App() { const [n, set] = React.useState(0); bump = () => set((was) => was + 1); return n; }
${body}
console.log(JSON.stringify(takeConsoleProblems()));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-'], { encoding: 'utf8', input: script, timeout: 30_000 });
  assert(r.status === 0, `exited ${r.status}: ${r.stderr}`);
  return { problems: JSON.parse(r.stdout.trim().split('\n').at(-1)!) as string[], stderr: r.stderr };
}

const MOUNT = 'await act(async () => { create(React.createElement(App)); });';

export async function run(): Promise<void> {
  await test('console-guard: an update nobody awaited in act is a problem; the same update inside act is not, and the renderer’s deprecation line is neither a problem nor printed', () => {
    const inside = guarded(`${MOUNT} await act(async () => { bump(); });`);
    assert(inside.problems.length === 0 && inside.stderr === '', `inside act: ${inside.problems.join()} ${inside.stderr}`);
    const late = guarded(`${MOUNT} setTimeout(() => bump(), 1); await new Promise((r) => setTimeout(r, 20));`);
    assert(late.problems.length === 1 && late.problems[0].startsWith('console.error: An update to App inside a test was not wrapped in act'), `outside act: ${late.problems.join()}`);
    assert(late.stderr.includes('An update to App'), 'and React’s own words are still printed');
  });

  await test('console-guard: any other console.error or console.warn is a problem too, a longer line about the deprecation included; one the runner lists is only printed', () => {
    const line = 'react-test-renderer is deprecated. See https://react.dev/warnings/react-test-renderer';
    const { problems, stderr } = guarded(`console.warn('odd %s', 1); console.error('${line} now'); console.warn('[whim] mirrored');`, '[/^\\[whim\\] /]');
    assert(problems.join('|') === `console.warn: odd 1|console.error: ${line} now`, problems.join('|'));
    assert(stderr.includes('[whim] mirrored'), 'the listed line is printed');
  });

  await test('console-guard: a line the test expects is no problem, an expected line that never comes is one, and an expectation ends with its test', () => {
    const met = guarded("expectConsole(/^boom/); console.error('boom 1'); console.error('boom 2');");
    assert(met.problems.length === 0, met.problems.join());
    const unmet = guarded('expectConsole(/^boom/);');
    assert(unmet.problems.length === 1 && unmet.problems[0].includes('never printed'), unmet.problems.join());
    const after = guarded("expectConsole(/^boom/); console.error('boom'); takeConsoleProblems(); console.error('boom');");
    assert(after.problems.join() === 'console.error: boom', after.problems.join());
  });
}
