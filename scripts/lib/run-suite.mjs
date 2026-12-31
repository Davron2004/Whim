/**
 * Runs a bundled test suite so that exit 0 means it ran to its end.
 *
 * Node ends a process with status 0 as soon as nothing is left to wait for. A suite started by a
 * `main()` nobody awaits therefore looked green when one of its tests waited for something that never
 * came, and so did any suite whose code called `process.exit(0)` halfway. Every runner imports its bundle through
 * `runSuite`, and every suite calls `suiteFinished()` as the last act of its final report:
 *
 *   - a process that ends with status 0 before that fails instead;
 *   - a suite whose import has settled without it fails too: its entry does not await its tests.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The suite's bundle holds its own copy of this module, so the two meet on a process-wide symbol.
const FINISHED = Symbol.for('whim.suite.finished');

/** The bundle being run, while it is. */
let running = null;

function failIfUnfinished(code) {
  if (running === null || code !== 0 || globalThis[FINISHED] === true) return;
  console.error(`${path.basename(running)}: the process ended before the suite's final report. A test never settled, or something called process.exit(0). This is a failure, not a pass.`);
  process.exitCode = 1;
}

/** Called by a suite when its final report found no failure. */
export function suiteFinished() {
  globalThis[FINISHED] = true;
}

/**
 * Imports the bundle at `outfile`, deletes it, and returns once the suite has finished.
 *
 * @param {string} outfile
 * @param {{ reports?: boolean }} [options]  `reports: false` for a suite with no final report, whose
 *   checks all run at the top level: there a settled import is the end.
 */
export async function runSuite(outfile, { reports = true } = {}) {
  if (process.listenerCount('exit', failIfUnfinished) === 0) process.on('exit', failIfUnfinished);
  globalThis[FINISHED] = false;
  running = outfile;
  try {
    await import(pathToFileURL(outfile));
  } finally {
    fs.rmSync(outfile, { force: true });
  }
  if (reports && globalThis[FINISHED] !== true) {
    throw new Error(`${path.basename(outfile)}: the suite returned before its final report. Its entry must await its tests (\`await main()\`).`);
  }
  running = null;
}
