#!/usr/bin/env node
// The full gate with its checks side by side. Same checks, same verdict as `scripts/gate-full.sh`, in a
// fraction of the time. `fixloop.sh gatefull` runs it; the serial scripts stay the reference.
//
//   node scripts/gate-parallel.mjs [--jobs N] [--mb N] [--secs N]
//     --jobs  checks at once (default 6)
//     --mb    cap on the resident memory of everything it started, together (default 8192)
//     --secs  wall clock per check (default 900)
// Exit 0 = every check passed, 1 = one failed, 2 = the gate refused to run or could not be planned.
//
// WHY A GREEN HERE MEANS WHAT A SERIAL GREEN MEANS. There is no second list of checks. This runs
// gate-full.sh with GATE_PLAN set (scripts/lib/gate-check.sh): the tripwires, the build and the
// scaffolding scan run there as always, and each `check` line writes down its command instead of
// running it. A green needs the plan to have been written to the end (its own exit status) and every
// planned command to exit 0.
//
// The two longest suites are split with their runner's `--shard i/n` (scripts/lib/only-filter.mjs).
// Each shard, once it ran to its end, prints the suite calls it found in the entry and which it kept.
// The split counts only if every shard did that, found the same calls and each call was kept by exactly one of them. So a new suite
// needs no edit here, and a lost one fails. Not proved: that a suite run without its neighbours makes as many
// assertions as it does after them. CI runs the server suite whole; for synthrun, use --serial.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARD_RECORD } from './lib/only-filter.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE_PLANNED = 10; // scripts/lib/gate-check.sh
const TICK_MS = 500;
const TAIL_LINES = 150;

// Commands whose runner takes `--shard`, and into how many. Any other command runs as planned.
const SHARDS = new Map([
  ['npm run -s server:test', 5],
  ['npm run -s synthrun:test', 5],
]);

// Scheduling hints only, measured on a 10-core Mac: peak MB and seconds. They decide what starts when;
// a job that is missing here gets the default and still runs.
const DEFAULT_HINT = { mb: 700, secs: 20 };
const HINTS = new Map(Object.entries({
  'server 2/5': { mb: 700, secs: 350 },
  'synthetic-run 1/5': { mb: 900, secs: 240 },
  launcher: { mb: 1000, secs: 170 },
  'generation-e2e': { mb: 1200, secs: 120 },
  lint: { mb: 1700, secs: 100 },
  'synthetic-run 2/5': { mb: 1100, secs: 90 },
  'synthetic-run 5/5': { mb: 900, secs: 75 },
  'synthetic-run 4/5': { mb: 900, secs: 70 },
  'removal ratchet suite': { mb: 300, secs: 70 },
  'synthetic-run 3/5': { mb: 700, secs: 60 },
  'firestore-stores': { mb: 1200, secs: 50 },
  invariants: { mb: 700, secs: 50 },
  'server 1/5': { mb: 900, secs: 50 },
  typecheck: { mb: 1300, secs: 45 },
  'fixloop preflight': { mb: 200, secs: 40 },
  'metro-guard': { mb: 3000, secs: 30 },
}));

function fail(message) {
  console.error(`gate-parallel: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { jobs: 6, mb: 8192, secs: 900 };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    const value = Number(argv[i + 1]);
    if (!Object.hasOwn(opts, key) || !Number.isInteger(value) || value < 1) fail(`bad argument ${argv[i]} ${argv[i + 1] ?? ''} (see the header)`);
    opts[key] = value;
  }
  return opts;
}

// ---- the plan --------------------------------------------------------------------------------------
/** The gate's checks, `[{ name, command: [...] }]`, from a planning run of gate-full.sh. */
function plan(logs) {
  const file = path.join(logs, 'plan');
  const run = spawnSync('./scripts/gate-full.sh', { cwd: ROOT, env: { ...process.env, GATE_PLAN: file }, stdio: 'inherit' });
  if (run.status !== GATE_PLANNED) {
    // A refusal or an early failure keeps its own status. 0 would mean the scripts ignored GATE_PLAN.
    if (run.status === 0 || run.status === null) fail(`gate-full.sh did not plan (${run.status === null ? run.signal ?? run.error?.message : 'it exited 0'})`);
    process.exit(run.status);
  }
  const words = fs.readFileSync(file, 'utf8').split('\0');
  words.pop();
  const checks = [];
  while (words.length > 0) {
    const [name, count] = words.splice(0, 2);
    const command = words.splice(0, Number(count));
    if (command.length === 0 || command.length !== Number(count)) fail(`the plan is damaged at check "${name}"`);
    if (checks.some((check) => check.name === name)) fail(`two checks are named "${name}"`);
    checks.push({ name, command });
  }
  if (checks.length === 0) fail('the plan is empty');
  return checks;
}

/** The processes to run for `checks`: one each, or one per shard. */
function toJobs(checks) {
  return checks.flatMap(({ name, command }) => {
    const of = SHARDS.get(command.join(' '));
    if (of === undefined) return [{ name, check: name, command }];
    return Array.from({ length: of }, (_, i) => ({ name: `${name} ${i + 1}/${of}`, check: name, shard: i + 1, of, command: [...command, '--', '--shard', `${i + 1}/${of}`] }));
  });
}

/** Why the finished shards of one check do not add up to the whole suite, or null when they do. */
function shardProblem(jobs) {
  const records = [];
  for (const job of jobs) {
    const lines = fs.readFileSync(job.log, 'utf8').split('\n').filter((line) => line.startsWith(SHARD_RECORD));
    if (lines.length !== 1) return `${job.name} printed ${lines.length} shard records, expected 1 (a shard prints it when it has finished)`;
    const record = JSON.parse(lines[0].slice(SHARD_RECORD.length));
    if (record.shard !== job.shard || record.of !== job.of) return `${job.name} ran as shard ${record.shard}/${record.of}`;
    records.push(record);
  }
  const [{ entry, units }] = records;
  if (units.length === 0 || records.some((r) => r.entry !== entry || JSON.stringify(r.units) !== JSON.stringify(units))) return 'the shards did not see the same suite calls';
  const wrong = units.flatMap((unit, index) => {
    const times = records.filter((r) => r.kept.includes(index)).length;
    return times === 1 ? [] : [`${unit} (kept by ${times} shards)`];
  });
  return wrong.length > 0 ? `not every suite call ran exactly once: ${wrong.join(', ')}` : null;
}

// ---- running ---------------------------------------------------------------------------------------
/** Resident MB and pids of each root's process tree, from one `ps`. */
function trees(roots) {
  const children = new Map();
  const rss = new Map();
  for (const line of spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout.split('\n')) {
    const [pid, ppid, kb] = line.trim().split(/\s+/).map(Number);
    if (!pid) continue;
    rss.set(pid, kb);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  return new Map(roots.map((root) => {
    const pids = [root];
    // The iterator reaches what is appended while it runs, so this walks the whole tree.
    for (const pid of pids) pids.push(...(children.get(pid) ?? []));
    return [root, { pids, mb: pids.reduce((sum, pid) => sum + (rss.get(pid) ?? 0), 0) / 1024 }];
  }));
}

/** SIGKILL a running job: its whole tree, and its process group for what left the tree. */
function killJob(job) {
  const { pids } = trees([job.child.pid]).get(job.child.pid);
  for (const pid of [-job.child.pid, ...pids]) {
    try { process.kill(pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH' && err.code !== 'EPERM') throw err; }
  }
}

function start(job, logs) {
  job.log = path.join(logs, `${job.name.replaceAll(/[^\w.-]+/g, '-')}.log`);
  const out = fs.openSync(job.log, 'w');
  const env = { ...process.env };
  delete env.GATE_PLAN;
  job.startedAt = Date.now();
  job.peakMb = 0;
  // Its own process group, so a kill reaches everything it started.
  job.child = spawn(job.command[0], job.command.slice(1), { cwd: ROOT, env, stdio: ['ignore', out, out], detached: true });
  fs.closeSync(out);
  job.child.once('error', (err) => { job.killed ??= `could not start: ${err.message}`; });
  return new Promise((resolve) => {
    job.child.once('close', (code, signal) => {
      job.ok = code === 0 && job.killed === undefined;
      job.how = job.killed ?? (signal ? `killed by ${signal}` : `exit ${code}`);
      resolve();
    });
  });
}

function reportJob(job) {
  const cost = `${Math.round((Date.now() - job.startedAt) / 1000)} s, ${Math.round(job.peakMb)} MB`;
  if (job.ok) {
    console.log(`PASS: ${job.name} (${cost})`);
    return;
  }
  const lines = fs.readFileSync(job.log, 'utf8').trimEnd().split('\n');
  console.log(`FAIL: ${job.name} (${job.how}; ${cost}), the last lines of ${job.log}:`);
  console.log(lines.slice(-TAIL_LINES).map((line) => `    ${line}`).join('\n'));
}

const hint = (job) => HINTS.get(job.name) ?? DEFAULT_HINT;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Samples the running jobs' memory and kills what is over a cap; returns the memory to plan with. */
function enforceCaps(running, { mb, secs }) {
  const live = [...running].filter((job) => job.child.pid !== undefined);
  const sizes = trees(live.map((job) => job.child.pid));
  let total = 0;
  let expected = 0;
  let largest = null;
  for (const job of live) {
    job.mb = sizes.get(job.child.pid).mb;
    job.peakMb = Math.max(job.peakMb, job.mb);
    total += job.mb;
    expected += Math.max(job.mb, hint(job).mb);
    if (largest === null || job.mb > largest.mb) largest = job;
    if (Date.now() - job.startedAt > secs * 1000) {
      job.killed ??= `CAPPED: ran longer than ${secs} s`;
      killJob(job);
    }
  }
  if (total > mb) {
    largest.killed ??= `CAPPED: the gate used ${Math.round(total)} MB, over its ${mb} MB cap, and this check held the most (${Math.round(largest.mb)} MB)`;
    killJob(largest);
  }
  return expected;
}

/** Runs every job, at most `opts.jobs` at once and with room for each one's expected memory under `opts.mb`. */
async function runAll(all, opts, logs) {
  const waiting = all.toSorted((a, b) => hint(b).secs - hint(a).secs);
  const running = new Set();
  const stop = (why, status) => {
    for (const job of running) killJob(job);
    console.error('gate-parallel: stopped:', why);
    process.exit(status);
  };
  process.once('SIGINT', () => stop('SIGINT', 130));
  process.once('SIGTERM', () => stop('SIGTERM', 130));
  process.once('uncaughtException', (err) => stop(err, 2));

  while (waiting.length > 0 || running.size > 0) {
    let expected = enforceCaps(running, opts);
    while (running.size < opts.jobs) {
      const next = waiting.findIndex((job) => running.size === 0 || expected + hint(job).mb <= opts.mb);
      if (next < 0) break;
      const [job] = waiting.splice(next, 1);
      running.add(job);
      expected += hint(job).mb;
      start(job, logs).then(() => { running.delete(job); reportJob(job); }).catch((err) => stop(err, 2));
    }
    await sleep(TICK_MS);
  }
}

const opts = parseArgs(process.argv.slice(2));
const startedAt = Date.now();
const logs = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-gate-'));
const checks = plan(logs);
const jobs = toJobs(checks);
console.log(`\n${checks.length} checks as ${jobs.length} processes, up to ${opts.jobs} at once under ${opts.mb} MB; logs in ${logs}`);
await runAll(jobs, opts, logs);

const failed = [];
for (const { name } of checks) {
  const own = jobs.filter((job) => job.check === name);
  const bad = own.filter((job) => job.ok !== true);
  const problem = own[0].of !== undefined && bad.length === 0 ? shardProblem(own) : null;
  if (problem !== null) console.log(`FAIL: ${name}: ${problem}`);
  if (bad.length > 0 || problem !== null) failed.push(bad.length > 0 ? bad.map((job) => job.name).join(' ') : name);
}
console.log(`\nran ${checks.length} checks in ${Math.round((Date.now() - startedAt) / 1000)} s`);
if (failed.length > 0) console.log(`FULL GATE FAILED: ${failed.join(', ')}`);
else console.log('FULL GATE PASSED');
process.exitCode = failed.length > 0 ? 1 : 0;
