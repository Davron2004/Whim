/**
 * Node acceptance for the pure-JS core (task 7.1 / Decision #36 D7) — the cheap, fast
 * checkpoint over the in-memory + KV backends. Green here is NOT the pass (the device
 * run is, tasks 7.2–7.3); it is the correctness gate the engine must clear first.
 *
 * Covers every numbered behavior that does not require Hermes: the per-app repo
 * contract (§2), all product verbs (§3), compaction (§4), the KV serialize round-trip
 * (§5 logic, restart simulated in Node), the content-agnostic seams (§6), plus every
 * mini-app-versioning / mini-app-forking spec scenario (§7.4).
 */

import nodeAssert from 'node:assert';
import { inspect } from 'node:util';
import { onlyRanNothing } from '../../../../scripts/lib/only-ran.mjs';
import { suiteFinished } from '../../../../scripts/lib/run-suite.mjs';
import * as git from 'isomorphic-git';
import {
  createMemoryStore,
  createPersistentStore,
  KvBackedFs,
  MapKVBackend,
  MemoryFs,
  VersionStore,
  assertNoGitLeak,
} from '../index';

// --- tiny test harness -----------------------------------------------------

let passed = 0;
const failures: string[] = [];

/** Delegates to node:assert (CLAUDE.md "Test assertions"); a failure is recorded, not thrown, so
 *  one run reports every failure. */
function record(assertion: () => void, msg: string): void {
  try {
    assertion();
    passed++;
  } catch (err) {
    if (!(err instanceof nodeAssert.AssertionError)) throw err;
    failures.push(msg);
    console.error('  ✗ ' + msg);
  }
}
function ok(cond: boolean, msg: string): void {
  record(() => nodeAssert.ok(cond, msg), msg);
}

/** Deep, strict equality: key order doesn't matter, an extra key holding `undefined` does. */
function eq(a: unknown, b: unknown, msg: string): void {
  record(() => nodeAssert.deepStrictEqual(a, b, msg), `${msg} (got ${inspect(a, { depth: 6 })}, want ${inspect(b, { depth: 6 })})`);
}

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    // eslint-disable-next-line no-console
    console.log('• ' + name);
  } catch (err) {
    failures.push(`${name}: threw ${(err as Error).message}`);
    // eslint-disable-next-line no-console
    console.error(`  ✗ ${name} THREW: ${(err as Error).stack}`);
  }
}

// A monotonic clock so snapshot timestamps strictly increase.
function clock(): () => number {
  let t = 1_700_000_000_000;
  return () => (t += 1000);
}

const BUNDLE = (v: number) => `import { defineApp } from 'vc-sdk';\nexport default defineApp({ v: ${v} });\n`;
const MANIFEST = (v: number) => JSON.stringify({ name: 'demo', version: v });

function freshStore(overrides = {}): VersionStore {
  return createMemoryStore({ now: clock(), autoCompact: false, ...overrides });
}

// --- §2 per-app repo + code-artifact contract ------------------------------

await test('§2.1 per-app repos are isolated', async () => {
  const s = freshStore();
  await s.snapshot('app-a', { 'bundle.js': BUNDLE(1) }, 'a gen1');
  await s.snapshot('app-b', { 'bundle.js': BUNDLE(99) }, 'b gen1');
  const a = await s.getSnapshot('app-a', 'g1');
  const b = await s.getSnapshot('app-b', 'g1');
  ok(a.artifacts['bundle.js'] === BUNDLE(1), 'app-a bundle is its own');
  ok(b.artifacts['bundle.js'] === BUNDLE(99), 'app-b bundle is its own');
  eq((await s.history('app-a')).length, 1, 'app-a has one snapshot');
});

await test('§2.2 the code-artifact set is tracked incl. prompt.md', async () => {
  const s = freshStore();
  await s.snapshot(
    'app',
    { 'bundle.js': BUNDLE(1), 'manifest.json': MANIFEST(1), 'LEARNED.md': '# learned' },
    'build it',
  );
  const snap = await s.getSnapshot('app', 'g1');
  const names = Object.keys(snap.artifacts).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  eq(names, ['LEARNED.md', 'bundle.js', 'manifest.json', 'prompt.md'], 'all four artifacts tracked');
  eq(snap.artifacts['prompt.md'], 'build it', 'prompt is tracked as prompt.md');
});

await test('§2.3 code/data boundary — constructor refuses a data handle', async () => {
  let message: string | undefined;
  try {
    // @ts-expect-error deliberately passing a forbidden data handle
    new VersionStore({ backend: new (await import('../fs/memory-fs')).MemoryFs(), dataStore: {} });
  } catch (err) {
    message = (err as Error).message;
  }
  // The specific refusal, not any thrown error — `new (await import(...))...` failing for an
  // unrelated reason (a bad import path, say) would also throw and pass a bare `threw` check.
  eq(message, 'VersionStore holds no handle to user data — refusing "dataStore" option', 'VersionStore rejects a user-data handle with the code/data boundary message');
});

// --- §3 product verbs (mini-app-versioning) --------------------------------

await test('§3.1 snapshot records prompt as message AND prompt.md', async () => {
  const s = freshStore();
  const snap = await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'make a tip splitter');
  eq(snap.id, 'g1', 'first snapshot id is g1');
  eq(snap.prompt, 'make a tip splitter', 'snapshot carries its prompt');
  const content = await s.getSnapshot('app', 'g1');
  eq(content.artifacts['prompt.md'], 'make a tip splitter', 'prompt.md diffs/persists the prompt');
});

await test('§3.2 history lists snapshots with prompts, in order (spec: two traceable snapshots)', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'first prompt');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'second prompt');
  const hist = await s.history('app');
  eq(hist.length, 2, 'two snapshots exist');
  eq(hist[0].prompt, 'second prompt', 'newest first carries its prompt');
  eq(hist[1].prompt, 'first prompt', 'oldest carries its prompt');
  eq([hist[0].id, hist[1].id], ['g2', 'g1'], 'ids are ordered');
  assertNoGitLeak(hist, 'history');
});

await test('§3.3 diff shows the bundle change between two snapshots', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2');
  const changes = await s.diff('app', 'g1', 'g2');
  const bundle = changes.find(c => c.file === 'bundle.js');
  ok(!!bundle && bundle.status === 'modified', 'bundle.js is modified');
  eq(bundle!.after, BUNDLE(2), 'diff carries the new content');
  assertNoGitLeak(changes.map(c => ({ file: c.file, status: c.status })), 'diff');
});

await test('§3.4 rollback is non-destructive (spec: gen1 active, gen2 still returnable)', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2');
  await s.rollback('app', 'g1');
  const active = await s.active('app');
  eq(active!.artifacts['bundle.js'], BUNDLE(1), 'gen1 is the active bundle');
  // gen2 is still present and can be returned to
  const g2 = await s.getSnapshot('app', 'g2');
  eq(g2.artifacts['bundle.js'], BUNDLE(2), 'gen2 still recoverable');
  await s.rollback('app', 'g2');
  eq((await s.active('app'))!.artifacts['bundle.js'], BUNDLE(2), 'can return to gen2');
});

await test('§3.4b/§3.6b a version whose code cannot be read moves nothing: rollback and fork refuse it', async () => {
  const backend = new MemoryFs();
  const s = new VersionStore({ backend, config: { now: clock(), autoCompact: false } });
  const files = (v: number) => ({ 'bundle.js': BUNDLE(v), 'manifest.json': MANIFEST(v) });
  await s.snapshot('app', files(1), 'gen1');
  await s.snapshot('app', files(2), 'gen2');
  const { oid } = await git.hashBlob({ object: BUNDLE(1) });
  await backend.unlink(`/whim/apps/app/.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`);

  for (const verb of ['rollback', 'fork'] as const) {
    let refused = false;
    try {
      await s[verb]('app', 'g1');
    } catch {
      refused = true;
    }
    ok(refused, `${verb} rejects`);
    const active = await s.active('app');
    eq([active?.id, active?.artifacts['bundle.js']], ['g2', BUNDLE(2)], `after the refused ${verb} the app is still on gen2, code and all`);
    eq(await s.lineages('app'), ['main'], `the refused ${verb} left no lineage behind`);
  }
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'gen3');
  eq((await s.active('app'))?.artifacts, { 'bundle.js': BUNDLE(3), 'prompt.md': 'gen3' }, 'and the next version holds exactly its own files');
});

// --- ST-6: rollback is lineage-scoped (storage-semantic-guards §2) --------

await test('§ST-6a a cross-lineage snapshot id is refused; original lineage unchanged', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1'); // main: g1
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // main: g2
  await s.fork('app', 'g1'); // creates fork-1, checked out on the fork now
  const forkSnap = await s.snapshot('app', { 'bundle.js': BUNDLE(42) }, 'fork edit'); // g3, on fork-1 only
  await s.switchLineage('app', 'main'); // back to the original lineage

  const activeBefore = await s.active('app');
  eq(activeBefore!.id, 'g2', 'original lineage active id is g2 before the refused rollback');
  eq(activeBefore!.artifacts['bundle.js'], BUNDLE(2), 'original lineage active bundle before the refused rollback');

  let threw = false;
  let message = '';
  try {
    await s.rollback('app', forkSnap.id);
  } catch (err) {
    threw = true;
    message = (err as Error).message;
  }
  ok(threw, 'rollback() refuses a snapshot id from another lineage');
  ok(/not in the active lineage/.test(message), 'error names the active-lineage refusal');
  ok(/fork/.test(message) && /switchLineage/.test(message), 'error names fork/switchLineage as the sanctioned path');
  ok(!/\b(commit|ref|branch|ancestor)\b/i.test(message), 'error message carries no git vocabulary');

  const activeAfter = await s.active('app');
  eq(activeAfter!.id, 'g2', 'original lineage active id unchanged by the refused rollback');
  eq(activeAfter!.artifacts['bundle.js'], BUNDLE(2), 'original lineage active bundle unchanged by the refused rollback');
});

await test('§ST-6c rollback to the current tip succeeds', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // tip is g2

  const res = await s.rollback('app', 'g2');
  eq(res.activeId, 'g2', 'rollback to the current tip succeeds');
  eq((await s.active('app'))!.artifacts['bundle.js'], BUNDLE(2), 'active bundle unchanged when rolling back to the tip');
});

// --- timeline(appId, {limit?}): same-line enumeration survives rollback -----
//     (ADDED requirement, design D2 — enumerate snap tags, keep isSameLine
//     matches against the active tip, newest-first, capped like history) -----

await test('§timeline: descendants listed after rollback; B and C remain valid roll-forward targets', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1'); // A: g1
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // B: g2
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'p3'); // C: g3
  await s.rollback('app', 'g1');

  const timeline = await s.timeline('app');
  eq(timeline.map(t => t.id), ['g3', 'g2', 'g1'], 'timeline lists A, B, C newest first after rollback to A');

  const toB = await s.rollback('app', 'g2');
  eq(toB.activeId, 'g2', 'B (g2) is a valid roll-forward target');
  const toC = await s.rollback('app', 'g3');
  eq(toC.activeId, 'g3', 'C (g3) is a valid roll-forward target');
});

await test("§timeline: other lineages excluded — only the active lineage's line is enumerated", async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1'); // main: g1
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // main: g2
  await s.fork('app', 'g1'); // fork-1, checked out on the fork now
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'fork edit'); // g3, fork-1 only

  const forkTimeline = await s.timeline('app');
  eq(forkTimeline.map(t => t.id), ['g3', 'g1'], "fork lineage timeline excludes g2 (main-only lineage)");

  await s.switchLineage('app', 'main');
  const mainTimeline = await s.timeline('app');
  eq(mainTimeline.map(t => t.id), ['g2', 'g1'], "main lineage timeline excludes g3 (fork-only lineage)");
});

await test('§timeline: cap respected — newest entries up to historyLimit', async () => {
  const s = freshStore({ historyLimit: 3 });
  for (let v = 1; v <= 5; v++) await s.snapshot('app', { 'bundle.js': BUNDLE(v) }, `p${v}`); // g1..g5
  const timeline = await s.timeline('app');
  eq(timeline.map(t => t.id), ['g5', 'g4', 'g3'], 'timeline caps at historyLimit, newest first');
});

await test('§timeline: shape parity with history() when there is no divergence', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2');
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'p3');
  const hist = await s.history('app');
  const timeline = await s.timeline('app');
  eq(timeline, hist, 'timeline matches history exactly (same Snapshot shape) absent rollback/fork divergence');
  assertNoGitLeak(timeline, 'timeline');
});

await test('§timeline: an app with no repo at all returns []', async () => {
  const s = freshStore();
  eq(await s.timeline('never-created'), [], 'timeline on an unknown app returns []');
});

for (const verb of ['timeline', 'history'] as const) {
  await test(`§${verb}: unborn HEAD (repo exists, no commits) returns []`, async () => {
    const backend = new MemoryFs();
    const s = new VersionStore({ backend, config: { now: clock(), autoCompact: false } });
    const dir = '/whim/apps/app';
    const gitdir = '/whim/apps/app/.git';
    await backend.mkdir('/whim');
    await backend.mkdir('/whim/apps');
    await backend.mkdir(dir);
    await git.init({ fs: { promises: backend }, dir, gitdir, defaultBranch: 'main' });
    eq(await s[verb]('app'), [], `unborn HEAD (repo exists, no commits) still resolves to [] for ${verb}()`);
  });
}

await test('§timeline: round-trip stability — rollback -> timeline -> roll-forward -> timeline', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1'); // g1
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // g2
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'p3'); // g3

  await s.rollback('app', 'g1');
  const first = await s.timeline('app');
  eq(first.map(t => t.id), ['g3', 'g2', 'g1'], 'timeline after rollback lists all three, newest first');

  await s.rollback('app', 'g3'); // roll forward back to the tip
  const second = await s.timeline('app');
  eq(second, first, 'timeline is stable across a rollback -> roll-forward round trip');
});

// --- timeline order follows the version chain, never the clock (#126) -------
//     Commit times are whole seconds and a device clock can step backwards, so
//     each case below gives the store a clock that lies about the order.

/** A clock that hands out `stamps` (ms) in turn, then repeats the last one. */
function scriptedClock(stamps: number[]): () => number {
  let i = 0;
  return () => stamps[Math.min(i++, stamps.length - 1)];
}

const SECOND = 1_700_000_000_000;

await test('§timeline order: versions saved within one second list newest first', async () => {
  const s = freshStore({ now: () => SECOND + 250 });
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2');
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'p3');
  const timeline = await s.timeline('app');
  eq(timeline.map(t => t.prompt), ['p3', 'p2', 'p1'], 'three versions in one second keep the order they were made in');
  eq(new Set(timeline.map(t => t.createdAt)).size, 1, 'and they really do share one timestamp');
});

await test('§timeline order: a clock that steps backwards does not reorder the chain', async () => {
  const s = freshStore({ now: scriptedClock([SECOND + 60_000, SECOND + 30_000, SECOND]) });
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2');
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'p3');
  const timeline = await s.timeline('app');
  eq(timeline.map(t => t.prompt), ['p3', 'p2', 'p1'], 'the newest version leads even though its timestamp is the oldest');
  eq(timeline[timeline.length - 1].prompt, 'p1', 'the first version stays last although it carries the latest time');
});

await test('§timeline order: a version made from an older one sits on top of its own chain, not where its time puts it', async () => {
  const s = freshStore({ now: scriptedClock([SECOND + 60_000, SECOND + 60_000, SECOND + 60_000, SECOND]) });
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1'); // g1
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // g2
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'p3'); // g3
  await s.rollback('app', 'g1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(4) }, 'from p1'); // g4, made from g1, stamped earlier than all
  eq((await s.timeline('app')).map(t => t.prompt), ['from p1', 'p1'], 'the new version is listed above the version it was made from');

  await s.rollback('app', 'g1');
  eq(
    (await s.timeline('app')).map(t => t.prompt),
    ['from p1', 'p3', 'p2', 'p1'],
    'back on the first version, every later version is listed newest-made first, the first version last',
  );
});

await test('§timeline order: a fork keeps its own chain in order within one second', async () => {
  const s = freshStore({ now: () => SECOND });
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1'); // main
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // main
  await s.fork('app', 'g1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'fork a');
  await s.snapshot('app', { 'bundle.js': BUNDLE(4) }, 'fork b');
  eq((await s.timeline('app')).map(t => t.prompt), ['fork b', 'fork a', 'p1'], "the fork lists its own versions newest first, then the version it came from");
  await s.switchLineage('app', 'main');
  await s.snapshot('app', { 'bundle.js': BUNDLE(5) }, 'p3');
  eq((await s.timeline('app')).map(t => t.prompt), ['p3', 'p2', 'p1'], "the original keeps its own chain, with none of the fork's versions");
});

// --- lineage identity (ADDED requirement: "Version enumeration and restore are
//     lineage-correct") — spec.md scenarios, in English:
//       * a non-diverged fork (checked out at the fork point, no snapshot of its own
//         yet) excludes the original's LATER snapshots from its timeline
//       * an original rolled back to (or before) a fork point excludes the fork's
//         snapshots from its timeline
//       * rollback refuses a target that belongs to a different lineage, even when
//         that target is DAG-reachable — same predicate as timeline, no git vocabulary
//         in the refusal
//       * the lineage stamp is a commit-message trailer (design D1/D2); it never
//         leaks into prompt/history/timeline/getSnapshot, and a prompt that itself
//         contains a trailer-shaped line round-trips byte-identically
//       * a pre-existing, un-stamped commit (legacy/seeded repos) is treated as
//         lineage `main` (design D4) — no migration, pure runtime fallback
//       * single-lineage flows (no fork ever) are byte-identical across rollbacks
//         (already covered by the §timeline shape-parity / round-trip-stability tests
//         above, which must stay green unmodified) --------------------------------

await test('§lineage-stamp: the trailer never leaks into prompt, even for a prompt shaped like one', async () => {
  const s = freshStore();
  const trickyPrompt = 'build a thing\n\nWhim-Lineage: fork-99\nmore text after';
  const snap = await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, trickyPrompt);
  eq(snap.prompt, trickyPrompt, 'snapshot() returns the exact prompt, trailer-shaped line included');
  const hist = await s.history('app');
  eq(hist[0].prompt, trickyPrompt, 'history() prompt round-trips byte-identically');
  const timeline = await s.timeline('app');
  eq(timeline[0].prompt, trickyPrompt, 'timeline() prompt round-trips byte-identically');
  const content = await s.getSnapshot('app', snap.id);
  eq(content.prompt, trickyPrompt, 'getSnapshot() prompt round-trips byte-identically');
  assertNoGitLeak(hist, 'history');
  assertNoGitLeak(timeline, 'timeline');
});

await test('§lineage-correctness: non-diverged fork excludes the original later snapshots', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1'); // main: g1
  await s.fork('app', 'g1'); // fork-1, checked out, no snapshot of its own yet
  await s.switchLineage('app', 'main');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // main: g2
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'p3'); // main: g3
  await s.switchLineage('app', 'fork-1');

  const forkTimeline = await s.timeline('app');
  eq(forkTimeline.map(t => t.id), ['g1'], "fork timeline is only its inherited line — g2/g3 (main-only) are excluded");
});

await test('§lineage-correctness: rolled-back original excludes a diverged forks snapshots', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1'); // main: g1
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // main: g2
  await s.fork('app', 'g1'); // fork-1, checked out
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'fork edit'); // fork-1: g3
  await s.switchLineage('app', 'main');
  await s.rollback('app', 'g1'); // main rolled back to at/before the fork point

  const mainTimeline = await s.timeline('app');
  eq(
    mainTimeline.map(t => t.id),
    ['g2', 'g1'],
    "main timeline still lists its own g2 as a roll-forward target, but excludes the fork's g3",
  );
});

await test('§lineage-correctness: rollback refuses a DAG-reachable target from a different lineage', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1'); // main: g1
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // main: g2
  await s.fork('app', 'g1'); // fork-1, checked out
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'fork edit'); // fork-1: g3
  await s.switchLineage('app', 'main');
  await s.rollback('app', 'g1');

  let threw = false;
  let message = '';
  try {
    await s.rollback('app', 'g3'); // g3 is a DAG descendant of g1 but belongs to fork-1
  } catch (err) {
    threw = true;
    message = (err as Error).message;
  }
  ok(threw, 'rollback refuses a DAG-descendant snapshot that belongs to a different lineage');
  ok(/fork/.test(message) && /switchLineage/.test(message), 'error names fork/switchLineage as the sanctioned path');
  ok(!/\b(commit|ref|branch|ancestor)\b/i.test(message), 'error carries no git vocabulary');
  eq((await s.active('app'))!.id, 'g1', 'active snapshot on main is unchanged by the refused rollback');
});

/** The snapshots `s` lists on `lineage`, newest first. */
async function lineOf(s: VersionStore, lineage: string): Promise<string[]> {
  await s.switchLineage('app', lineage);
  return (await s.timeline('app')).map(t => t.id);
}
const refusal = (p: Promise<unknown>): Promise<string> => p.then(() => 'nothing refused', (e: unknown) => (e as Error).message);

await test('§lineage-start: a fork keeps the snapshots up to the one it was made from, whichever it goes back to, and none the original made later', async () => {
  const map = new Map<string, string>();
  const s = createPersistentStore(new MapKVBackend(map), { now: clock(), autoCompact: false });
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2');
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'p3'); // g3: not in the fork
  await s.fork('app', 'g2'); // fork-1
  await s.switchLineage('app', 'main');
  await s.snapshot('app', { 'bundle.js': BUNDLE(4) }, 'p4'); // g4: made after the fork
  eq(await lineOf(s, 'fork-1'), ['g2', 'g1'], 'setup: the fork is on g2');
  await s.rollback('app', 'g1');
  eq(await lineOf(s, 'fork-1'), ['g2', 'g1'], 'back on g1 it still lists g2, and neither g3 nor g4');
  ok((await refusal(s.rollback('app', 'g3'))).includes('not in the active lineage'), 'the original’s own snapshot is still refused');

  // The same after a restart and a compaction, and a fork of the fork starts where it was made.
  const again = createPersistentStore(new MapKVBackend(map), { now: clock(), autoCompact: false });
  await again.compact('app');
  eq(await lineOf(again, 'fork-1'), ['g2', 'g1'], 'still so after a restart and a compaction');
  await again.fork('app', 'g1'); // fork-2, of fork-1's older snapshot
  await again.snapshot('app', { 'bundle.js': BUNDLE(5) }, 'second fork'); // g5, on fork-2
  eq(await lineOf(again, 'fork-2'), ['g5', 'g1'], 'a fork of the older snapshot never lists the newer one of the fork it came from');
  eq(await lineOf(again, 'fork-1'), ['g2', 'g1'], 'nor does that fork list its own fork’s');

  await again.rollback('app', 'g2');
  eq((await again.active('app'))!.artifacts['bundle.js'], BUNDLE(2), 'and g2 can be returned to');
  await again.snapshot('app', { 'bundle.js': BUNDLE(6) }, 'on the fork'); // g6, on fork-1
  await again.rollback('app', 'g1');
  eq(await lineOf(again, 'fork-1'), ['g6', 'g2', 'g1'], 'with a snapshot of its own it lists all three from the oldest');
  eq(await lineOf(again, 'main'), ['g4', 'g3', 'g2', 'g1'], 'the original lists its own four');
});

await test('§lineage-start: a fork made before forks recorded where they start loses nothing it still listed', async () => {
  const START = '/whim/apps/app/.git/refs/whim/start/fork-1';
  const olderFork = async (own: number): Promise<{ s: VersionStore; backend: MemoryFs }> => {
    const backend = new MemoryFs();
    const s = new VersionStore({ backend, config: { now: clock(), autoCompact: false } });
    await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
    await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2');
    await s.fork('app', 'g2');
    await backend.unlink(START); // as the older build left it
    for (let i = 0; i < own; i++) await s.snapshot('app', { 'bundle.js': BUNDLE(10 + i) }, `own ${i}`);
    return { s, backend };
  };
  for (const [own, listed] of [[0, ['g2', 'g1']], [2, ['g4', 'g3', 'g2', 'g1']]] as const) {
    const { s } = await olderFork(own);
    for (const to of ['g1', 'g2', 'g1']) {
      await s.rollback('app', to);
      eq(await lineOf(s, 'fork-1'), listed, `with ${own} of its own, on ${to} it lists them all`);
    }
  }
  // One the older build had already taken back: what it held is not in the store, so it stays as it was.
  const { s, backend } = await olderFork(0);
  await s.rollback('app', 'g1');
  await backend.unlink(START);
  eq(await lineOf(s, 'fork-1'), ['g1'], 'one already taken back lists what it did, and never guesses');
  // …unless it has a snapshot of its own, which says where it was made from.
  const kept = await olderFork(1);
  await kept.s.rollback('app', 'g1');
  await kept.backend.unlink(START);
  eq(await lineOf(kept.s, 'fork-1'), ['g3', 'g2', 'g1'], 'a snapshot of its own brings back everything it was built on');
});

/** A KV store that refuses every write from number `from` on: `full` still deletes, `dead` does nothing. */
class RefusingKv extends MapKVBackend {
  writes = 0;
  constructor(map: Map<string, string>, public from: number, private readonly how: 'full' | 'dead') {
    super(map);
  }
  private get refusing(): boolean {
    this.writes += 1;
    return this.writes >= this.from;
  }
  set(key: string, value: string): void {
    if (this.refusing) throw new Error('no room');
    super.set(key, value);
  }
  delete(key: string): void {
    if (this.refusing && this.how === 'dead') throw new Error('dead');
    super.delete(key);
  }
}

await test('§3.1 a snapshot can follow a later one of the same line than the app is on; one the line does not hold is refused', async () => {
  const s = freshStore();
  for (const v of [1, 2, 3]) await s.snapshot('app', { 'bundle.js': BUNDLE(v) }, `p${v}`);
  await s.fork('app', 'g2');
  await s.rollback('app', 'g1');
  ok((await refusal(s.snapshot('app', { 'bundle.js': BUNDLE(9) }, 'p9', { after: 'g3' }))).includes('not in the active lineage'), 'a snapshot of the original’s own is refused');
  eq([(await s.active('app'))!.id, (await s.timeline('app')).map(t => t.id)], ['g1', ['g2', 'g1']], 'and nothing was made or moved');
  await s.snapshot('app', { 'bundle.js': BUNDLE(4), 'extra.json': '{}' }, 'p4', { after: 'g2' });
  eq((await s.history('app')).map(t => t.id), ['g4', 'g2', 'g1'], 'it follows g2 though the fork was on g1, and the fork is on it');
  eq((await s.active('app'))!.artifacts, { 'bundle.js': BUNDLE(4), 'extra.json': '{}', 'prompt.md': 'p4' }, 'with its own files');
});

await test('§3.1 a snapshot that cannot be saved leaves the app on the one it was on, whichever write fails, in this process and after a restart', async () => {
  const before = new Map<string, string>();
  const setup = createPersistentStore(new MapKVBackend(before), { now: clock(), autoCompact: false });
  for (const v of [1, 2]) await setup.snapshot('app', { 'bundle.js': BUNDLE(v) }, `p${v}`);
  await setup.rollback('app', 'g1');
  const state = async (s: VersionStore): Promise<unknown> => [(await s.active('app'))!.id, (await s.history('app')).map(t => t.id), (await s.timeline('app')).map(t => t.id)];
  const AS_IT_WAS = ['g1', ['g1'], ['g2', 'g1']];
  const SAVED_NOT_REACHED = ['g1', ['g1'], ['g3', 'g2', 'g1']];
  const wrong: string[] = [];
  const save = (s: VersionStore) => s.snapshot('app', { 'bundle.js': BUNDLE(3), 'schema.json': '{}' }, 'p3', { after: 'g2' });
  let failedAt = 0;
  for (let at = 1; ; at++) {
    // The storage has no room from that write on.
    const map = new Map(before);
    const kv = new RefusingKv(map, at, 'full');
    const s = createPersistentStore(kv, { now: clock(), autoCompact: false });
    const failed = (await save(s).catch(() => null)) === null;
    if (!failed && (await state(s) as string[])[0] !== 'g3') wrong.push(`write ${at}: reported saved and is not`);
    const restarted = () => createPersistentStore(new MapKVBackend(map), { now: clock(), autoCompact: false });
    if (failed) {
      failedAt = at;
      for (const [when, store] of [['at once', s], ['after a restart', restarted()]] as const) {
        if (inspect(await state(store), { depth: 6 }) !== inspect(AS_IT_WAS, { depth: 6 })) wrong.push(`write ${at}, ${when}: ${inspect(await state(store), { depth: 6 })}`);
        if ((await store.active('app'))!.artifacts['bundle.js'] !== BUNDLE(1)) wrong.push(`write ${at}, ${when}: other code`);
      }
      kv.from = Number.POSITIVE_INFINITY; // room again
      await save(s);
      if (inspect(await state(s), { depth: 6 }) !== inspect(['g3', ['g3', 'g2', 'g1'], ['g3', 'g2', 'g1']], { depth: 6 })) wrong.push(`write ${at}: not saved the second time`);
    }
    // The process dies there: nothing after it is written.
    const died = new Map(before);
    const dying = new RefusingKv(died, at, 'dead');
    await save(createPersistentStore(dying, { now: clock(), autoCompact: false })).catch(() => null);
    const after = inspect(await state(createPersistentStore(new MapKVBackend(died), { autoCompact: false })), { depth: 6 });
    const reached = dying.writes < at;
    if (!reached && ![AS_IT_WAS, SAVED_NOT_REACHED].some(allowed => inspect(allowed, { depth: 6 }) === after)) wrong.push(`death at write ${at}: ${after}`);
    if (reached) break;
  }
  ok(failedAt > 10, `the save makes many writes, and each was made to fail (${failedAt})`);
  eq(wrong, [], 'the app stays on g1 with its line as it was, and the same save works afterwards');
});

await test('§lineage-correctness: a pre-existing un-stamped commit is treated as lineage main', async () => {
  const backend = new MemoryFs();
  const s = new VersionStore({ backend, config: { now: clock(), autoCompact: false } });
  const dir = '/whim/apps/app';
  const gitdir = '/whim/apps/app/.git';
  await backend.mkdir('/whim');
  await backend.mkdir('/whim/apps');
  await backend.mkdir(dir);
  await git.init({ fs: { promises: backend }, dir, gitdir, defaultBranch: 'main' });

  // A legacy, un-stamped commit written directly — what a pre-fix repo already has on
  // disk, with no lineage trailer at all.
  await backend.writeFile(`${dir}/bundle.js`, BUNDLE(1));
  await git.add({ fs: { promises: backend }, dir, gitdir, filepath: 'bundle.js' });
  const legacyOid = await git.commit({
    fs: { promises: backend },
    dir,
    gitdir,
    message: 'legacy prompt, no trailer',
    author: { name: 'Whim', email: 'whim@local', timestamp: 1_700_000_000, timezoneOffset: 0 },
  });
  await git.tag({ fs: { promises: backend }, gitdir, ref: 'whim/snap/g1', object: legacyOid });

  // A fresh, post-fix snapshot on the same (main) lineage stamps normally.
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // main: g2, stamped

  const timeline = await s.timeline('app');
  eq(timeline.map(t => t.id), ['g2', 'g1'], 'the legacy un-stamped commit is enumerated on main alongside the stamped one');
  const back = await s.rollback('app', 'g1');
  eq(back.activeId, 'g1', 'rollback onto the legacy un-stamped commit succeeds — it is treated as lineage main');
});

await test('§3.5 pin survives later generations (spec)', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  const pin = await s.pin('app', 'g1', 'known-good');
  eq(pin.label, 'known-good', 'pin returns its label');
  for (let v = 2; v <= 5; v++) await s.snapshot('app', { 'bundle.js': BUNDLE(v) }, `p${v}`);
  const pinned = await s.getPinned('app', 'known-good');
  eq(pinned.artifacts['bundle.js'], BUNDLE(1), 'pinned bundle unchanged after later gens');
  assertNoGitLeak(await s.listPins('app'), 'pins');
});

await test('§3.5 pin label rejects spaces (ref name must be portable to real git)', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');

  let threw = false;
  try {
    await s.pin('app', 'g1', 'known good');
  } catch (err) {
    threw = /invalid pin label/.test((err as Error).message);
  }
  ok(threw, 'pin() rejects a label containing a space');

  const dashPin = await s.pin('app', 'g1', 'known-good');
  eq(dashPin.label, 'known-good', 'pin() accepts a label with a dash');

  const underscorePin = await s.pin('app', 'g1', 'known_good');
  eq(underscorePin.label, 'known_good', 'pin() accepts a label with an underscore');
});

await test('§3.6 fork is independent (spec: fork advances, original unchanged)', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2'); // main: g1 -> g2
  const { lineageId } = await s.fork('app', 'g1');
  assertNoGitLeak({ lineageId }, 'fork');
  await s.snapshot('app', { 'bundle.js': BUNDLE(42) }, 'fork edit'); // commits on the fork
  // original lineage (main) is unchanged
  const g2 = await s.getSnapshot('app', 'g2');
  eq(g2.artifacts['bundle.js'], BUNDLE(2), 'original gen2 unchanged by the fork');
  const lineages = await s.lineages('app');
  ok(lineages.includes('main') && lineages.includes(lineageId), 'both lineages exist');
  // both lineages remain usable, and nothing required a merge
  await s.switchLineage('app', 'main');
  eq((await s.active('app'))!.artifacts['bundle.js'], BUNDLE(2), 'main still usable after fork diverges');
});

await test('§3.7 git is never exposed across verb return shapes', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2');
  await s.pin('app', 'g1', 'good');
  const fork = await s.fork('app', 'g1');
  assertNoGitLeak(await s.history('app'), 'history');
  assertNoGitLeak(await s.listPins('app'), 'pins');
  assertNoGitLeak(fork, 'fork');
  assertNoGitLeak(await s.lineages('app'), 'lineages');
});

// --- §4 compaction ---------------------------------------------------------

await test('§4 compaction drops loose objects; history/rollback/pin/fork still resolve', async () => {
  const s = freshStore();
  for (let v = 1; v <= 10; v++) await s.snapshot('app', { 'bundle.js': BUNDLE(v) }, `p${v}`);
  await s.pin('app', 'g3', 'milestone');
  const before = s.looseObjectCount('app');
  ok(before > 0, 'loose objects accumulate before compaction');
  const res = await s.compact('app');
  ok(res.after < res.before, `compaction reduced loose objects (${res.before} -> ${res.after})`);
  eq(s.looseObjectCount('app'), 0, 'all reachable loose objects packed away');
  // §4.3 integrity: every verb still resolves against the packed repo
  eq((await s.history('app')).length, 10, 'history intact post-pack');
  await s.rollback('app', 'g5');
  eq((await s.active('app'))!.artifacts['bundle.js'], BUNDLE(5), 'rollback works post-pack');
  eq((await s.getPinned('app', 'milestone')).artifacts['bundle.js'], BUNDLE(3), 'pin resolves post-pack');
  const { lineageId } = await s.fork('app', 'g2');
  eq((await s.active('app'))!.artifacts['bundle.js'], BUNDLE(2), 'fork checkout works post-pack');
  ok(lineageId === 'fork-1', 'fork created post-pack');
});

await test('§4 compaction removes the PREVIOUS pack instead of accumulating stale pack files', async () => {
  const backend = new MemoryFs();
  const s = new VersionStore({ backend, config: { now: clock(), autoCompact: false } });
  const gitdir = '/whim/apps/app/.git';

  for (let v = 1; v <= 5; v++) await s.snapshot('app', { 'bundle.js': BUNDLE(v) }, `p${v}`);
  await s.compact('app');
  eq(backend.listPackFiles(gitdir).length, 2, 'one .pack + one .idx after first compaction');

  for (let v = 6; v <= 10; v++) await s.snapshot('app', { 'bundle.js': BUNDLE(v) }, `p${v}`);
  await s.compact('app');
  eq(backend.listPackFiles(gitdir).length, 2, 'still one .pack + one .idx after second compaction (no stale pack accumulation)');
});

// --- §5 persistence: KV serialize round-trip + restart (logic, in Node) ----

await test('§5 KV-backed store survives a simulated restart (repo/history/pins/forks)', async () => {
  const map = new Map<string, string>();
  const store1 = createPersistentStore(new MapKVBackend(map), { now: clock(), autoCompact: false });
  await store1.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await store1.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2');
  await store1.pin('app', 'g1', 'good');
  await store1.fork('app', 'g1');
  await store1.snapshot('app', { 'bundle.js': BUNDLE(7) }, 'fork edit');

  // simulate kill + relaunch: a brand-new FS hydrated from the SAME KV blob store
  const store2 = createPersistentStore(new MapKVBackend(map), { autoCompact: false });
  eq((await store2.getSnapshot('app', 'g2')).artifacts['bundle.js'], BUNDLE(2), 'gen2 survived restart');
  eq((await store2.getPinned('app', 'good')).artifacts['bundle.js'], BUNDLE(1), 'pin survived restart');
  const lineages = await store2.lineages('app');
  ok(lineages.includes('main') && lineages.includes('fork-1'), 'both lineages survived restart');
  // and the rehydrated repo is still writable
  const snap = await store2.snapshot('app', { 'bundle.js': BUNDLE(8) }, 'post-restart');
  ok(snap.id.startsWith('g'), 'can keep generating after restart');
});

await test('§5 repeated commit/checkout + restart cycles do not corrupt the repo', async () => {
  const map = new Map<string, string>();
  for (let cycle = 0; cycle < 5; cycle++) {
    const s = createPersistentStore(new MapKVBackend(map), { now: clock(), autoCompact: false });
    const v = cycle + 1;
    await s.snapshot('app', { 'bundle.js': BUNDLE(v) }, `cycle ${v}`);
    await s.rollback('app', 'g1'); // exercise checkout each cycle
    await s.rollback('app', `g${v}`);
  }
  const s = createPersistentStore(new MapKVBackend(map), { autoCompact: false });
  eq((await s.history('app')).length, 5, 'all 5 cross-restart snapshots intact, no corruption');
});

await test('§5 auto-compaction on a KV-backed store reduces real KV key count (not just MemoryFs)', async () => {
  const backend = new KvBackedFs(new MapKVBackend());
  const s = new VersionStore({ backend, config: { now: clock(), autoCompact: true, compactionThreshold: 12 } });

  for (let v = 1; v <= 3; v++) await s.snapshot('app', { 'bundle.js': BUNDLE(v) }, `p${v}`); // loose stays <=12, no compaction
  const before = backend.kvKeyCount();

  await s.snapshot('app', { 'bundle.js': BUNDLE(4) }, 'p4'); // loose crosses >12, auto-compaction fires inside this call
  const after = backend.kvKeyCount();

  ok(after < before, `auto-compaction shrank the real KV key count (${before} -> ${after})`);
  eq(s.looseObjectCount('app'), 0, 'loose objects packed away on the KV-backed store too');
  eq((await s.history('app')).length, 4, 'history intact after KV-backed auto-compaction');
});

// --- §6 forward seams: content-agnostic + multi-file lockstep --------------

await test('§6.2 an extra (schema) artifact is diffed with no special-casing, and rollback restores ALL tracked files in lockstep', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1), 'schema.json': 'S1', 'manifest.json': MANIFEST(1) }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2), 'schema.json': 'S2', 'manifest.json': MANIFEST(2) }, 'p2');
  const changes = await s.diff('app', 'g1', 'g2');
  const schema = changes.find(c => c.file === 'schema.json');
  ok(!!schema && schema.status === 'modified', 'schema.json diffed with no special-casing');
  await s.rollback('app', 'g1');
  const active = await s.active('app');
  eq(active!.artifacts['bundle.js'], BUNDLE(1), 'bundle rolled back');
  eq(active!.artifacts['schema.json'], 'S1', 'schema rolled back together with the bundle');
  eq(active!.artifacts['manifest.json'], MANIFEST(1), 'manifest rolled back together too');
});

// --- declarationOf: a version's manifest and schema without its code (ruling 41) ---

/** Records every path the backend is asked to read from here on. */
function recordReads(backend: MemoryFs): string[] {
  const paths: string[] = [];
  const readFile = backend.readFile.bind(backend);
  backend.readFile = (path, options) => {
    paths.push(path);
    return readFile(path, options);
  };
  return paths;
}

/** Where a file holding `content` is kept in `appId`'s repo while the repo is not compacted. */
async function storedAt(appId: string, content: string): Promise<string> {
  const { oid } = await git.hashBlob({ object: content });
  return `/whim/apps/${appId}/.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
}

await test('§declarationOf returns a version\'s manifest and schema and never reads its code, sources or prompt', async () => {
  const backend = new MemoryFs();
  const s = new VersionStore({ backend, config: { now: clock(), autoCompact: false } });
  const SOURCE = 'export default function App() { return null; }\n';
  const SCHEMA = JSON.stringify({ schemaVersion: 1, collections: {} });
  await s.snapshot('app', { 'bundle.js': BUNDLE(1), 'source.ts': SOURCE, 'manifest.json': MANIFEST(1), 'schema.json': SCHEMA }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2), 'manifest.json': MANIFEST(2) }, 'p2');
  await s.snapshot('app', { 'bundle.js': BUNDLE(3) }, 'p3');

  const reads = recordReads(backend);
  const first = await s.declarationOf('app', 'g1');
  eq(first, { manifest: MANIFEST(1), schema: SCHEMA }, 'a version with both files returns both, as saved');
  assertNoGitLeak(first, 'declarationOf');
  const timesRead = async (content: string) => {
    const at = await storedAt('app', content);
    return reads.filter((p) => p === at).length;
  };
  eq(
    [await timesRead(MANIFEST(1)), await timesRead(SCHEMA)],
    [1, 1],
    'the manifest and the schema are each read once',
  );
  eq(
    [await timesRead(BUNDLE(1)), await timesRead(SOURCE), await timesRead('p1')],
    [0, 0, 0],
    'the code, the source and the prompt are never read',
  );

  eq(await s.declarationOf('app', 'g2'), { manifest: MANIFEST(2), schema: null }, 'a version with no schema reports the schema as missing');
  eq(await s.declarationOf('app', 'g3'), { manifest: null, schema: null }, 'a version saved without a manifest reports it as missing');
  eq(await timesRead(BUNDLE(2)) + (await timesRead(BUNDLE(3))), 0, 'and neither reads its code');
});

await test('§declarationOf rejects an unknown version, and any version of an app with no repo, as getSnapshot does', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1), 'manifest.json': MANIFEST(1) }, 'p1');
  const refusal = async (appId: string, id: string) => {
    try {
      await s.declarationOf(appId, id);
      return 'resolved';
    } catch (err) {
      return (err as Error).message;
    }
  };
  eq(await refusal('app', 'g9'), 'unknown snapshot: g9', 'an unknown version is refused by name');
  eq(await refusal('ghost', 'g1'), 'unknown snapshot: g1', 'an app with no repo has no versions to read');
});

// --- remove(appId): the additive launcher-shell (#5 D2) verb -----------------

await test('§remove drops the app history; history empty + active null afterward', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await s.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2');
  const res = await s.remove('app');
  eq(res, { removed: true }, 'remove reports a product-verb shape');
  assertNoGitLeak(res, 'remove');
  eq((await s.history('app')).length, 0, 'history is empty after remove');
  eq(await s.active('app'), null, 'active is null after remove');
});

await test('§remove on a KV-backed store leaves ZERO keys for the repo', async () => {
  const map = new Map<string, string>();
  const store1 = createPersistentStore(new MapKVBackend(map), { now: clock(), autoCompact: false });
  await store1.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');
  await store1.snapshot('app', { 'bundle.js': BUNDLE(2) }, 'p2');
  const repoKeys = () => [...map.keys()].filter(k => k === 'p:/whim/apps/app' || k.startsWith('p:/whim/apps/app/'));
  ok(repoKeys().length > 0, 'repo wrote some KV keys');
  await store1.remove('app');
  // Every key UNDER the app's repo prefix is gone (one repo == one key prefix). The shared
  // root-dir scaffolding (/whim, /whim/apps) legitimately remains — it is not repo data.
  eq(repoKeys().length, 0, 'every KV key for the repo is gone (one repo == one key prefix)');
  // and a rehydrated store shows no trace
  const store2 = createPersistentStore(new MapKVBackend(map), { autoCompact: false });
  eq((await store2.history('app')).length, 0, 'no history survives the remove across a restart');
});

await test('§remove is scoped to one app — a sibling repo is untouched', async () => {
  const s = freshStore();
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'a');
  await s.snapshot('app-extra', { 'bundle.js': BUNDLE(9) }, 'b'); // shares the "app" prefix
  await s.remove('app');
  eq((await s.history('app')).length, 0, 'target app removed');
  eq((await s.history('app-extra')).length, 1, 'prefix-sharing sibling app-extra is intact');
});

await test('§remove is idempotent — removing an unknown app is a clean no-op', async () => {
  const s = freshStore();
  const res = await s.remove('never-installed');
  eq(res, { removed: false }, 'removing an absent app reports removed:false, does not throw');
});

await test('§remove reports an invalid app id as a rejected promise, never a synchronous throw', async () => {
  const s = freshStore();
  let pending: Promise<unknown> | undefined;
  let threwSync = false;
  try {
    pending = s.remove('../escape');
  } catch {
    threwSync = true;
  }
  ok(!threwSync, 'remove() returns a promise even for an invalid app id');
  let reason: unknown;
  await Promise.resolve(pending).catch((e: unknown) => {
    reason = e;
  });
  ok(
    reason instanceof Error && /invalid app id/i.test(reason.message),
    'the invalid app id surfaces as a promise rejection carrying the original invalid-app-id Error',
  );
});

// --- §4 C1: auto-compaction failure must not reject a durable snapshot -------

await test('§4 C1: snapshot() resolves even when auto-compaction throws', async () => {
  // A BrokenPackFs subclass that throws when git tries to write the packfile,
  // simulating a compactRepo failure AFTER the commit+tag are already durable.
  const { MemoryFs: MFs } = await import('../fs/memory-fs');
  class BrokenPackFs extends MFs {
    override async writeFile(path: string, data: Uint8Array | string, opts?: { mode?: number; encoding?: string } | string): Promise<void> {
      if (path.endsWith('.pack')) throw new Error('simulated pack failure');
      return super.writeFile(path, data, opts);
    }
  }

  const { VersionStore: VS } = await import('../engine');
  const brokenBackend = new BrokenPackFs();
  // threshold:0 ensures the autoCompact branch always fires (loose count > 0 after commit)
  const store = new VS({ backend: brokenBackend, config: { autoCompact: true, compactionThreshold: 0 } });

  let snap: { id: string; prompt: string; createdAt: number } | undefined;
  let threw = false;
  try {
    snap = await store.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'test compact fail');
  } catch {
    threw = true;
  }

  // (1) Promise resolves — not rejects — despite the compaction throw
  ok(!threw, 'snapshot() resolves even when auto-compaction throws');
  // (2) the resolved Snapshot has an id starting with 'g'
  ok(!!snap && snap.id.startsWith('g'), 'resolved Snapshot has a valid id');
  // (3) history() lists the snapshot
  const hist = await store.history('app');
  eq(hist.length, 1, 'history() lists the new snapshot after compaction failure');
  ok(!!snap && hist[0].id === snap.id, 'history entry matches the returned snapshot id');
  // (4) loose objects not zeroed — compaction was swallowed, not completed
  ok(store.looseObjectCount('app') > 0, 'looseObjectCount > 0 (compaction did not complete)');
});

// --- ST-3: history()'s catch around git.log must only swallow the unborn- --
//     HEAD case (repo exists, no commits) — any other git.log failure must --
//     reject, not silently surface as an empty history -----------------------

await test('§ST-3: history() REJECTS on a generic git.log failure instead of returning []', async () => {
  const backend = new MemoryFs();
  const s = new VersionStore({ backend, config: { now: clock(), autoCompact: false } });
  const gitdir = '/whim/apps/app/.git';

  // A real snapshot exists first, so the HEAD-exists precheck passes and
  // git.log() actually reaches a real, tracked commit object.
  await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1');

  // Corrupt the tip commit's loose-object bytes in place. isomorphic-git's own
  // fs.read() wrapper swallows EVERY readFile-level error (ENOENT or otherwise)
  // into a uniform NotFoundError — the only way to produce a git.log failure
  // that is NOT the unborn-HEAD case is to make a read SUCCEED but the object
  // it returns be unparseable (a corrupted/bit-rotted store), which throws a
  // real decompress/parse error straight out of git.log(), never wrapped.
  const oid = await git.resolveRef({ fs: { promises: backend }, gitdir, ref: 'HEAD' });
  const objPath = `${gitdir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
  await backend.writeFile(objPath, new Uint8Array([1, 2, 3, 4, 5]));

  let threw = false;
  let isNotFoundError = false;
  try {
    await s.history('app');
  } catch (err) {
    threw = true;
    isNotFoundError = err instanceof git.Errors.NotFoundError;
  }
  ok(threw, 'history() rejects instead of resolving to [] on a non-unborn-HEAD git.log failure');
  ok(!isNotFoundError, 'the rejection is a genuine failure, not the unborn-HEAD NotFoundError case');
});

// --- C9: assertNoGitLeak's HEX40 value-scan must still throw on a forbidden --
//        key or a top-level HEX40 value — the false-positive-avoidance half
//        (opaque artifact content is never flagged) needs no test of its own:
//        every §3.7/§6.x call above already passes real HEX40-shaped bundle
//        content through assertNoGitLeak, so a regression there fails loudly
//        on its own. assertNoGitLeak is a test oracle — only this suite and
//        device-acceptance call it. -----------------------------------------

await test('§assertNoGitLeak: a forbidden key or a top-level HEX40 value still throws', async () => {
  let threw2 = false;
  try {
    assertNoGitLeak({ oid: 'a'.repeat(40) }, 'snap');
  } catch {
    threw2 = true;
  }
  ok(threw2, 'forbidden key oid still throws');

  let threw3 = false;
  try {
    assertNoGitLeak({ id: 'a'.repeat(40) }, 'snap');
  } catch {
    threw3 = true;
  }
  ok(threw3, 'top-level HEX40 value under non-forbidden key still throws');
});

// --- C8: an untagged commit (no whim/snap/* tag) must throw loudly, never --
//        silently surface as id:'' ----------------------------------------

for (const verb of ['history', 'active'] as const) {
  await test(`§C8: ${verb}() throws an invariant error on an untagged commit`, async () => {
    const backend = new MemoryFs();
    const s = new VersionStore({ backend, config: { now: clock(), autoCompact: false } });
    const dir = '/whim/apps/app';
    const gitdir = '/whim/apps/app/.git';
    await s.snapshot('app', { 'bundle.js': BUNDLE(1) }, 'p1'); // creates repo/branch/HEAD + one tagged commit

    // Advance HEAD with a commit that has NO snap tag — the legitimate way the engine
    // itself would never produce, but a corrupted/partial repo could.
    await git.commit({
      fs: { promises: backend },
      dir,
      gitdir,
      message: 'untagged',
      author: { name: 't', email: 't' },
    });

    let threw = false;
    try {
      await s[verb]('app');
    } catch (err) {
      threw = /invariant: commit .* has no snap tag/.test((err as Error).message);
    }
    ok(threw, `${verb}() throws an invariant error instead of returning id:""`);
  });
}

// --- summary ---------------------------------------------------------------

if (onlyRanNothing(passed + failures.length)) process.exit(1);
// eslint-disable-next-line no-console
console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length) {
  // eslint-disable-next-line no-console
  console.error('\nFAILURES:\n' + failures.map(f => '  - ' + f).join('\n'));
  process.exit(1);
}
// eslint-disable-next-line no-console
console.log('ALL GREEN');
suiteFinished();
