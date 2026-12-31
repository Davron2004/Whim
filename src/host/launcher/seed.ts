/**
 * First-run seeding (launcher-shell / #5 D7). On a virgin install, the launcher installs the
 * tip splitter and water counter as example-labeled records — full citizens: launchable,
 * forkable, deletable, snapshot-backed from snapshot #1 (so #6 has real history + provenance
 * the day it lands). Seeding is idempotent across restarts and never resurrects a deleted
 * example: a single MMKV seed marker gates the whole routine.
 *
 * The core (`seedFirstRun`) is injection-shaped (takes the seed specs) so it is Node-testable
 * without the generated fixture sources; the host builds the real specs from the generated
 * `APP_RECORDS` + `APP_BUNDLES` (see the launcher host wiring).
 */

import type { AppRecord } from '../bridge/contract';
import { AppIndex } from './app-index';
import { AppIdTakenError, StoreAccess, type InstallSpec } from './store-access';
import { log } from '../logging';
import { CHANNELS } from '../logging/channels';
import { bundleDefinesApp } from './bundle-validity';
import { EXAMPLE_TILES } from './tile-identity';

/** Bump when the seed SET changes meaningfully. A higher marker means "already seeded this set";
 *  deleting an example does NOT lower it, so deleted examples stay deleted (D7). Version 2 adds
 *  the style-gallery example (sdk-design-system D9). */
export const SEED_VERSION = 2;

export interface SeedSpec {
  id: string;
  name: string;
  /** Honest product string; tracked as snapshot #1's prompt and surfaced in #6's history. */
  prompt: string;
  record: AppRecord;
  bundleSource: string;
}

/** Install one example, unless an app already uses its id: the example itself (another run may be
 *  installing it at this moment), or one made from it that outlived it, which the log says. */
async function seedOne(index: AppIndex, access: StoreAccess, seed: SeedSpec): Promise<void> {
  if (index.has(seed.id)) return;
  // A seed fixture that defines no app is a build bug, not a runtime condition to route
  // through the failure screen — there is no user attempt or previous version to protect here,
  // just a generated fixture that shipped broken.
  if (!bundleDefinesApp(seed.bundleSource)) {
    throw new Error(`seed fixture "${seed.id}" defines no app (bundle is ${seed.bundleSource.length} bytes)`);
  }
  const spec: InstallSpec = {
    id: seed.id,
    name: seed.name,
    record: seed.record,
    bundleSource: seed.bundleSource,
    prompt: seed.prompt,
    example: true,
    ...(Object.hasOwn(EXAMPLE_TILES, seed.id) ? { tile: { kind: 'fixed', tile: EXAMPLE_TILES[seed.id] } as const } : {}),
  };
  try {
    await access.install(spec);
  } catch (e) {
    if (!(e instanceof AppIdTakenError)) throw e;
    if (!index.has(seed.id)) log.info(CHANNELS.app, 'example not installed: an app made from it uses its id', { appId: seed.id });
  }
}

/**
 * Seed the examples once. No-op when the marker already records this seed version (idempotent;
 * deleted examples stay deleted). Each example is store-first, index-second via `StoreAccess`, and
 * gets its fixed tile from `EXAMPLE_TILES` rather than an assignment (a seed id it lacks is
 * assigned like any install). An example the person deleted while a copy of it lives on keeps its id
 * for that copy, so it is passed over.
 */
export async function seedFirstRun(
  index: AppIndex,
  access: StoreAccess,
  seeds: SeedSpec[],
  seedVersion: number = SEED_VERSION,
): Promise<void> {
  if (index.seedVersion() >= seedVersion) return;
  for (const seed of seeds) await seedOne(index, access, seed);
  index.markSeeded(seedVersion);
}
