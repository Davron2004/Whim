/**
 * pending-builds Node suite (launcher-ghost-tiles chain-1, tasks 1.1/1.2/1.3/1.4, from
 * `pending-builds/spec.md`). Record lifecycle round-trips, list ordering, launch-time demotion,
 * corrupt-record tolerance, working-title truncation, and ghost hash-colour determinism.
 */

import { Harness } from './harness';
import { MapKVBackend } from '../../version-store';
import { PendingBuildStore } from '../pending-builds';
import { workingTitleFromPrompt } from '../prompt-flow';

export async function runPendingBuildsTests(h: Harness): Promise<void> {
  // ── create / get round-trip ────────────────────────────────────────────────
  await h.test('pending-builds: create writes a fresh building record; get round-trips it', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const rec = store.create({ id: 'app-1', prompt: 'a tip splitter for camping trips', workingTitle: 'a tip splitter for camping' });
    h.eq(rec.state, 'building', 'a fresh record starts building');
    h.eq(rec.id, 'app-1', 'id carried through');
    h.eq(rec.prompt, 'a tip splitter for camping trips', 'prompt carried through');
    h.eq(rec.workingTitle, 'a tip splitter for camping', 'workingTitle carried through');
    h.ok(rec.failure === undefined, 'no failure on a fresh record');
    h.ok(rec.editingAppId === undefined, 'no editingAppId when not supplied');
    h.eq(store.get('app-1'), rec, 'get returns the exact record just created');
    h.eq(store.get('unknown'), null, 'unknown id returns null');
  });

  await h.test('pending-builds: create carries editingAppId when supplied (rebuild/edit attempts)', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const rec = store.create({ id: 'app-2', prompt: 'add a dark mode', workingTitle: 'add a dark mode', editingAppId: 'app-1' });
    h.eq(rec.editingAppId, 'app-1', 'editingAppId is set on the created record');
    h.eq(store.get('app-2')!.editingAppId, 'app-1', 'and persists');
  });

  // ── list ordering ───────────────────────────────────────────────────────────
  await h.test('pending-builds: what a change’s request knew is kept on its record until the next attempt, and an attempt that cannot keep it says so', async () => {
    const kv = new MapKVBackend();
    const store = new PendingBuildStore(kv);
    const known = { collections: [{ id: 'c1', active: [{ id: 'f1', type: 'text' as const }], retired: [] }] };
    store.create({ id: 'a', prompt: 'p', workingTitle: 'p', editingAppId: 'a' });
    store.setKnownSchema('a', known);
    store.setJournalAvailability('a', 'verified');
    h.eq([new PendingBuildStore(kv).get('a')?.knownSchema, store.readCurrent('a')?.record.knownSchema], [known, known], 'it is on the stored record and the current one, through later writes');
    store.create({ id: 'a', prompt: 'p', workingTitle: 'p', editingAppId: 'a' });
    h.eq(store.get('a')?.knownSchema, undefined, 'a new attempt starts without the last one’s');
    let refused = '';
    try {
      store.setKnownSchema('gone', known);
    } catch (e) {
      refused = (e as Error).message;
    }
    h.eq([refused === '', store.get('gone')], [false, null], 'an attempt with no record is refused, and gets none');
  });

  await h.test('pending-builds: list returns records newest first', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    store.create({ id: 'a', prompt: 'first', workingTitle: 'first' });
    store.create({ id: 'b', prompt: 'second', workingTitle: 'second' });
    store.create({ id: 'c', prompt: 'third', workingTitle: 'third' });
    h.eq(store.list().map((r) => r.id), ['c', 'b', 'a'], 'newest-created record leads the list');
  });

  await h.test('pending-builds: re-creating an existing id updates in place without duplicating order', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    store.create({ id: 'a', prompt: 'first', workingTitle: 'first' });
    store.create({ id: 'b', prompt: 'second', workingTitle: 'second' });
    store.create({ id: 'a', prompt: 'first, retried', workingTitle: 'first retried' });
    h.eq(store.list().map((r) => r.id), ['b', 'a'], 're-create does not add a second order entry');
    h.eq(store.get('a')!.prompt, 'first, retried', 're-create overwrites the record');
  });

  await h.test('pending-builds: current views dedupe duplicated order metadata without rewriting it', async () => {
    const map = new Map<string, string>();
    const kv = new MapKVBackend(map);
    const store = new PendingBuildStore(kv);
    store.create({ id: 'a', prompt: 'first', workingTitle: 'first' });
    store.create({ id: 'b', prompt: 'second', workingTitle: 'second' });
    kv.set('pending:order', JSON.stringify(['b', 'a', 'b']));
    const before = [...map.entries()];

    h.eq(store.listCurrent().map((view) => view.record.id), ['b', 'a'], 'duplicate raw order entries yield one stable current view per id');
    h.eq([...map.entries()], before, 'reading the duplicated order does not rewrite its persisted bytes');
  });

  // ── setFailed ────────────────────────────────────────────────────────────────
  await h.test('pending-builds: setFailed transitions to failed and persists the payload, never deletes', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    store.create({ id: 'a', prompt: 'x', workingTitle: 'x' });
    store.setFailed('a', { reason: 'server-unreachable', diagnostics: 'ECONNRESET' });
    const rec = store.get('a')!;
    h.eq(rec.state, 'failed', 'state becomes failed');
    h.eq(rec.failure, { reason: 'server-unreachable', diagnostics: 'ECONNRESET' }, 'failure payload persisted verbatim');
    h.ok(store.list().some((r) => r.id === 'a'), 'the record is not deleted on failure');
  });

  await h.test('pending-builds: setFailed on an unknown id is a tolerated no-op', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    store.setFailed('ghost', { reason: 'never existed' });
    h.eq(store.get('ghost'), null, 'no record is created by setFailed on a missing id');
  });

  // ── delete ───────────────────────────────────────────────────────────────────
  await h.test('pending-builds: delete drops the record and its order entry; a deleted record never reappears', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    store.create({ id: 'a', prompt: 'x', workingTitle: 'x' });
    store.create({ id: 'b', prompt: 'y', workingTitle: 'y' });
    store.delete('a');
    h.eq(store.get('a'), null, 'get returns null after delete');
    h.eq(store.list().map((r) => r.id), ['b'], 'the surviving record remains, delivery order intact');
    store.delete('a'); // deleting again is a no-op, not a throw
    h.eq(store.list().map((r) => r.id), ['b'], 'deleting an already-absent id changes nothing');
  });

  // ── demoteBuildingToInterrupted (launch-time, task 1.3) ───────────────────────
  await h.test('pending-builds: demoteBuildingToInterrupted flips only building records to interrupted', async () => {
    const map = new Map<string, string>();
    const store1 = new PendingBuildStore(new MapKVBackend(map));
    store1.create({ id: 'building-one', prompt: 'x', workingTitle: 'x' });
    store1.create({ id: 'building-two', prompt: 'y', workingTitle: 'y' });
    store1.setFailed('building-two', { reason: 'already failed before the "crash"' });
    // Simulate the host process dying and relaunching: a fresh store over the SAME backend.
    const store2 = new PendingBuildStore(new MapKVBackend(map));
    store2.demoteBuildingToInterrupted();
    h.eq(store2.get('building-one')!.state, 'interrupted', 'a live building record surfaces as interrupted after relaunch');
    h.eq(store2.get('building-two')!.state, 'failed', 'an already-failed record is left untouched');
  });

  await h.test('pending-builds: a clean relaunch with no building records changes nothing', async () => {
    const map = new Map<string, string>();
    const store1 = new PendingBuildStore(new MapKVBackend(map));
    store1.create({ id: 'a', prompt: 'x', workingTitle: 'x' });
    store1.setFailed('a', { reason: 'done failing' });
    const before = store1.get('a');
    const store2 = new PendingBuildStore(new MapKVBackend(map));
    store2.demoteBuildingToInterrupted();
    h.eq(store2.get('a'), before, 'no record is altered by the launch-time demotion step');
  });

  await h.test('pending-builds: demoteBuildingToInterrupted on an empty store is a no-op', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    store.demoteBuildingToInterrupted(); // must not throw
    h.eq(store.list(), [], 'still empty');
  });

  await h.test('pending-builds: current views retain a confirmed failed attempt without rewriting raw building bytes', async () => {
    const kv = new MapKVBackend();
    const store = new PendingBuildStore(kv);
    store.create({ id: 'a', prompt: 'x', workingTitle: 'x' });
    const lease = store.activateAttempt('a');
    h.ok(store.retainFailed(lease, { reason: 'storage outage' }), 'the active completion is retained');
    h.eq(store.get('a')!.state, 'building', 'raw persisted bytes remain the actual building record');
    h.eq(store.readCurrent('a'), {
      durability: 'volatile',
      record: { ...store.get('a')!, state: 'failed', failure: { reason: 'storage outage' }, journalUnavailable: true, updatedAt: store.readCurrent('a')!.record.updatedAt },
    }, 'the current view truthfully carries the known failure and its volatile durability');
    h.eq(store.listCurrent().map((view) => [view.record.id, view.record.state, view.durability]), [['a', 'failed', 'volatile']], 'the current list substitutes one entry by id');
  });

  await h.test('pending-builds: opaque leases fence stale equal-time completions and leave other ids alone', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    store.create({ id: 'a', prompt: 'first', workingTitle: 'first' });
    store.create({ id: 'b', prompt: 'second', workingTitle: 'second' });
    const oldLease = store.activateAttempt('a');
    const newLease = store.activateAttempt('a');
    h.ok(!store.retainFailed(oldLease, { reason: 'old completion' }), 'a superseded lease cannot mutate its reused id');
    h.ok(store.retainFailed(newLease, { reason: 'new completion' }), 'the current lease owns its completion even without a timestamp comparison');
    h.eq(store.readCurrent('a')!.record.failure?.reason, 'new completion', 'the newer completion survives');
    h.eq(store.readCurrent('b')!.record.state, 'building', 'an independent id remains live');
  });

  await h.test('pending-builds: legacy JSON accepts the marker and failure and interruption preserve it', async () => {
    const map = new Map<string, string>();
    map.set('pending:order', JSON.stringify(['a']));
    map.set('pending:a', JSON.stringify({ id: 'a', prompt: 'x', workingTitle: 'x', state: 'building', createdAt: 1, updatedAt: 1, journalUnavailable: true }));
    const store = new PendingBuildStore(new MapKVBackend(map));
    h.eq(store.get('a')!.journalUnavailable, true, 'the actual JSON parser preserves the additive field');
    store.setFailed('a', { reason: 'failed write' });
    h.eq(store.get('a')!.journalUnavailable, true, 'failure keeps the marker when availability is omitted');
    const restarted = new PendingBuildStore(new MapKVBackend(map));
    restarted.demoteBuildingToInterrupted();
    h.eq(restarted.get('a')!.journalUnavailable, true, 'interruption demotion preserves the marker too');
  });

  // ── corrupt-record tolerance (mirrors AppIndex.get) ──────────────────────────
  await h.test('pending-builds: an unreadable record reads as absent, not a throw', async () => {
    const map = new Map<string, string>();
    map.set('pending:order', JSON.stringify(['broken']));
    map.set('pending:broken', '{not json');
    const store = new PendingBuildStore(new MapKVBackend(map));
    h.eq(store.get('broken'), null, 'corrupt JSON reads as no record');
    h.eq(store.list(), [], 'list drops the corrupt entry rather than throwing');
  });

  await h.test('pending-builds: an unreadable order list reads as empty, not a throw', async () => {
    const map = new Map<string, string>();
    map.set('pending:order', 'not-an-array-or-json{{{');
    map.set('pending:a', JSON.stringify({ id: 'a', prompt: 'x', workingTitle: 'x', state: 'building', createdAt: 1, updatedAt: 1 }));
    const store = new PendingBuildStore(new MapKVBackend(map));
    h.eq(store.list(), [], 'an unreadable order list yields an empty list even though a record exists');
  });

  await h.test('pending-builds: a dangling order id with no record is dropped, survivors keep their order', async () => {
    const kv = new MapKVBackend();
    const store = new PendingBuildStore(kv);
    store.create({ id: 'a', prompt: 'x', workingTitle: 'x' });
    store.create({ id: 'b', prompt: 'y', workingTitle: 'y' });
    // Simulate an order entry surviving its record being lost some other way (e.g. a partial
    // write) — inject a dangling id directly at the KV layer, ahead of the survivors.
    const raw = kv.getString('pending:order');
    kv.set('pending:order', JSON.stringify(['dangling', ...JSON.parse(raw ?? '[]')]));
    h.eq(store.list().map((r) => r.id), ['b', 'a'], 'the dangling id is silently dropped, survivors keep their order');
  });

  // ── workingTitleFromPrompt (task 1.2) ─────────────────────────────────────────
  await h.test('workingTitleFromPrompt: a short prompt passes through untouched (trimmed)', async () => {
    h.eq(workingTitleFromPrompt('  a tip splitter  '), 'a tip splitter', 'trims leading/trailing whitespace');
  });

  await h.test('workingTitleFromPrompt: a long prompt truncates at a word boundary, never mid-word', async () => {
    const prompt = 'a tip splitter for camping trips with friends and family';
    const title = workingTitleFromPrompt(prompt);
    h.ok(title.length <= 28, `title "${title}" is at most 28 chars (got ${title.length})`);
    h.ok(prompt.startsWith(title), 'the title is a verbatim prefix of the prompt');
    h.ok(!prompt[title.length] || prompt[title.length] === ' ', 'the cut lands exactly on a word boundary');
  });

  await h.test('workingTitleFromPrompt: internal whitespace runs collapse to a single space', async () => {
    h.eq(workingTitleFromPrompt('a   tip    splitter'), 'a tip splitter', 'runs of whitespace collapse');
  });

  await h.test('workingTitleFromPrompt: a single word longer than the limit hard-truncates (no boundary to use)', async () => {
    const longWord = 'a'.repeat(40);
    const title = workingTitleFromPrompt(longWord);
    h.eq(title.length, 28, 'hard-truncates to exactly the limit when there is no space to break on');
    h.eq(title, 'a'.repeat(28), 'and the content is the verbatim prefix');
  });

  await h.test('workingTitleFromPrompt: empty and whitespace-only prompts produce an empty title', async () => {
    h.eq(workingTitleFromPrompt(''), '', 'empty prompt');
    h.eq(workingTitleFromPrompt('   '), '', 'whitespace-only prompt');
  });

}
