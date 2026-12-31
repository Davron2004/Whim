/**
 * app-index — the installed-apps INDEX (launcher-shell / #5 D1).
 *
 * A small, synchronous, list-shaped store: one record per installed mini-app + one ordered id
 * list + a seed marker. This is exactly what the home grid needs at mount (fast, sync). The
 * heavy artifacts (bundle source, prompt, history) live in the version store, reached only
 * through `store-access.ts`; the index never holds a bundle (D1 — the store is the source of
 * truth, the index is rebuildable in principle).
 *
 * Backed by `react-native-mmkv` on device (one instance, `whim.launcher`) and by `MapKVBackend`
 * in Node tests — both satisfy the same minimal `KVBackend` seam (getString/set/delete/
 * getAllKeys). No git vocabulary, no mechanism names: every value here is product data.
 */

import type { KVBackend } from '../version-store/fs/kv-fs';
import type { AppRecord } from '../bridge/contract';
import type { TintName } from '../../design/tokens';
import { isTileIdentity, type TileGlyph, type TileIdentity } from './tile-identity';
import { forgetOrbCorner } from './orb-corner';
import { log } from '../logging';
import { CHANNELS } from '../logging/channels';

/**
 * The launcher-facing record (D1). The launcher id IS the version-store appId for original
 * installs (`storeId` omitted ≡ `id`); a FORK carries an explicit `storeId` pointing at the
 * original's repo plus its own `lineageId`. The runtime engine appId is ALWAYS `id` (the fork
 * gets its own user data) — load-bearing per D8.
 */
export interface InstalledApp {
  /** Launcher id. Original installs: == version-store appId. Forks: a fresh id (engine appId). */
  id: string;
  /** Display name (product surface). */
  name: string;
  /** Seeded example label (first-run apps). */
  example?: boolean;
  /** Epoch ms. */
  createdAt: number;
  /** #41's host-held manifest + schema artifact — verbatim. The gate reads ONLY this. */
  record: AppRecord;
  /** Present only on forks: the version-store repo this entry shares with its original. */
  storeId?: string;
  /** The version-store lineage this entry tracks (`main` for originals; `fork-N` for forks). */
  lineageId: string;
  /** Provenance for the tile/UI only (forks). */
  forkedFrom?: { id: string; name: string };
  /**
   * The storage group this entry belongs to (linked-apps-data-model D1): the FOUNDING entry's
   * own launcher `id`. Absent = its own group (today's per-app behavior, unchanged). Recorded at
   * creation time only — immutable thereafter (no join/leave/unlink in v1).
   */
  storageGroupId?: string;
  /** On a copy, whether its store began as a copy of the original's saved data ("Copy the data") or
   *  empty: `true` says the store may hold data that no version of this entry ever declared
   *  (`StoreAccess.hasSavedData`). Absent on an app that is no copy, and on a copy made before this
   *  field, whose store has to be read to know. */
  dataCopied?: boolean;
  /** The tint the host assigned at install or copy (design-system-v1 D5). Absent only on records
   *  from before tints, which `tile-identity.ts#tileOf` resolves on read. Never re-assigned by a
   *  rebuild (`StoreAccess.update` carries it forward). */
  tint?: TintName;
  /** The glyph resolved at install or copy; same lifetime as `tint`. */
  icon?: TileGlyph;
  /** The person's "Customize tile" choice; wins over `tint`/`icon` and survives rebuilds. */
  tileOverride?: TileIdentity;
}

const APP_KEY = (id: string) => `app:${id}`;
const ORDER_KEY = 'order';
const SEED_KEY = 'seed:version';

/** Tolerated (an unreadable order list reads as "no order"), but never silent: this is corrupted
 *  device state, and the grid the user sees is empty because of it. */
function orderUnreadable(detail: string): void {
  log.warn(CHANNELS.app, 'stored app order is unreadable', { key: ORDER_KEY, detail });
}

export class AppIndex {
  constructor(private readonly kv: KVBackend) {}

  private readOrder(): string[] {
    return this.readOrderIfReadable() ?? [];
  }

  /** The stored order, `[]` when none is stored, or null when a stored value is unreadable. */
  private readOrderIfReadable(): string[] | null {
    const raw = this.kv.getString(ORDER_KEY);
    if (!raw) return [];
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch (e) {
      orderUnreadable(e instanceof Error ? e.message : String(e));
      return null;
    }
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
    orderUnreadable(`not a list: ${typeof v}`);
    return null;
  }

  private writeOrder(ids: string[]): void {
    this.kv.set(ORDER_KEY, JSON.stringify(ids));
  }

  /** Read one record (or null). */
  get(id: string): InstalledApp | null {
    const raw = this.kv.getString(APP_KEY(id));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as InstalledApp;
    } catch (e) {
      // An unreadable record reads as "not installed" so the shell keeps working — but the app
      // has effectively disappeared from the user's grid, which is worth a record.
      log.warn(CHANNELS.app, 'stored app record is unreadable', {
        appId: id,
        detail: e instanceof Error ? e.message : String(e),
      });
      return null;
    }
  }

  has(id: string): boolean {
    return this.kv.getString(APP_KEY(id)) != null;
  }

  /** All records in install order (newest last). Drops any dangling order id with no record. */
  list(): InstalledApp[] {
    const out: InstalledApp[] = [];
    for (const id of this.readOrder()) {
      const app = this.get(id);
      if (app) out.push(app);
    }
    return out;
  }

  /** Insert (appends to the order) or update in place (order unchanged). The id goes into the order
   *  BEFORE the record is written, so the record write is the one commit: a death between the two
   *  leaves an order id with no record, which `list()` and `has()` read as no entry (never a record
   *  the grid does not show). A record missing from the order (left so by an older build) is listed
   *  again the next time it is put. An unreadable stored order is left as it is (never replaced by
   *  a list of this one id): only the record is written. */
  put(app: InstalledApp): void {
    const ids = this.readOrderIfReadable();
    if (ids === null) {
      log.warn(CHANNELS.app, 'app order left as it is: it is unreadable', { appId: app.id });
    } else if (!ids.includes(app.id)) {
      ids.push(app.id);
      this.writeOrder(ids);
    }
    this.kv.set(APP_KEY(app.id), JSON.stringify(app));
  }

  /** Drop a record, its order entry and the corner its orb was left in; survivors keep their
   *  relative order. */
  remove(id: string): void {
    this.kv.delete(APP_KEY(id));
    forgetOrbCorner(this.kv, id);
    this.writeOrder(this.readOrder().filter(x => x !== id));
  }

  /** Store a "Customize tile" choice for an installed app; returns the updated record, or null when
   *  the app is not installed. Throws on a tint or glyph outside the sets (a caller bug). */
  setTileOverride(id: string, tile: TileIdentity): InstalledApp | null {
    if (!isTileIdentity(tile)) throw new Error(`not a tile: ${JSON.stringify(tile)}`);
    const app = this.get(id);
    if (!app) return null;
    const updated: InstalledApp = { ...app, tileOverride: { tint: tile.tint, icon: tile.icon } };
    this.put(updated);
    return updated;
  }

  /** Drop a "Customize tile" choice; the app shows its assigned tile again. Null when not installed. */
  clearTileOverride(id: string): InstalledApp | null {
    const app = this.get(id);
    if (!app) return null;
    const updated: InstalledApp = { ...app };
    delete updated.tileOverride;
    this.put(updated);
    return updated;
  }

  /** Count installed entries that reference a given version-store repo (the delete refcount). */
  refCount(storeId: string): number {
    return this.list().filter(a => (a.storeId ?? a.id) === storeId).length;
  }

  /** Count installed entries that resolve to a given storage group (D3) — the same idiom as
   *  `refCount`, keyed on `storageGroupId` instead of `storeId`. Used to gate storage deletion. */
  storageRefCount(groupId: string): number {
    return this.list().filter(a => (a.storageGroupId ?? a.id) === groupId).length;
  }

  /** The seed marker (0 on a virgin backend). Gates first-run seeding idempotence (D7). */
  seedVersion(): number {
    const raw = this.kv.getString(SEED_KEY);
    const n = raw ? Number(raw) : 0;
    return Number.isFinite(n) ? n : 0;
  }

  markSeeded(version: number): void {
    this.kv.set(SEED_KEY, String(version));
  }
}
