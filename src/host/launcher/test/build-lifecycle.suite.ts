/**
 * build-lifecycle Node suite (launcher-ghost-tiles chain-2, task 2.5, from `prompt-flow/spec.md`
 * and `pending-builds/spec.md`).
 *
 * The generation flow's identity and its persisted transitions, exercised for real rather than
 * grepped: the launcher id decided before the request goes out and reused by delivery, the
 * failure payload that survives the screen, the deletions that cancel and dismiss perform, the
 * retry that reuses its record's id — and, the load-bearing one, the ORDER delivery settles in
 * (install/update first, pending-record delete second) and what a death mid-delivery leaves
 * behind. `LauncherRoot.tsx` imports `react-native` and cannot be imported here, which is exactly
 * why this logic lives in `build-lifecycle.ts`.
 */

import { Harness } from './harness';
import { changeFrom, forgetWhereItWasCopied, rebuild } from './change-rig';
import { MapKVBackend } from '../../version-store';
import { AttemptInFlight, PendingBuildStore } from '../pending-builds';
import type { InstalledApp } from '../app-index';
import { StoreAccess, type Change, type InstallSpec, type UpdateSpec } from '../store-access';
import {
  deliverAndSettle,
  deliverResult,
  EmptyBundleError,
  failPendingBuild,
  hydratedDiagnostics,
  journalStreamEvent,
  mapWireRecord,
  pendingFailure,
  refusedGenerateOutcome,
  retryBuildScreen,
  settleDeliveredAttempts,
  settleRefusedGenerate,
  startPendingBuild,
} from '../build-lifecycle';
import { RunJournalStore } from '../run-journal';
import { EMPTY_RUN_AGGREGATES, STALL_MS, changeOf, livenessOf, withStreamEvent } from '../prompt-flow';
import { attemptName } from '../grid-composition';
import { onOlderVersion, versionStanding } from '../history-logic';
import { sampleLive } from '../home-live';
import type { MakingScreen, RunSignals } from '../prompt-flow';
import { makingProgress } from '../making-progress';
import { COPY, makingStallLine } from '../copy';
import type { GenerationEvent } from '@whim/contract';
import { tileOf } from '../tile-identity';
import { fallbackTint } from '../../../design/tints';
import { TINT_NAMES, TINTS } from '../../../design/tokens';
import { AppIndex } from '../app-index';
import { createMemoryStore, MemoryFs, VersionStore } from '../../version-store';
import type { WireAppRecord } from '@whim/contract';

const WIRE: WireAppRecord = {
  name: 'Tip Splitter',
  source: 'export default () => null;',
  // Must satisfy `bundleDefinesApp` (the install-time guard `deliverResult` now runs) — a bundle
  // that never assigns `__WHIM_APP_MODULE__` is exactly the stub-bundle shape it exists to refuse.
  bundle: 'var __WHIM_APP_MODULE__ = (() => ({}))();',
  manifest: {},
  schema: {},
};

function installedFrom(spec: InstallSpec): InstalledApp {
  return { id: spec.id, name: spec.name, createdAt: 0, record: spec.record, lineageId: 'main' };
}

/** A `StoreAccess` stand-in that only answers the calls a NEW-INSTALL delivery makes, and lets a
 *  test watch the moment `install` runs. Everything else on the class is deliberately absent: a
 *  delivery that reached for it would fail loudly rather than pass on a silent stub. */
function fakeAccess(opts: {
  onInstall?: (spec: InstallSpec) => void;
  installThrows?: boolean;
  installs?: InstallSpec[];
  landings?: { change: Change; spec: UpdateSpec }[];
}): StoreAccess {
  return {
    install: async (spec: InstallSpec) => {
      opts.installs?.push(spec);
      opts.onInstall?.(spec);
      if (opts.installThrows) throw new Error('device storage went away mid-install');
      return installedFrom(spec);
    },
    landChange: async (change: Change, spec: UpdateSpec) => {
      opts.landings?.push({ change, spec });
      return { ...change.app, record: spec.record };
    },
  } as unknown as StoreAccess;
}

/** A real `StoreAccess` over a memory version store and a fresh index: install, then rebuild THAT
 *  app, the way the device does. */
function realAccess(): { index: AppIndex; access: StoreAccess; files: MemoryFs } {
  let t = 1_700_000_000_000;
  const index = new AppIndex(new MapKVBackend());
  const files = new MemoryFs();
  const store = new VersionStore({ backend: files, config: { autoCompact: false, now: () => (t += 1000) } });
  return { index, access: new StoreAccess({ store, index }), files };
}

/** A wire record whose manifest declares a tile (`defineApp({ tint, icon })`). */
function wireDeclaring(tile: { tint: string | string[]; icon: string }): WireAppRecord {
  return { ...WIRE, manifest: { ...tile } };
}

async function deliverNew(store: PendingBuildStore, access: StoreAccess, tile: { tint: string | string[]; icon: string }): Promise<InstalledApp> {
  const id = startPendingBuild(store, { text: 'a new app' });
  return deliverAndSettle(store, { access, appId: id, text: 'a new app', wire: wireDeclaring(tile) });
}

const APP: InstalledApp = {
  id: 'app-installed',
  name: 'Brew Timer',
  createdAt: 1,
  // A Tier-0 installed app: it declares no capabilities and no storage, which `AppManifest`
  // spells `capabilities: []` (the field is required) and `AppRecord` spells as an absent
  // `schemaArtifact`. Only ever an edit/rebuild TARGET here — nothing reads its manifest.
  record: { appId: 'app-installed', name: 'Brew Timer', manifest: { capabilities: [] } },
  lineageId: 'main',
};

const CHANGE: Change = { app: APP, base: { versionId: 'snap-1' } };

export async function runBuildLifecycleTests(h: Harness): Promise<void> {
  // ── the id is decided before the request goes out, and delivery reuses it ────────────────────

  await h.test('start: a new install gets a fresh id and a building record before any request', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const id = startPendingBuild(store, { text: '  a tip splitter for camping trips with friends  ' });
    const rec = store.get(id);
    h.ok(rec != null, 'the record exists the moment the attempt starts');
    h.eq(rec!.id, id, 'the record carries the allocated id');
    h.eq(rec!.state, 'building', 'and starts building');
    h.eq(rec!.prompt, '  a tip splitter for camping trips with friends  ', 'the prompt is stored verbatim');
    h.eq(rec!.workingTitle, 'a tip splitter for camping', 'with a prompt-derived working title');
    h.ok(rec!.editingAppId === undefined, 'a new install marks no app as being edited');
  });

  await h.test('start: a rebuild reuses the app’s OWN id — minting a fresh one would fork it', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const id = startPendingBuild(store, { change: CHANGE, text: 'add a dark mode' });
    h.eq(id, APP.id, 'the attempt writes to the app it rebuilds, not to a new app');
    h.eq([store.get(id)!.editingAppId, store.get(id)!.baseVersionId, store.get(id)!.copyOf], [APP.id, 'snap-1', undefined], 'and the record is marked as a rebuild, naming the version it is made from');
  });

  await h.test('start: a change asked for on a copy is a tile of its own, under a new id and the app’s name, its record saying what it copies', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const id = startPendingBuild(store, { change: { app: APP, base: { versionId: 'snap-1', copy: 'copy' } }, text: 'add a dark mode' });
    h.ok(id !== APP.id, 'the attempt writes to an app that is not there yet');
    const rec = store.get(id)!;
    h.eq([rec.editingAppId, rec.baseVersionId, rec.copyOf, rec.workingTitle], [undefined, 'snap-1', { id: APP.id, data: 'copy' }, APP.name], 'and its record says which app, version and data the copy begins as');
    h.eq(attemptName(rec), APP.name, 'the tile is named as the copy will be, not from the words of the change');
  });

  await h.test('start: two new-install attempts never share an id', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const first = startPendingBuild(store, { text: 'a dice roller' });
    const second = startPendingBuild(store, { text: 'a water counter' });
    h.ok(first !== second, 'each brand-new attempt gets its own launcher id');
    h.eq(store.list().length, 2, 'and both records stand on the grid');
  });

  await h.test('start: a second change of an app whose change is still running is refused and writes nothing; once that run settles, the app takes the next one', async () => {
    const kv = new MapKVBackend();
    const store = new PendingBuildStore(kv);
    const id = startPendingBuild(store, { change: CHANGE, text: 'add a dark mode' });
    const lease = store.activateAttempt(id);
    const before = [kv.getString(`pending:${id}`), kv.getString('pending:order')];
    let refused: unknown;
    try {
      startPendingBuild(store, { change: CHANGE, text: 'make it purple' });
    } catch (error) {
      refused = error;
    }
    h.ok(refused instanceof AttemptInFlight && refused.id === APP.id, 'the second change is refused, naming the app’s id');
    h.eq([kv.getString(`pending:${id}`), kv.getString('pending:order')], before, 'the running change’s record and the order are as they were');
    h.ok(store.isCurrentAttempt(lease), 'the first change still owns the id');
    let retry: unknown;
    try {
      startPendingBuild(store, { change: CHANGE, text: 'add a dark mode', reuseId: id });
    } catch (error) {
      retry = error;
    }
    h.ok(retry instanceof AttemptInFlight, 'a Try again under the same id is refused while it runs too');
    h.ok(startPendingBuild(store, { text: 'a dice roller' }) !== id, 'a new app is not held up');

    store.setFailed(id, { reason: 'The change did not build.' });
    store.releaseAttempt(lease);
    h.eq(store.get(startPendingBuild(store, { change: CHANGE, text: 'make it purple' }))?.prompt, 'make it purple', 'a settled change leaves the app free for the next one');
  });

  await h.test('delivery: the installed app keeps the id allocated at generation start', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const installs: InstallSpec[] = [];
    const id = startPendingBuild(store, { text: 'a tip splitter' });
    const delivered = await deliverAndSettle(store, {
      access: fakeAccess({ installs }),
      appId: id,
      text: 'a tip splitter',
      wire: WIRE,
    });
    h.eq(delivered.id, id, 'the delivered app IS the ghost the user watched — not a newly minted id');
    h.eq(installs[0].id, id, 'and the version store was written under that same id');
    h.eq(installs[0].record.appId, id, 'the host record’s appId agrees with it');
  });

  await h.test('delivery: an edit is an in-place update, not an install under the attempt id', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const landings: { change: Change; spec: UpdateSpec }[] = [];
    const id = startPendingBuild(store, { change: CHANGE, text: 'add a dark mode' });
    const delivered = await deliverResult({ access: fakeAccess({ landings }), appId: id, change: CHANGE, text: 'add a dark mode', wire: WIRE });
    h.eq(delivered.id, APP.id, 'the rebuilt app keeps its own identity');
    h.eq(landings.map(({ change }) => change), [CHANGE], 'and the delivery landed the change the attempt carried, from the version it was made from');
  });

  // ── the tile: assigned at delivery from the wire's declaration, kept by every rebuild ─────────

  await h.test('tile: a delivered install takes its declared tile, avoiding tints installed apps use', async () => {
    const { index, access } = realAccess();
    const store = new PendingBuildStore(new MapKVBackend());
    const first = await deliverNew(store, access, { tint: ['stone', 'rose'], icon: 'coffee' });
    const second = await deliverNew(store, access, { tint: ['stone', 'rose'], icon: 'timer' });
    h.eq(tileOf(first), { tint: 'stone', icon: 'coffee' }, 'the first app takes its first choice');
    h.eq(tileOf(second), { tint: 'rose', icon: 'timer' }, 'the second, ranking the same, takes its next unused one');
    h.eq(index.get(second.id)?.tint, 'rose', 'stored on the index entry');
  });

  await h.test('tile: install-then-rebuild keeps the tint and glyph when the new build declares others', async () => {
    const { index, access } = realAccess();
    const store = new PendingBuildStore(new MapKVBackend());
    const installed = await deliverNew(store, access, { tint: 'violet', icon: 'music' });
    const rebuildId = startPendingBuild(store, { change: await changeFrom(access, installed), text: 'make it louder' });
    await deliverAndSettle(store, { access, appId: rebuildId, change: await changeFrom(access, installed), text: 'make it louder', wire: wireDeclaring({ tint: ['berry'], icon: 'coffee' }) });
    h.eq((await access.history(installed)).length, 2, 'precondition: the rebuild landed on the same app');
    h.eq(tileOf(index.get(installed.id)!), { tint: 'violet', icon: 'music' }, 'the tile did not move');
  });

  await h.test('tile: a change landing on a copy gives it a copy’s tile, and the original keeps its own', async () => {
    const { index, access } = realAccess();
    const store = new PendingBuildStore(new MapKVBackend());
    const installed = await deliverNew(store, access, { tint: 'violet', icon: 'music' });
    const change = await changeFrom(access, installed, 'fresh');
    const id = startPendingBuild(store, { change, text: 'v2' });
    const copied = await deliverAndSettle(store, { access, appId: id, change, text: 'v2', wire: wireDeclaring({ tint: 'violet', icon: 'music' }) });
    h.eq(copied.id, id, 'the copy takes the id its attempt held');
    h.eq(tileOf(index.get(copied.id)!).icon, 'music', 'the copy draws the same glyph');
    h.ok(tileOf(index.get(copied.id)!).tint !== 'violet', 'in another tint, so the two tiles are told apart');
    h.eq(tileOf(index.get(installed.id)!), { tint: 'violet', icon: 'music' }, 'the original is unchanged');
  });

  // ── the wire → record mapping, and a stray `tileColor` (deprecated, ignored) ─────────────────

  await h.test('mapWireRecord: the record takes the wire’s name and declared manifest, and its schema only when it has keys', async () => {
    const declared = { capabilities: ['storage'], tint: ['rose'], icon: 'coffee' };
    const record = mapWireRecord('app-1', { ...WIRE, manifest: declared });
    h.eq(record, { appId: 'app-1', name: WIRE.name, manifest: declared }, 'an empty schema is left off');
    const schema = { collections: [] };
    h.eq(mapWireRecord('app-1', { ...WIRE, schema }).schemaArtifact, schema, 'a schema with keys is kept');
  });

  await h.test('stray colour: a delivered install whose wire carries only a hex tileColor gets the app id’s fallback tint', async () => {
    const { index, access } = realAccess();
    const store = new PendingBuildStore(new MapKVBackend());
    const id = startPendingBuild(store, { text: 'a tip splitter', reuseId: 'app-legacy-1' });
    const other = TINT_NAMES.find((t) => t !== fallbackTint(id))!;
    await deliverAndSettle(store, { access, appId: id, text: 'a tip splitter', wire: { ...WIRE, manifest: { tileColor: TINTS[other].light } } });
    h.eq(tileOf(index.get(id)!).tint, fallbackTint(id), `the fallback, not ${other}, whose own light value the colour is`);
  });

  // ── where a change lands is decided by the version it was made from (#211) ───────────────────

  /** An app with two versions, on its newest. */
  async function twoVersions() {
    const { index, access, files } = realAccess();
    const app = await access.install({ id: 'app-1', name: 'Brew Timer', record: { appId: 'app-1', name: 'Brew Timer', manifest: { capabilities: [] } }, bundleSource: 'V1', prompt: 'p1' });
    const v1 = (await access.activeId(app))!;
    await rebuild(access, app, { record: app.record, bundleSource: 'V2', prompt: 'p2' });
    return { index, access, files, app, v1, v2: (await access.activeId(app))! };
  }
  const versionIds = async (access: StoreAccess, app: InstalledApp) => (await access.timeline(app)).map((version) => version.id);

  await h.test('landing: a change made from the newest version lands after it, though the person went back while it was made', async () => {
    const { index, access, app, v1, v2 } = await twoVersions();
    const change = await changeFrom(access, app);
    await access.rollback(app, v1);
    const landed = await deliverResult({ access, appId: app.id, change, text: 'add a chime', wire: WIRE });
    h.eq([landed.id, index.list().length], [app.id, 1], 'it is the app’s own next version, and no second app appears');
    const [v3, ...rest] = await versionIds(access, app);
    h.eq(rest, [v2, v1], 'after the version it was made from; the one the person went back to is still listed');
    h.eq([await access.activeId(app), (await access.history(app)).map((version) => version.id)], [v3, [v3, v2, v1]], 'the app is on it, and it follows version 2, not version 1');
  });

  await h.test('landing: a change asked for on a copy of an older version is made from that version, though the app went to its newest meanwhile', async () => {
    const { index, access, app, v1, v2 } = await twoVersions();
    await access.rollback(app, v1);
    const change = await changeFrom(access, app, 'fresh');
    await access.rollback(app, v2);
    const landed = await deliverResult({ access, appId: 'app-copy', change, text: 'add a chime', wire: WIRE });
    const [own, ...from] = (await access.history(landed)).map((version) => version.id);
    h.eq([landed.id, from], ['app-copy', [v1]], 'the copy’s line is version 1, then the change');
    h.eq([await access.activeId(landed), landed.forkedFrom?.id], [own, app.id], 'it is on the change, made from the app');
    h.eq([await versionIds(access, app), await access.activeId(app)], [[v2, v1], v2], 'the app gained no version and lost none');
    h.eq(index.list().map((entry) => entry.storageGroupId), [undefined, undefined], 'and neither shares saved data');
  });

  for (const made of ['now', 'by an older Whim'] as const) {
    await h.test(`landing: a copy (made ${made}) with no change of its own keeps every version up to the one it was copied from: going back while it is changed moves nothing and makes no second copy`, async () => {
      const { index, access, files, app, v1, v2 } = await twoVersions();
      const copy = await access.fork(app);
      if (made !== 'now') await forgetWhereItWasCopied(files, copy);
      await rebuild(access, app, { record: app.record, bundleSource: 'V3', prompt: 'p3' }); // the app moves on; the copy never holds this
      const change = await changeFrom(access, copy);
      await access.rollback(copy, v1);
      const standing = async () => versionStanding(await access.timeline(copy), await access.activeId(copy));
      h.eq([await versionIds(access, copy), onOlderVersion((await standing())!)], [[v2, v1], true], 'back on version 1, version 2 is still listed, a change asks where it goes, and the app’s version 3 is not there');

      const landed = await deliverResult({ access, appId: copy.id, change, text: 'add a chime', wire: WIRE });
      h.eq([landed.id, index.list().length], [copy.id, 2], 'the change is the copy’s own next version, on no other app');
      const line = await versionIds(access, copy);
      h.eq([line.slice(1), (await access.history(copy)).map((version) => version.id)], [[v2, v1], line], 'after the version it was made from');
      await access.rollback(copy, v1);
      h.eq(await versionIds(access, copy), line, 'and going back again loses none');

      // A copy of the copy, from its oldest version: that one is all it holds.
      const second = await access.fork(copy, v1);
      h.eq([await versionIds(access, second), (await versionIds(access, app)).length], [[v1], 3], 'a copy of version 1 of the copy holds version 1 alone, and the app its own three');
    });
  }

  await h.test('pre-tint record: a rebuild keeps the tile it showed (its fallback, a stray colour ignored), though the wire ranks another tint', async () => {
    const { index, access } = realAccess();
    const store = new PendingBuildStore(new MapKVBackend());
    const installId = startPendingBuild(store, { text: 'a new app', reuseId: 'app-legacy-3' });
    const installed = await deliverAndSettle(store, { access, appId: installId, text: 'a new app', wire: wireDeclaring({ tint: 'violet', icon: 'music' }) });
    const other = TINT_NAMES.find((t) => t !== fallbackTint(installed.id))!;
    // As stored before tints: no tint, no glyph, an old hex colour on the manifest.
    const manifest = { capabilities: [], tileColor: TINTS[other].light };
    const legacy: InstalledApp = { ...installed, record: { ...installed.record, manifest } };
    delete legacy.tint;
    delete legacy.icon;
    index.put(legacy);
    const before = tileOf(index.get(installed.id)!);
    h.eq(before.tint, fallbackTint(installed.id), 'precondition: it reads the fallback tint, not the colour');
    await deliverAndSettle(store, { access, appId: installed.id, change: await changeFrom(access, legacy), text: 'add a dark mode', wire: wireDeclaring({ tint: other, icon: 'music' }) });
    h.eq(tileOf(index.get(installed.id)!), before, 'the tile it showed is kept');
    h.eq(index.get(installed.id)?.tint, before.tint, 'and is now written down on the entry');
  });

  // ── the install-time bundle guard (the stub-bundle incident) ────────────────────────────────

  await h.test('guard: a delivered stub bundle never reaches install, and the previous version stays active', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const installs: InstallSpec[] = [];
    const id = startPendingBuild(store, { text: 'a tip splitter' });
    const stub = { ...WIRE, bundle: '(()=>{ /* stub bundle */ })();' };
    let threw: unknown;
    try {
      await deliverAndSettle(store, { access: fakeAccess({ installs }), appId: id, text: 'a tip splitter', wire: stub });
    } catch (e) {
      threw = e;
    }
    h.ok(threw instanceof EmptyBundleError, 'the stub is refused with the dedicated error, not stored');
    h.eq(installs, [], 'access.install is never called');
    h.eq(store.get(id)!.state, 'building', 'delivery never resolved, so the record is not settled away');
  });

  await h.test('guard: a delivered stub bundle never reaches update on a rebuild, either', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const landings: { change: Change; spec: UpdateSpec }[] = [];
    const id = startPendingBuild(store, { change: CHANGE, text: 'add a dark mode' });
    const stub = { ...WIRE, bundle: '(()=>{ /* stub bundle */ })();' };
    let threw: unknown;
    try {
      await deliverResult({ access: fakeAccess({ landings }), appId: id, change: CHANGE, text: 'add a dark mode', wire: stub });
    } catch (e) {
      threw = e;
    }
    h.ok(threw instanceof EmptyBundleError, 'refused before update, same as the new-install path');
    h.eq(landings, [], 'access.landChange is never called — the app being rebuilt keeps its working version');
  });

  await h.test('guard: a valid bundle still installs exactly as before', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const installs: InstallSpec[] = [];
    const id = startPendingBuild(store, { text: 'a tip splitter' });
    const delivered = await deliverAndSettle(store, { access: fakeAccess({ installs }), appId: id, text: 'a tip splitter', wire: WIRE });
    h.eq(delivered.id, id, 'delivery proceeds normally for a bundle that defines an app');
    h.eq(installs.length, 1, 'and install is called exactly once');
  });

  // ── the ordering that a crash mid-delivery depends on ────────────────────────────────────────

  await h.test('delivery: the pending record is deleted only AFTER the store/index write lands', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const id = startPendingBuild(store, { text: 'a tip splitter' });
    let recordDuringInstall: string | null = null;
    const access = fakeAccess({
      onInstall: () => {
        recordDuringInstall = store.get(id)?.state ?? null;
      },
    });
    await deliverAndSettle(store, { access, appId: id, text: 'a tip splitter', wire: WIRE });
    h.eq(
      recordDuringInstall,
      'building',
      'the record must still be `building` while install runs — deleting first would lose the attempt on a crash',
    );
    h.eq(store.get(id), null, 'and it is gone once delivery has resolved');
    h.eq(store.list(), [], 'so no ghost survives a successful delivery');
  });

  await h.test('delivery: a crash inside delivery leaves an interrupted record, never a lost app', async () => {
    const map = new Map<string, string>();
    const store = new PendingBuildStore(new MapKVBackend(map));
    const id = startPendingBuild(store, { text: 'a tip splitter' });
    let threw = false;
    try {
      await deliverAndSettle(store, {
        access: fakeAccess({ installThrows: true }),
        appId: id,
        text: 'a tip splitter',
        wire: WIRE,
      });
      // eslint-disable-next-line no-restricted-syntax -- the assertion IS "did delivery fail"; the thrown value is deliberately discarded
    } catch {
      threw = true;
    }
    h.ok(threw, 'sanity: the delivery genuinely failed');
    h.eq(store.get(id)!.state, 'building', 'a failed delivery does NOT delete the record');
    // The process dies here and the host relaunches: launch-time demotion is what the user sees.
    const afterRelaunch = new PendingBuildStore(new MapKVBackend(map));
    afterRelaunch.demoteBuildingToInterrupted();
    h.eq(afterRelaunch.get(id)!.state, 'interrupted', 'the attempt surfaces as interrupted, not silently lost');
  });

  // ── failure persists; cancel and dismiss delete ──────────────────────────────────────────────

  await h.test('launch: a new app that was installed just before Whim closed stands, and only its attempt’s record goes', async () => {
    const kv = new MapKVBackend();
    const index = new AppIndex(kv);
    const access = new StoreAccess({ store: createMemoryStore({ autoCompact: false }), index });
    const store = new PendingBuildStore(kv);
    const journal = new RunJournalStore(kv);
    const id = startPendingBuild(store, { text: 'a new app' });
    journal.create(id);
    journal.appendStage(id, 'plan');
    // The process dies on the settling write: the app and its record are both on disk.
    const dying = new PendingBuildStore(new (class extends MapKVBackend {
      delete(): void { throw new Error('the process died'); }
    })(kv.raw()));
    await h.throws(() => deliverAndSettle(dying, { access, appId: id, text: 'a new app', wire: WIRE }), 'the process died', 'the death');
    h.eq([index.get(id)?.name, store.get(id)?.state], ['Tip Splitter', 'building'], 'precondition: the app and its building record coexist');
    const waiting = startPendingBuild(store, { text: 'another app' });
    const change = startPendingBuild(store, { change: await changeFrom(access, index.get(id)!), text: 'a change', reuseId: `${id}-other` });

    const relaunched = new PendingBuildStore(kv);
    await settleDeliveredAttempts(relaunched, journal, index, access);
    relaunched.demoteBuildingToInterrupted();
    h.eq(relaunched.get(id), null, 'the delivered attempt is gone, not shown as stopped');
    h.eq(index.get(id)?.name, 'Tip Splitter', 'and the app it made stands');
    h.eq([journal.get(id), journal.getLastRun(id)?.length], [null, 1], 'with the run’s journal as its last-run report');
    h.eq([waiting, change].map((other) => relaunched.get(other)?.state), ['interrupted', 'interrupted'], 'an attempt with no app, and a change of an app, are interrupted as before');
  });

  for (const copy of [undefined, 'fresh'] as const) {
    const what = copy ? 'change asked for on a copy' : 'change';
    await h.test(`launch: a ${what} that landed just before Whim closed stands, and one still being made is interrupted`, async () => {
      const { index, access, app, v1, v2 } = await twoVersions();
      const kv = new MapKVBackend();
      const store = new PendingBuildStore(kv);
      const journal = new RunJournalStore(kv);
      const change = await changeFrom(access, app, copy);
      const id = startPendingBuild(store, { change, text: 'add a chime' });
      journal.create(id);
      journal.appendStage(id, 'plan');
      await access.rollback(app, v1); // the person went back while it was made: no delivery either
      const relaunch = async () => {
        const relaunched = new PendingBuildStore(kv);
        await settleDeliveredAttempts(relaunched, journal, index, access);
        relaunched.demoteBuildingToInterrupted();
        return relaunched.get(id)?.state;
      };
      h.eq([await relaunch(), await versionIds(access, app), index.list().length], ['interrupted', [v2, v1], 1], 'killed before it landed: its record says so, to try again, and nothing of it is there');

      startPendingBuild(store, { change, text: 'add a chime', reuseId: id });
      await deliverResult({ access, appId: id, change, text: 'add a chime', wire: WIRE }); // the process dies before the record goes
      const versions = await versionIds(access, index.get(id)!);
      h.eq(await relaunch(), undefined, 'killed after it landed: no record is left to read as interrupted, or to make it a second time');
      h.eq([journal.get(id), journal.getLastRun(id)?.length], [null, 1], 'its journal is its app’s last-run report');
      h.eq([await versionIds(access, index.get(id)!), index.list().length], [versions, copy ? 2 : 1], 'and what landed stands');
    });
  }

  await h.test('launch: a change recorded by an older Whim, naming no version, is never taken for a delivery', async () => {
    const { index, access, app } = await twoVersions();
    const store = new PendingBuildStore(new MapKVBackend());
    store.create({ id: app.id, prompt: 'bigger numbers', workingTitle: 'bigger numbers', editingAppId: app.id });
    await settleDeliveredAttempts(store, new RunJournalStore(new MapKVBackend()), index, access);
    h.eq(store.get(app.id)?.prompt, 'bigger numbers', 'the change keeps its record, to try again');
  });

  await h.test('failure: the record is persisted as failed with its payload, never deleted', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const id = startPendingBuild(store, { text: 'a brew timer' });
    failPendingBuild(store, id, 'The sound part could not be built', [
      { hint: 'Describing the sound differently helps' },
      { hint: 'It works without the chime' },
    ]);
    const rec = store.get(id)!;
    h.eq(rec.state, 'failed', 'state becomes failed');
    h.eq(rec.failure!.reason, 'The sound part could not be built', 'the reason is persisted verbatim');
    h.eq(
      hydratedDiagnostics(rec.failure),
      [{ hint: 'Describing the sound differently helps' }, { hint: 'It works without the chime' }],
      'and every hint row is recoverable from the record',
    );
    h.eq(store.list().map((r) => r.id), [id], 'the record stays on the grid — a failure is not a deletion');
  });

  await h.test('failure: a stream error with no hints persists the reason and no diagnostics field', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const id = startPendingBuild(store, { text: 'a dice roller' });
    failPendingBuild(store, id, 'Something went wrong while I was making your app.', []);
    const rec = store.get(id)!;
    h.eq(rec.state, 'failed', 'a stream error is a failure like any other');
    h.ok(rec.failure!.diagnostics === undefined, 'no hints writes no field — absent and empty stay the same state');
    h.eq(hydratedDiagnostics(rec.failure), [], 'and hydrating invents no row');
  });

  await h.test('failure: an interrupted record has no payload at all to hydrate from', async () => {
    h.eq(hydratedDiagnostics(undefined), [], 'no payload is no rows, never a fabricated one');
    h.eq(pendingFailure('x', [{ hint: '' }]), { reason: 'x' }, 'an empty hint is not a row');
  });

  // ── a refused generate (design D10; store-launch-compliance chain-4) ───────────────────────────

  const NO_COUNTS = { aggregates: EMPTY_RUN_AGGREGATES, observedDiagnostics: 0 };

  await h.test('settleRefusedGenerate: a fresh attempt leaves nothing behind (pending-builds "leaves nothing behind")', () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const journal = new RunJournalStore(new MapKVBackend());
    const id = startPendingBuild(store, { text: 'a dice roller' });
    journal.create(id);
    settleRefusedGenerate(store, journal, id, refusedGenerateOutcome(false, false), 'Whim is busy right now.', NO_COUNTS);
    h.eq(store.get(id), null, 'the attempt’s pending-build record is deleted');
    h.eq(journal.get(id), null, 'and its run journal with it — no generation took place');
  });

  await h.test('settleRefusedGenerate: a refused Retry keeps its record, failed, with the refusal’s hint as the reason', () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const journal = new RunJournalStore(new MapKVBackend());
    const id = startPendingBuild(store, { text: 'a tip splitter' });
    journal.create(id);
    failPendingBuild(store, id, 'it broke', []); // the original failure, before the retry
    settleRefusedGenerate(store, journal, id, refusedGenerateOutcome(true, false), 'Whim is busy right now.', NO_COUNTS);
    const rec = store.get(id)!;
    h.eq(rec.state, 'failed', 'the record stays, failed');
    h.eq(rec.failure!.reason, 'Whim is busy right now.', 'its persisted reason is the refusal’s hint');
    const entries = journal.get(id)!;
    h.eq(entries[entries.length - 1].kind, 'terminal', 'and the journal gets its terminal entry too');
  });

  await h.test('settleRefusedGenerate: a detached refusal also leaves a failed record whose reason is the hint', () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const journal = new RunJournalStore(new MapKVBackend());
    const id = startPendingBuild(store, { text: 'a brew timer' });
    journal.create(id);
    settleRefusedGenerate(store, journal, id, refusedGenerateOutcome(false, true), 'Something is over its daily limit.', NO_COUNTS);
    const rec = store.get(id)!;
    h.eq(rec.state, 'failed', 'the ghost tile can explain itself');
    h.eq(rec.failure!.reason, 'Something is over its daily limit.', 'the reason is the refusal’s hint, not a generic one');
  });

  /** One run's stream folded the way the shell folds it: into its journal and signals, and into
   *  its Making page's state. */
  const makingRun = () => {
    const journal = new RunJournalStore(new MapKVBackend());
    journal.create('run-1');
    const run = {
      signals: { startedAt: 0, aggregates: EMPTY_RUN_AGGREGATES, lastTokenAt: null, lastThinkingAt: null, lastProgressAt: 0 } as RunSignals,
      page: { kind: 'making', text: 'A tea timer', rewritten: 'A tea timer', answers: {}, questions: [], stage: null, delivering: false, stepSince: 0 } as MakingScreen,
    };
    const fold = (event: GenerationEvent, at: number) => {
      run.signals = journalStreamEvent(journal, 'run-1', run.signals, event, at);
      run.page = withStreamEvent(run.page, event, at);
    };
    const at = (now: number) => makingProgress(run.page, run.signals, now, 0);
    return { fold, at };
  };

  await h.test('the Making page’s line: in line it counts the runs ahead; once the turn comes the time line counts from then, not from joining the line', () => {
    const { fold, at } = makingRun();
    fold({ type: 'queued', position: 2 }, 1_000);
    h.eq(at(16_000).line, '1 ahead of you.', 'in line, the line says how many are ahead');
    h.ok(at(16_000).rows.every((row) => row.state === 'waiting'), 'and no step has started');
    fold({ type: 'queued', position: 1 }, 30_000);
    h.eq(at(31_000).line, COPY.makingQueuedNext, 'first in line, it is next');
    fold({ type: 'stage', stage: 'plan', status: 'start' }, 150_000);
    h.eq(at(157_000).line, COPY.makingTimeUsual, 'its turn came 7 s ago: the usual line, although it joined the line 156 s ago');
    fold({ type: 'token', text: 'const app = 1;' }, 229_000);
    h.eq(at(230_000).line, COPY.makingTimeLonger, 'and 80 s into its turn it is taking longer than most, not slow');
    h.eq(at(270_000).line, makingStallLine(41), 'while 41 s with no event at all is a stall, whatever the time, and the line says the 41 s');
  });

  await h.test('the Making page’s line: a run in line says its place, not a stall, however long no event has come', () => {
    const queued = makingRun();
    queued.fold({ type: 'queued', position: 2 }, 1_000);
    const silent = 1_000 + STALL_MS + 20_000;
    h.eq([queued.at(silent).line, queued.at(silent).ember.state], ['1 ahead of you.', 'stuck'], 'the place in line, the ember still and dim');
    const started = makingRun();
    started.fold({ type: 'stage', stage: 'plan', status: 'start' }, 1_000);
    h.eq([started.at(silent).line, started.at(silent).ember.state], [makingStallLine(60), 'stuck'], 'where the same 60 s of silence out of line is a stall that says so');
  });

  await h.test('honest light: a Home tile’s light is stuck exactly when its Making page’s ember is — no progress event for the stall time, any event counting as progress — and live again once events resume', () => {
    const journal = new RunJournalStore(new MapKVBackend());
    journal.create('run-1');
    let signals: RunSignals = { startedAt: 0, aggregates: EMPTY_RUN_AGGREGATES, lastTokenAt: null, lastThinkingAt: null, lastProgressAt: 0 };
    let page = { kind: 'making', text: 'A tea timer', rewritten: 'A tea timer', answers: {}, questions: [], stage: null, delivering: false, stepSince: 0 } as MakingScreen;
    const fold = (event: GenerationEvent, at: number) => {
      signals = journalStreamEvent(journal, 'run-1', signals, event, at);
      page = withStreamEvent(page, event, at);
    };
    const tileStuck = (now: number) => sampleLive([{ id: 'run-1', signals }], new Map(), now).stalled.has('run-1');
    const pageStuck = (now: number) => makingProgress(page, signals, now, 0).ember.state === 'stuck';
    const both = (now: number) => [tileStuck(now), pageStuck(now)];
    fold({ type: 'stage', stage: 'plan', status: 'start' }, 1_000);
    fold({ type: 'token', text: 'const a = 1;' }, 2_000);
    h.eq(both(2_000 + STALL_MS), [false, false], 'at the stall time to the millisecond, both still burn');
    h.eq(both(2_000 + STALL_MS + 1), [true, true], 'a millisecond past it, both are stuck');
    fold({ type: 'usage', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }, 50_000);
    h.eq(both(50_000 + STALL_MS), [false, false], 'a usage event is progress: both burn again, the page and the tile together');
    h.eq(both(50_000 + STALL_MS + 1), [true, true], 'and the stall counts from it');
    fold({ type: 'thinking', chars: 120 }, 100_000);
    h.eq(both(100_001), [false, false], 'a reasoning delta resumes both');
  });

  await h.test('the Making page’s steps: the current step’s time starts when the marker reaches it, and a check after a repair keeps the marker on the repair', () => {
    const { fold, at } = makingRun();
    fold({ type: 'stage', stage: 'generate', status: 'start' }, 10_000);
    fold({ type: 'token', text: 'const app = 1;' }, 20_000);
    h.eq(at(21_000).rows.map((row) => [row.state, row.elapsed]), [['done', undefined], ['current', '0:11'], ['waiting', undefined], ['waiting', undefined]], 'writing for 11 s');
    fold({ type: 'stage', stage: 'check', status: 'start' }, 21_500);
    h.eq(at(25_500).rows[2], { key: 'step:2', label: COPY.buildStepChecking, state: 'current', elapsed: '0:04' }, 'the check’s own time, not the run’s');
    fold({ type: 'stage', stage: 'repair', status: 'start', attempt: 1 }, 30_000);
    fold({ type: 'stage', stage: 'check', status: 'start' }, 50_000);
    const rows = at(52_000).rows;
    h.eq(rows.map((row) => row.state), ['done', 'done', 'done', 'current', 'waiting'], 'the check that came back after the fix does not pull the marker back up');
    h.eq([rows[3].label, rows[3].elapsed], ['Fixing a problem · try 1 of 3', '0:22'], 'the repair row keeps its own time');
  });

  // ── retry ────────────────────────────────────────────────────────────────────────────────────

  await h.test('retry: a new attempt reuses the failed record’s launcher id', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const first = startPendingBuild(store, { text: 'a tip splitter' });
    failPendingBuild(store, first, 'it broke', [{ hint: 'try again' }]);
    const retried = startPendingBuild(store, { text: store.get(first)!.prompt, reuseId: first });
    h.eq(retried, first, 'the retry writes to the same launcher id the ghost already has');
    const rec = store.get(first)!;
    h.eq(rec.state, 'building', 'the ghost goes back to building');
    h.ok(rec.failure === undefined, 'and stops carrying the old failure');
    h.eq(store.list().map((r) => r.id), [first], 'one attempt, one record — a retry does not spawn a second ghost');
  });

  await h.test('retry: a retried attempt delivers under that same id', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const first = startPendingBuild(store, { text: 'a tip splitter' });
    failPendingBuild(store, first, 'it broke', []);
    const retried = startPendingBuild(store, { text: 'a tip splitter', reuseId: first });
    const delivered = await deliverAndSettle(store, {
      access: fakeAccess({}),
      appId: retried,
      text: 'a tip splitter',
      wire: WIRE,
    });
    h.eq(delivered.id, first, 'the app the user ends up with is the ghost they retried');
    h.eq(store.list(), [], 'and the record settles away');
  });

  await h.test('retry: the build screen runs the record’s stored prompt, with no invented answers', async () => {
    const store = new PendingBuildStore(new MapKVBackend());
    const id = startPendingBuild(store, { text: 'a brew timer with a chime' });
    failPendingBuild(store, id, 'it broke', []);
    const screen = retryBuildScreen(store.get(id)!);
    h.eq(screen.kind, 'making', 'a retry opens the making page directly');
    h.eq(screen.text, 'a brew timer with a chime', 'the verbatim prompt is what gets tracked');
    h.eq(screen.rewritten, 'a brew timer with a chime', 'and what generation is asked to build');
    h.eq(screen.questions, [], 'no clarify questions are invented');
    h.eq(screen.answers, {}, 'and no answers are put in the user’s mouth');
    h.eq(screen.stage, null, 'the run starts from nothing observed');
    h.ok(screen.editing === undefined, 'a new-install retry edits no app');
    h.eq(changeOf(retryBuildScreen(store.get(id)!, CHANGE)), CHANGE, 'a rebuild retry stays scoped to its app and the version it is made from');
  });

  // ── the stream loop's journal writes and derived signals (generation-run-journal; build-liveness B1/B4) ──

  const RUN = 'app-journalled';
  const STAGE = (stage: 'plan' | 'generate' | 'check', status: 'start' | 'done' = 'start'): GenerationEvent =>
    ({ type: 'stage', stage, status });
  const TOKEN = (text: string): GenerationEvent => ({ type: 'token', text });
  const THINKING = (chars: number): GenerationEvent => ({ type: 'thinking', chars });

  /** A journal store over an injected clock, so the ~5s aggregate throttle is driven rather than
   *  slept through, plus the empty signals an attempt starts from. */
  function attemptFixture(startedAt = 1_000) {
    let clock = startedAt;
    const journal = new RunJournalStore(new MapKVBackend(), () => clock);
    const signals: RunSignals = {
      startedAt,
      aggregates: EMPTY_RUN_AGGREGATES,
      lastTokenAt: null,
      lastThinkingAt: null,
      lastProgressAt: startedAt,
    };
    return { journal, signals, at: () => clock, tick: (ms: number) => (clock += ms) };
  }

  await h.test('journal: every stage transition is journaled the instant it arrives, by wire name', async () => {
    const f = attemptFixture();
    let signals = f.signals;
    for (const event of [STAGE('plan'), STAGE('generate'), STAGE('check')]) {
      f.tick(10);
      signals = journalStreamEvent(f.journal, RUN, signals, event, f.at());
    }
    const entries = f.journal.get(RUN)!;
    h.eq(entries.length, 3, 'one entry per transition, none throttled away');
    h.eq(entries.map((e) => e.kind), ['stage', 'stage', 'stage'], 'each is a stage entry');
    h.eq(entries.map((e) => e.stage), ['plan', 'generate', 'check'], 'in arrival order, in the WIRE vocabulary');
    h.eq(signals.lastProgressAt, f.at(), 'and the progress clock follows the last one');
  });

  await h.test('journal: a realistic start/done stream journals ONE entry per stage, on its start edge', async () => {
    // The wire emits BOTH edges of every stage (`status: 'start'|'done'`). A suite that only ever
    // feeds `start` cannot see a doubled spine, so this replays a run the way the server sends it:
    // plan, generate, then a check→repair→check→run loop, each stage opened and closed.
    const f = attemptFixture();
    let signals = f.signals;
    const wire: readonly (readonly ['plan' | 'generate' | 'check' | 'run' | 'repair', 'start' | 'done'])[] = [
      ['plan', 'start'], ['plan', 'done'],
      ['generate', 'start'], ['generate', 'done'],
      ['check', 'start'], ['check', 'done'],
      ['repair', 'start'], ['repair', 'done'],
      ['check', 'start'], ['check', 'done'],
      ['repair', 'start'], ['repair', 'done'],
      ['run', 'start'], ['run', 'done'],
    ];
    for (const [stage, status] of wire) {
      f.tick(100);
      signals = journalStreamEvent(f.journal, RUN, signals, { type: 'stage', stage, status }, f.at());
    }
    const entries = f.journal.get(RUN)!;
    h.eq(entries.length, 7, 'seven stage transitions, not fourteen — a `done` edge is not a second transition');
    h.eq(
      entries.map((e) => e.stage),
      ['plan', 'generate', 'check', 'repair', 'check', 'repair', 'run'],
      'the spine is the run as it happened, each stage appearing exactly once per time it was entered',
    );
    h.eq(
      entries.filter((e) => e.stage === 'repair').length,
      2,
      'two repair attempts — the same figure the shell’s own `status === "start"` tally reports',
    );
    h.eq(signals.lastProgressAt, f.at(), 'a `done` edge is an event, so it still moves the progress clock');
  });

  await h.test('journal: a burst of tokens is bounded by elapsed time, never one entry per token', async () => {
    const f = attemptFixture();
    let signals = f.signals;
    // Two 2-second bursts of 40 tokens each, 6 seconds apart: dozens of arrivals, and the entry
    // count must follow the ~5s window rather than the arrival count.
    for (let i = 0; i < 40; i++) {
      f.tick(50);
      signals = journalStreamEvent(f.journal, RUN, signals, TOKEN('abcde'), f.at());
    }
    f.tick(6_000);
    for (let i = 0; i < 40; i++) {
      f.tick(50);
      signals = journalStreamEvent(f.journal, RUN, signals, TOKEN('abcde'), f.at());
    }
    const aggregates = f.journal.get(RUN)!.filter((e) => e.kind === 'aggregate');
    h.eq(aggregates.length, 2, '80 token arrivals over ~10s of wall time write one entry per ~5s window, not 80');
    h.eq(signals.aggregates, { chars: 400, tokens: 80 }, 'the in-memory counter still counts every token');
    h.eq(aggregates[0].aggregates, { chars: 5, tokens: 1 }, 'each entry carries the CUMULATIVE totals as of that moment');
    h.eq(aggregates[1].aggregates, { chars: 205, tokens: 41 }, 'so a later entry is a running total, never a per-window delta');
    h.ok(!JSON.stringify(aggregates).includes('abcde'), 'and never the token text itself');
  });

  await h.test('journal: an event that is neither stage/token/thinking writes and counts nothing — but still IS progress', async () => {
    const f = attemptFixture();
    const diagnostic: GenerationEvent = {
      type: 'diagnostic',
      diagnostic: { kind: 'type', symbol: 'x', message: 'boom', hint: 'try again' },
    };
    const after = journalStreamEvent(f.journal, RUN, f.signals, diagnostic, f.at() + 5_000);
    // Every event moves the progress clock (a keepalive is not an event and does not), so this is
    // a new object, not the same one by reference — a diagnostic is progress even though it
    // journals nothing.
    h.ok(after !== f.signals, 'a diagnostic still moves the progress clock, so this is a new object');
    h.eq(after.lastProgressAt, f.at() + 5_000, 'to the diagnostic’s own arrival time');
    h.eq(after.lastTokenAt, f.signals.lastTokenAt, 'but the token clock is untouched');
    h.eq(after.lastThinkingAt, f.signals.lastThinkingAt, 'and so is the thinking clock');
    h.eq(after.aggregates, f.signals.aggregates, 'and no counter moves');
    h.eq(f.journal.get(RUN) ?? [], [], 'and no entry is written for it');
  });

  await h.test('journal: the progress clock moves on stage AND token; the token clock moves ONLY on token', async () => {
    const f = attemptFixture();
    f.tick(3_000);
    const afterStage = journalStreamEvent(f.journal, RUN, f.signals, STAGE('generate'), f.at());
    h.eq(afterStage.lastProgressAt, f.at(), 'a stage arrival is progress');
    h.eq(afterStage.lastTokenAt, null, 'but a stage is not a token — the writing clock stays unset');
    h.eq(afterStage.startedAt, f.signals.startedAt, 'the attempt’s start never moves');
    f.tick(3_000);
    const afterToken = journalStreamEvent(f.journal, RUN, afterStage, TOKEN('xy'), f.at());
    h.eq(afterToken.lastProgressAt, f.at(), 'a token is progress too');
    h.eq(afterToken.lastTokenAt, f.at(), 'and now the writing clock is set');
    h.eq(afterToken.aggregates, { chars: 2, tokens: 1 }, 'which is also the only thing that moves the counts');
  });

  // ── a restarted model turn (beta-1 D10) and the line (beta-1 D8) ──────────────
  const RESTART: GenerationEvent = { type: 'restart' };

  await h.test('journal: a restart after 1,200 characters in the turn counts the turn again from zero, writing no entry', async () => {
    const f = attemptFixture();
    let signals = journalStreamEvent(f.journal, RUN, f.signals, STAGE('generate'), f.at());
    for (let i = 0; i < 12; i++) {
      f.tick(100);
      signals = journalStreamEvent(f.journal, RUN, signals, TOKEN('x'.repeat(100)), f.at());
    }
    h.eq(signals.aggregates, { chars: 1_200, tokens: 12 }, 'setup: 1,200 characters written in the turn');
    const before = f.journal.get(RUN)!.length;
    f.tick(100);
    signals = journalStreamEvent(f.journal, RUN, signals, RESTART, f.at());
    h.eq(signals.aggregates, { chars: 0, tokens: 0 }, 'the turn’s characters and tokens restart from zero');
    h.eq(signals.lastTokenAt, null, 'the voided tokens no longer read as writing');
    h.eq(livenessOf(signals, f.at()), 'connected', 'so the screen says it is waiting, not writing, and shows no stall');
    h.eq(f.journal.get(RUN)!.length, before, 'and the history gains no entry — the build carries on as the same build');
    f.tick(100);
    signals = journalStreamEvent(f.journal, RUN, signals, TOKEN('abc'), f.at());
    h.eq(signals.aggregates, { chars: 3, tokens: 1 }, 'the resent turn counts from there');
  });

  await h.test('journal: a restart in a repair turn returns to what was written before that turn, not to zero', async () => {
    const f = attemptFixture();
    let signals = journalStreamEvent(f.journal, RUN, f.signals, STAGE('generate'), f.at());
    signals = journalStreamEvent(f.journal, RUN, signals, TOKEN('x'.repeat(500)), f.at());
    signals = journalStreamEvent(f.journal, RUN, signals, STAGE('generate', 'done'), f.at());
    signals = journalStreamEvent(f.journal, RUN, signals, { type: 'stage', stage: 'repair', status: 'start' }, f.at());
    signals = journalStreamEvent(f.journal, RUN, signals, TOKEN('y'.repeat(300)), f.at());
    signals = journalStreamEvent(f.journal, RUN, signals, THINKING(40), f.at());
    signals = journalStreamEvent(f.journal, RUN, signals, RESTART, f.at());
    h.eq(signals.aggregates, { chars: 500, tokens: 1, thinkingChars: 40 },
      'only the repair turn’s 300 characters are void; the generate turn’s stand, and the reasoning tally is not token-counted');
  });

  for (const [name, frame] of [['queued', { type: 'queued', position: 2 }], ['restart', RESTART]] as const) {
    await h.test(`journal: a ${name} frame is progress — it holds off the stall indication`, async () => {
      const f = attemptFixture();
      f.tick(STALL_MS - 1_000);
      const signals = journalStreamEvent(f.journal, RUN, f.signals, frame, f.at());
      h.eq(signals.lastProgressAt, f.at(), `the ${name} frame moves the progress clock`);
      f.tick(STALL_MS - 1_000);
      h.eq(livenessOf(signals, f.at()), 'connected', 'so a stream that keeps sending it is not reported stalled');
      h.eq(livenessOf(f.signals, f.at()), 'stalled', 'control: the same quiet without it is a stall');
    });
  }

  // ── thinking distinguished from hanging (build-liveness B1/B4) ──────────────
  await h.test('journal: a thinking event bumps the thinking clock and the progress clock, and folds into aggregates', async () => {
    const f = attemptFixture();
    let signals = f.signals;
    f.tick(2_000);
    signals = journalStreamEvent(f.journal, RUN, signals, THINKING(800), f.at());
    h.eq(signals.lastThinkingAt, f.at(), 'the thinking clock moves');
    h.eq(signals.lastProgressAt, f.at(), 'so does the progress clock');
    h.eq(signals.lastTokenAt, null, 'but not the writing clock — nothing has been written yet');
    h.eq(signals.aggregates, { chars: 0, tokens: 0, thinkingChars: 800 }, 'thinkingChars accumulates, separate from chars/tokens');
    const entries = f.journal.get(RUN)!;
    h.eq(entries.length, 1, 'one aggregate entry, the same throttle path a token uses');
    h.eq(entries[0], { t: f.at(), kind: 'aggregate', aggregates: { chars: 0, tokens: 0, thinkingChars: 800 } }, 'and it carries thinkingChars alongside the other two counts');
  });

  await h.test('journal: thinking and token aggregate writes share the SAME ~5s throttle window', async () => {
    const f = attemptFixture();
    let signals = f.signals;
    f.tick(100);
    signals = journalStreamEvent(f.journal, RUN, signals, THINKING(50), f.at());
    f.tick(100);
    signals = journalStreamEvent(f.journal, RUN, signals, TOKEN('hi'), f.at());
    const aggregates = f.journal.get(RUN)!.filter((e) => e.kind === 'aggregate');
    h.eq(aggregates.length, 1, 'the token arrival lands inside the window the thinking write opened — one entry, not two');
    h.eq(
      aggregates[0].aggregates,
      { chars: 0, tokens: 0, thinkingChars: 50 },
      'the stored entry is whatever the window-OPENING write captured (thinking’s own counts) — the throttle drops the token write entirely, same as it always drops any write inside an open window',
    );
    h.eq(
      signals.aggregates,
      { chars: 2, tokens: 1, thinkingChars: 50 },
      'but the IN-MEMORY counters are never throttled — they fold every event regardless of the journal’s write cadence',
    );
  });

  // ── the persisted payload round-trips into the failure screen's own shape ─────────────────────

}
