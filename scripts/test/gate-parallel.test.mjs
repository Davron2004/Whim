#!/usr/bin/env node
// Suite for scripts/gate-parallel.mjs: a green from the parallel gate means what a serial green means.
// Framework-free, house idiom: assert + a pass counter, exit non-zero on the first failure.
//
// The tool, scripts/lib/gate-check.sh and scripts/lib/only-filter.mjs run as they are, in a throwaway
// checkout whose gate-full.sh holds a few toy checks. The last case runs the real gate scripts' own
// check lists through both modes, so a check that only one of them would run shows up.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// A gate running this suite exports its own settings; a fixture's gate must not see them.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GATE_')));

let pass = 0;
async function test(name, fn) {
  try { await fn(); pass += 1; console.log('PASS:', name); }
  catch (e) { console.error('FAIL:', name, '\n', (e && e.stack) || e); process.exit(1); }
}

const roots = [];
process.on('exit', () => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

/** A checkout holding the real gate machinery and a gate-full.sh with `body` between header and verdict. */
function fixture(body, files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'whim-gate-parallel-')));
  roots.push(root);
  const write = (file, text, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text, { mode });
  };
  for (const file of ['gate-parallel.mjs', 'lib/gate-check.sh', 'lib/only-filter.mjs', 'lib/only-ran.mjs', 'lib/run-suite.mjs']) {
    write(`scripts/${file}`, fs.readFileSync(path.join(REPO, 'scripts', file), 'utf8'));
  }
  write('scripts/gate-full.sh', `#!/usr/bin/env bash\nset -u\nsource scripts/lib/gate-check.sh || exit 2\n${body}\ngate_verdict "FULL GATE"\n`, 0o755);
  for (const [file, text] of Object.entries(files)) write(file, text);
  return root;
}

function run(root, args = [], env = {}) {
  const r = spawnSync(process.execPath, ['scripts/gate-parallel.mjs', ...args], { cwd: root, encoding: 'utf8', env: { ...ENV, ...env }, timeout: 60_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
function serial(root, env = {}) {
  const r = spawnSync('./scripts/gate-full.sh', { cwd: root, encoding: 'utf8', env: { ...ENV, ...env } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

await test('passing checks pass in both modes, each run once, with their arguments intact', () => {
  const body = `check_now "build" touch built\ncheck "one" node touch.mjs one "two words"\ncheck "two" test -e built`;
  const files = { 'touch.mjs': `import fs from 'node:fs'; fs.appendFileSync('ran', JSON.stringify(process.argv.slice(2)) + '\\n');` };
  for (const mode of [run, serial]) {
    const root = fixture(body, files);
    const r = mode(root);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /FULL GATE PASSED/);
    assert.equal(fs.readFileSync(path.join(root, 'ran'), 'utf8'), '["one","two words"]\n');
  }
});

await test('one failing check fails the gate, is named with its output, and the others still run', () => {
  const root = fixture(`check "good" touch good-ran\ncheck "bad" bash -c 'echo the reason; exit 3'\ncheck "last" touch last-ran`);
  const r = run(root);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /FAIL: bad \(exit 3;/);
  assert.match(r.out, /the reason/);
  assert.match(r.out, /FULL GATE FAILED: bad\n/);
  assert.doesNotMatch(r.out, /FULL GATE PASSED/);
  assert.ok(fs.existsSync(path.join(root, 'good-ran')) && fs.existsSync(path.join(root, 'last-ran')));
});

await test('a check killed by a signal, or whose command does not exist, is a failure', () => {
  const r = run(fixture(`check "shot" bash -c 'kill -9 $$'\ncheck "absent" ./no-such-command`));
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /FAIL: shot \(killed by SIGKILL/);
  assert.match(r.out, /FAIL: absent \(could not start: /);
});

await test('a planning run is never a pass, whoever set GATE_PLAN', () => {
  const root = fixture(`check "bad" false`);
  const r = serial(root, { GATE_PLAN: path.join(root, 'plan') });
  assert.equal(r.status, 10, r.out);
  assert.doesNotMatch(r.out, /PASSED/);
});

await test('a gate that refuses, fails its build or stops halfway runs no check and keeps its status', () => {
  for (const [what, line, status] of [
    ['a tripwire', 'echo REFUSING; exit 2', 2],
    ['the build', 'check_now "build" false', 1],
    ['an unset variable', 'echo "$nope"', 1],
  ]) {
    const root = fixture(`check "first" touch first-ran\n${line}\ncheck "second" touch second-ran`);
    const r = run(root);
    assert.equal(r.status, status, `${what}: ${r.out}`);
    assert.doesNotMatch(r.out, /PASSED/, what);
    assert.ok(!fs.existsSync(path.join(root, 'first-ran')) && !fs.existsSync(path.join(root, 'second-ran')), `${what}: a check ran`);
  }
});

await test('scripts that ignore the plan cannot turn green', () => {
  const root = fixture('');
  fs.writeFileSync(path.join(root, 'scripts/gate-full.sh'), '#!/usr/bin/env bash\nexit 0\n');
  const r = run(root);
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /did not plan/);
});

await test('two checks with one name are refused, so neither can hide the other', () => {
  const r = run(fixture(`check "same" true\ncheck "same" false`));
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /two checks are named "same"/);
});

// A stand-in for the server suite: `npm run -s server:test` is a command the tool shards. FAKE decides
// what each shard reports, starting from an honest split of seven suite calls.
const SHARD_RUNNER = `
import fs from 'node:fs';
import { parseShard, SHARD_RECORD } from './scripts/lib/only-filter.mjs';
import { runSuite } from './scripts/lib/run-suite.mjs';
const { shard, of } = parseShard();
const units = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
let record = { entry: 'x.ts', shard, of, units, kept: units.flatMap((_, i) => (i % of === shard - 1 ? [i] : [])) };
const fake = process.env.FAKE;
if (fake === 'lost' && shard === 3) record.kept = [];
if (fake === 'twice' && shard === 3) record.kept.push(0);
if (fake === 'other' && shard === 3) record.units = units.slice(0, 6);
if (fake === 'wrong-shard' && shard === 3) record.shard = 2;
const suite = (fake === 'hangs' || fake === 'exits') && shard === 3 ? fake : 'done';
fs.copyFileSync(\`suite-\${suite}.mjs\`, \`bundle-\${shard}.mjs\`);
await runSuite(\`\${process.cwd()}/bundle-\${shard}.mjs\`);
if (fake !== 'silent' || shard !== 3) console.log(SHARD_RECORD + JSON.stringify(record));
if (fake === 'red' && shard === 3) { console.log('XX broken'); process.exit(1); }
`;
const sharded = () => fixture('check "server" npm run -s server:test', {
  'package.json': '{ "private": true, "scripts": { "server:test": "node shard.mjs" } }',
  'shard.mjs': SHARD_RUNNER,
  // A suite as the runners bundle it: finished, waiting for something that never comes, and stopped halfway.
  'suite-done.mjs': `import { suiteFinished } from './scripts/lib/run-suite.mjs'; suiteFinished();`,
  'suite-hangs.mjs': 'async function main() { await new Promise(() => {}); } main();',
  'suite-exits.mjs': 'await null; process.exit(0);',
});

await test('a split suite passes when its shards kept every suite call exactly once', () => {
  const r = run(sharded());
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /1 checks as 5 processes/);
});

await test('a split suite fails when a suite call was lost, doubled, unseen or unreported, though every shard exited 0', () => {
  for (const [fake, why] of [
    ['lost', /not every suite call ran exactly once: c \(kept by 0 shards\)/],
    ['twice', /not every suite call ran exactly once: a \(kept by 2 shards\)/],
    ['other', /did not see the same suite calls/],
    ['wrong-shard', /ran as shard 2\/5/],
    ['silent', /printed 0 shard records/],
  ]) {
    const r = run(sharded(), [], { FAKE: fake });
    assert.equal(r.status, 1, `${fake}: ${r.out}`);
    assert.match(r.out, why, fake);
    assert.match(r.out, /FULL GATE FAILED: server/, fake);
  }
});

await test('a shard that stops before its suite finished fails, on its own and in the gate', () => {
  for (const fake of ['hangs', 'exits']) {
    const r = run(sharded(), [], { FAKE: fake });
    assert.equal(r.status, 1, `${fake}: ${r.out}`);
    assert.match(r.out, /FULL GATE FAILED: server 3\/5/, fake);
    const root = sharded();
    const whole = spawnSync(process.execPath, ['shard.mjs', '--shard', '3/3'], { cwd: root, encoding: 'utf8', env: { ...ENV, FAKE: fake } });
    assert.equal(whole.status, 1, `${fake}: ${whole.stdout}${whole.stderr}`);
    assert.doesNotMatch(whole.stdout, /whim-shard/, `${fake}: an unfinished shard printed a record`);
  }
});

await test('a failing shard fails its check and is named', () => {
  const r = run(sharded(), [], { FAKE: 'red' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /XX broken/);
  assert.match(r.out, /FULL GATE FAILED: server 3\/5/);
});

await test('over the memory cap the biggest check is killed with its children, and says so', () => {
  const hog = `const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'globalThis.b = Buffer.alloc(300e6, 1); setInterval(() => {}, 1000)']); require('node:fs').writeFileSync('hog-child', String(c.pid)); setInterval(() => {}, 1000);`;
  const root = fixture(`check "hog" node hog.cjs\ncheck "small" sleep 1`, { 'hog.cjs': hog });
  const r = run(root, ['--mb', '250']);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /FAIL: hog \(CAPPED: the gate used \d+ MB, over its 250 MB cap/);
  assert.match(r.out, /PASS: small/);
  assert.throws(() => process.kill(Number(fs.readFileSync(path.join(root, 'hog-child'), 'utf8')), 0), /ESRCH/, 'the child outlived the kill');
});

await test('a check over the time cap is killed and fails', () => {
  const r = run(fixture('check "stuck" sleep 30'), ['--secs', '1']);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /FAIL: stuck \(CAPPED: ran longer than 1 s/);
});

await test('stopping the tool stops the checks it started and exits non-zero', async () => {
  const root = fixture(`check "slow" bash -c 'echo $$ > slow-pid; sleep 30'`);
  const child = spawn(process.execPath, ['scripts/gate-parallel.mjs'], { cwd: root, env: ENV, stdio: 'ignore' });
  const closed = new Promise((resolve) => { child.once('close', resolve); });
  const pidFile = path.join(root, 'slow-pid');
  const deadline = Date.now() + 30_000;
  while (!(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()) && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 50); });
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  child.kill('SIGTERM');
  assert.equal(await closed, 130);
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the check outlived the tool');
});

await test('the real gate scripts plan every check line they hold, the build aside', () => {
  // Real scripts, with what they call before the checks stubbed: this is about the list, not the tripwires.
  const root = fixture('');
  for (const file of ['gate.sh', 'gate-full.sh']) fs.copyFileSync(path.join(REPO, 'scripts', file), path.join(root, 'scripts', file)); // keeps the mode
  fs.writeFileSync(path.join(root, 'scripts/worktree.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'package.json'), '{ "private": true, "scripts": { "build": "true" } }');
  const git = (...args) => assert.equal(spawnSync('/usr/bin/git', ['-c', 'user.email=whim@example.invalid', '-c', 'user.name=whim', '-c', 'commit.gpgsign=false', ...args], { cwd: root, env: ENV }).status, 0, `git ${args[0]}`);
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const planFile = path.join(root, 'the-plan');
  const r = serial(root, { GATE_PLAN: planFile });
  assert.equal(r.status, 10, r.out);
  const words = fs.readFileSync(planFile, 'utf8').split('\0');
  const planned = [];
  for (let i = 0; i + 1 < words.length; i += 2 + Number(words[i + 1])) planned.push(words[i]);
  const lines = ['gate.sh', 'gate-full.sh'].flatMap((file) => [...fs.readFileSync(path.join(REPO, 'scripts', file), 'utf8').matchAll(/^check "([^"]+)"/gm)].map((m) => m[1]));
  assert.ok(lines.length > 25, `only ${lines.length} check lines found: the scan reads the wrong thing`);
  assert.deepEqual(planned, lines);
});

console.log(`\ngate parallel: ${pass} passed`);
