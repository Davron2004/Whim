/**
 * Makes an unexpected `console.error` or `console.warn` a test failure.
 *
 * React says what a test got wrong (a state update outside `act`) and what a component got wrong (two
 * children with one key) on the console only, so a suite whose output nobody reads stays green over
 * them. A runner calls `guardConsole()` before it imports its bundle; `takeConsoleProblems()`, called
 * after each test, then says what that test printed that it should not have.
 */
import { format } from 'node:util';

/** react-test-renderer prints this for every renderer it creates, about 1,600 lines a run, which bury
 *  everything else. The package stays until a React upgrade drops it (#291), so no test can act on it.
 *  This is the only line dropped for every test, and it is matched whole. */
const RENDERER_DEPRECATION = 'react-test-renderer is deprecated. See https://react.dev/warnings/react-test-renderer';

// A suite's bundle holds its own copy of this module, so the two meet on a process-wide symbol.
const GUARD = Symbol.for('whim.console.guard');

/**
 * Replaces `console.error` and `console.warn` for the rest of the process. A line matching none of
 * `printed`, nor what the running test expects, is a problem. Everything but the deprecation above
 * and what a test expects is still printed.
 *
 * @param {readonly RegExp[]} [printed]  Lines the code under test prints as a matter of course.
 */
export function guardConsole(printed = []) {
  const guard = { problems: [], expected: [] };
  globalThis[GUARD] = guard;
  for (const method of ['error', 'warn']) {
    const print = console[method].bind(console);
    console[method] = (...args) => {
      const text = format(...args);
      if (text === RENDERER_DEPRECATION) return;
      const expected = guard.expected.find(({ pattern }) => pattern.test(text));
      if (expected) {
        expected.seen = true;
        return;
      }
      print(...args);
      if (!printed.some((pattern) => pattern.test(text))) guard.problems.push(`console.${method}: ${text.split('\n', 1)[0]}`);
    };
  }
}

function installed() {
  const guard = globalThis[GUARD];
  if (!guard) throw new Error('console-guard: the runner did not call guardConsole() before the suite.');
  return guard;
}

/** The running test makes something print a line matching `pattern`, once or more, on purpose. */
export function expectConsole(pattern) {
  installed().expected.push({ pattern, seen: false });
}

/** What went wrong since the last call: each unexpected line, oldest first, then each expected one that
 *  never came. Expectations end here. */
export function takeConsoleProblems() {
  const guard = installed();
  const missing = guard.expected.splice(0).filter(({ seen }) => !seen);
  return [...guard.problems.splice(0), ...missing.map(({ pattern }) => `expected on the console and never printed: ${pattern}`)];
}
