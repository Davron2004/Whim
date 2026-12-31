/**
 * Seeding Node suite (task 5.3, from installed-apps.spec.md §6–7). First-run seeds both
 * examples (snapshot-backed, example-labeled); seeding is idempotent; deleted examples stay
 * deleted (the marker gates the whole routine).
 */

import { Harness } from './harness';
import { createMemoryStore, MapKVBackend } from '../../version-store';
import { AppIndex } from '../app-index';
import { log } from '../../logging';
import { StoreAccess } from '../store-access';
import { seedFirstRun, SeedSpec, SEED_VERSION } from '../seed';
import type { AppRecord } from '../../bridge/contract';

const REC = (id: string): AppRecord => ({ appId: id, name: id, manifest: { capabilities: [] } });
// A fixture must satisfy `bundleDefinesApp` (the install-time guard `seedFirstRun` now runs) to
// stand in for a real bundle — a bare label string no longer does. The label survives inside the
// assignment so fixtures stay distinguishable at a glance.
const BUNDLE = (label: string): string => `var __WHIM_APP_MODULE__ = ${label};`;
const SEEDS: SeedSpec[] = [
  { id: 'tip-splitter', name: 'Tip Splitter', prompt: 'Example: split a bill with tip', record: REC('tip-splitter'), bundleSource: BUNDLE('TIP_SRC') },
  { id: 'water-counter', name: 'Water Counter', prompt: 'Example: track glasses of water', record: REC('water-counter'), bundleSource: BUNDLE('WATER_SRC') },
];
// The v2 seed set (sdk-design-system D9): the original two plus the style-gallery example.
const SEEDS3: SeedSpec[] = [
  ...SEEDS,
  {
    id: 'style-gallery',
    name: 'Style Gallery',
    prompt: 'Example: every SDK component in one screen',
    record: REC('style-gallery'),
    bundleSource: BUNDLE('GALLERY_SRC'),
  },
];

function rig() {
  const store = createMemoryStore({ autoCompact: false });
  const map = new Map<string, string>();
  const index = new AppIndex(new MapKVBackend(map));
  let t = 1000;
  const access = new StoreAccess({ store, index, now: () => (t += 1000) });
  return { store, index, access, map };
}

/** The examples the log says were not installed. */
const passedOver = () => log.buffer.snapshot().filter((r) => r.message.startsWith('example not installed')).map((r) => r.fields?.appId);

export async function runSeedTests(h: Harness): Promise<void> {
  await h.test('seed: a fresh install seeds both examples, snapshot-backed + labeled', async () => {
    const { store, index, access } = rig();
    await seedFirstRun(index, access, SEEDS);
    h.eq(index.list().map(a => a.id), ['tip-splitter', 'water-counter'], 'both examples installed');
    h.ok(index.list().every(a => a.example === true), 'both labeled as examples');
    h.eq((await store.history('tip-splitter')).length, 1, 'tip splitter has snapshot #1');
    h.eq((await store.history('water-counter')).length, 1, 'water counter has snapshot #1');
    h.eq(await access.activeBundle(index.get('water-counter')!), BUNDLE('WATER_SRC'), 'bundle source stored');
    h.eq(index.seedVersion(), SEED_VERSION, 'marker recorded');
  });

  await h.test('seed §6 is idempotent across restarts — no duplicates, runs once', async () => {
    const { index, access, store, map } = rig();
    await seedFirstRun(index, access, SEEDS);
    // simulate a restart: a fresh index over the same backing map
    const index2 = new AppIndex(new MapKVBackend(map));
    const access2 = new StoreAccess({ store, index: index2 });
    await seedFirstRun(index2, access2, SEEDS);
    h.eq(index2.list().map(a => a.id), ['tip-splitter', 'water-counter'], 'no duplicate examples after a second seed');
    h.eq((await store.history('tip-splitter')).length, 1, 'not re-snapshotted');
  });

  await h.test('seed §7 deleted examples stay deleted across a restart', async () => {
    const { index, access, store, map } = rig();
    await seedFirstRun(index, access, SEEDS);
    await access.remove(index.get('water-counter')!); // user deletes a seeded example
    h.eq(index.get('water-counter'), null, 'example deleted');
    // restart + re-seed at the same version
    const index2 = new AppIndex(new MapKVBackend(map));
    const access2 = new StoreAccess({ store, index: index2 });
    await seedFirstRun(index2, access2, SEEDS);
    h.eq(index2.get('water-counter'), null, 'deleted example does NOT reappear (marker gates it)');
    h.eq(index2.list().map(a => a.id), ['tip-splitter'], 'only the un-deleted example remains');
  });

  await h.test('seed: a later seed set passes over an example deleted while its copy lives, and installs the rest', async () => {
    const { index, access } = rig();
    await seedFirstRun(index, access, SEEDS, 1);
    const copy = await access.fork(index.get('water-counter')!);
    await access.remove(index.get('water-counter')!);
    log.buffer.clear();
    await seedFirstRun(index, access, SEEDS3, 2);
    h.eq(passedOver(), ['water-counter'], 'the log says which example an app made from it stands in for');
    h.eq(index.list().map((a) => a.id), ['tip-splitter', copy.id, 'style-gallery'], 'the new example is installed, and none under the id the copy’s history lives in');
    h.eq((await access.history(copy)).length, 1, 'the copy’s history gained no version');
    h.eq(index.seedVersion(), 2, 'and seeding is done');
  });

  await h.test('seed: two runs at once install each example once, and neither reports one that is installed as passed over', async () => {
    const { index, access } = rig();
    log.buffer.clear();
    await Promise.all([seedFirstRun(index, access, SEEDS, 1), seedFirstRun(index, access, SEEDS, 1)]);
    h.eq(index.list().map((a) => a.id), ['tip-splitter', 'water-counter'], 'both examples, once each');
    for (const app of index.list()) h.eq((await access.history(app)).length, 1, `${app.id} has its one version`);
    h.eq(passedOver(), [], 'and nothing was passed over');
  });

  await h.test('seed: seeding at SEED_VERSION 2 installs all three examples, gallery included + labeled', async () => {
    const { store, index, access } = rig();
    await seedFirstRun(index, access, SEEDS3);
    h.eq(index.list().map(a => a.id), ['tip-splitter', 'water-counter', 'style-gallery'], 'all three examples installed');
    h.eq(index.get('style-gallery')?.example, true, 'gallery labeled as an example');
    h.eq((await store.history('style-gallery')).length, 1, 'gallery has snapshot #1');
    h.eq(index.seedVersion(), SEED_VERSION, 'marker recorded at version 2');
  });

  await h.test('seed: an install already seeded at version 1 gains style-gallery on re-run, no duplicates', async () => {
    const { index, access, store, map } = rig();
    await seedFirstRun(index, access, SEEDS, 1); // simulate a prior install seeded under the v1 set
    h.eq(index.list().map(a => a.id), ['tip-splitter', 'water-counter'], 'v1 install has the original two');
    h.eq(index.seedVersion(), 1, 'marker recorded at version 1');

    // simulate a restart on the upgraded (v2) seed set — the per-id has() skip must leave the
    // already-installed originals untouched and only add the gallery.
    const index2 = new AppIndex(new MapKVBackend(map));
    const access2 = new StoreAccess({ store, index: index2 });
    await seedFirstRun(index2, access2, SEEDS3);
    h.eq(
      index2.list().map(a => a.id),
      ['tip-splitter', 'water-counter', 'style-gallery'],
      'gallery added, originals not duplicated',
    );
    h.eq((await store.history('tip-splitter')).length, 1, 'original not re-snapshotted');
    h.eq(index2.seedVersion(), SEED_VERSION, 'marker advances to version 2');
  });

  await h.test('seed: a fixture that defines no app throws — a bad fixture is a build bug, not a runtime condition', async () => {
    const { index, access } = rig();
    const broken: SeedSpec[] = [{ ...SEEDS[0], bundleSource: '(()=>{ /* stub bundle */ })();' }];
    let threw: unknown;
    try {
      await seedFirstRun(index, access, broken);
    } catch (e) {
      threw = e;
    }
    h.ok(threw instanceof Error, 'a broken fixture throws rather than silently installing');
    h.eq(index.list(), [], 'and nothing was installed');
  });
}
