/**
 * pending-builds — the persisted lifecycle of an in-flight/failed generation attempt
 * (launcher-ghost-tiles design D1/D2/D4; `pending-builds` spec, all requirements).
 *
 * A SEPARATE MMKV keyspace from `AppIndex` — never an `InstalledApp`, never convertible into one.
 * An `InstalledApp` with a `status` field was explicitly rejected (design D1): it would put
 * bundle-less records behind `AppIndex.list()` and violate the app-launcher invariant that
 * installed apps are real, launchable records (#43b/D1). The grid composes `pending.list()` +
 * `index.list()` at render time; ghosts sort before installed apps (newest first) — that
 * composition is a later chain's job, not this module's.
 *
 * Single-writer discipline (design D4): only the `LauncherShell` instance driving `onBuildIt`
 * ever writes a transition — create(`building`) at request start, `delete` on delivered/cancel,
 * `setFailed` on terminal failure/stream error. This module enforces none of that; it is a plain
 * KV-backed store. The one exception is `demoteBuildingToInterrupted`, which the launch path must
 * run once, before the first grid render, because a `building` record can never be truthful
 * across a cold start (the process that owned the generation stream is gone).
 *
 * Corrupt-record / dangling-order tolerance mirrors `AppIndex` exactly (`app-index.ts`): an
 * unreadable record or order list reads as absent/empty and is logged, never thrown.
 */

import type { KVBackend } from '../version-store/fs/kv-fs';
import type { AppliedSchema } from '../storage-engine/schema';
import { log } from '../logging';
import { CHANNELS } from '../logging/channels';

export type PendingBuildState = 'building' | 'failed' | 'interrupted';

/** What gets past a failure that describing the app differently can't fix. `retry`: a service
 *  refusal that isn't about the words, or a message this build can't use whose fallback is `fail`.
 *  `update`: a message whose fallback is `update`; `protocolLevel` is this build's wire protocol
 *  level when the attempt ended, so a build above it knows the update has happened. */
export type PendingFailureRemedy = { kind: 'retry' } | { kind: 'update'; protocolLevel: number };

/** What ended the run, where the Failure page tells it apart by more than its sentence. `connection`:
 *  the stream was cut partway, or no server answered. `provider_unavailable`: the server's `failure`
 *  named its AI provider as the cause, so rewording can't help. */
export type PendingFailureCause = 'connection' | 'provider_unavailable';

export interface PendingBuildFailure {
  reason: string;
  diagnostics?: string;
  /** Absent when rewording may help (a failed generation), which is also what every record written
   *  before this field means. */
  remedy?: PendingFailureRemedy;
  /** Absent for any other ending, and on records written before this field (`failure-kind.ts#failureCauseOf`
   *  reads those). */
  cause?: PendingFailureCause;
}

/** The persisted record (design D2, additive-only discipline). */
export interface PendingBuildRecord {
  /** The launcher id allocated for this attempt (design D3: allocated at generation start, not
   *  at delivery) — becomes the `InstalledApp.id` on successful delivery. */
  id: string;
  /** The user's verbatim prompt for this attempt. */
  prompt: string;
  /** First ~28 chars of `prompt`, word-boundary truncated — computed once at creation by
   *  `prompt-flow.ts#workingTitleFromPrompt`. */
  workingTitle: string;
  /** The name on the plan of a new app, as proposed or as the person changed it. Its tile has it while
   *  the app is made, Try again asks for it again, and the delivered app keeps it. Absent when the
   *  plan had none, for a change or a copy, and on records from before the field. */
  proposedName?: string;
  state: PendingBuildState;
  /** Epoch ms, set once at `create`. */
  createdAt: number;
  /** Epoch ms, set on every write (`create`/`setFailed`/`demoteBuildingToInterrupted`). */
  updatedAt: number;
  /** Present only in state `failed`. */
  failure?: PendingBuildFailure;
  /** Present when this attempt re-prompts an existing installed app — marks a rebuild, which
   *  spawns no ghost tile (spec "Rebuild and edit attempts carry editingAppId and spawn no
   *  ghost"). */
  editingAppId?: string;
  /** The version a change is made from (`Change.base`), written down before the request goes out: where
   *  the change lands, and, after Whim was killed, how the next launch tells one that landed. Absent
   *  for a new app, and on a change recorded by a build that did not write it. */
  baseVersionId?: string;
  /** Present when the change was asked for on a copy of an app: the app it is copied from and what the
   *  copy's data starts as. The copy does not exist until the change lands on it, under this record's
   *  `id`, so the record is a tile of its own meanwhile, and `editingAppId` is absent. */
  copyOf?: { id: string; data: 'fresh' | 'copy' };
  /** The collections and fields a change's request said its app's store has or its versions declare
   *  (`generation-request.ts#knownSchemaOf`), written down before the request goes out. A copy the change
   *  lands on gets the data of these and of nothing the app has gained since (`StoreAccess.landChange`). */
  knownSchema?: AppliedSchema;
  /** True when no journal can be associated with this record's current attempt. */
  journalUnavailable?: true;
  /** Present only in state `interrupted`: the person stopped the attempt (Stop). Absent, an
   *  interruption means Whim closed under it. */
  stopped?: true;
}

export type PendingJournalAvailability = 'verified' | 'unavailable';

export type PendingBuildView = {
  record: PendingBuildRecord;
  durability: 'persisted' | 'volatile';
};

export type PendingAttemptLease = { readonly id: string; readonly token: symbol };

const PENDING_KEY = (id: string) => `pending:${id}`;
const ORDER_KEY = 'pending:order';

export interface CreatePendingBuildInput {
  id: string;
  prompt: string;
  workingTitle: string;
  proposedName?: string;
  editingAppId?: string;
  baseVersionId?: string;
  copyOf?: NonNullable<PendingBuildRecord['copyOf']>;
}

/** A new attempt was asked to write to an id whose attempt is still running in this process. Nothing
 *  was written: the record, its journal and its stream stay the running attempt's. */
export class AttemptInFlight extends Error {
  constructor(readonly id: string) {
    super('an attempt for this id is still running');
    this.name = 'AttemptInFlight';
  }
}

export class PendingBuildStore {
  private readonly current = new Map<string, PendingBuildView>();
  private readonly attempts = new Map<string, PendingAttemptLease>();
  private readonly started = new Map<symbol, PendingBuildRecord>();

  constructor(private readonly kv: KVBackend) {}

  private readOrder(): string[] {
    const raw = this.kv.getString(ORDER_KEY);
    if (!raw) return [];
    try {
      const v = JSON.parse(raw);
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch (e) {
      // Tolerated (an unreadable order list reads as "no order"), but never silent — this is
      // corrupted device state, and every ghost tile the user should be seeing is gone because of
      // it (same idiom as AppIndex.readOrder).
      log.warn(CHANNELS.app, 'stored pending-build order is unreadable', {
        key: ORDER_KEY,
        detail: e instanceof Error ? e.message : String(e),
      });
      return [];
    }
  }

  private writeOrder(ids: string[]): void {
    this.kv.set(ORDER_KEY, JSON.stringify(ids));
  }

  /** Read one record (or null). Corrupt JSON reads as "no record", logged, never thrown. */
  get(id: string): PendingBuildRecord | null {
    const raw = this.kv.getString(PENDING_KEY(id));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as PendingBuildRecord;
    } catch (e) {
      log.warn(CHANNELS.app, 'stored pending-build record is unreadable', {
        pendingId: id,
        detail: e instanceof Error ? e.message : String(e),
      });
      return null;
    }
  }

  /** Whether anything is stored under this id, readable or not (`get` reads an unreadable record as
   *  absent): what a deletion reads back. */
  has(id: string): boolean {
    return this.kv.getString(PENDING_KEY(id)) != null;
  }

  /** Create a fresh `building` record and return it. Appends `id` to the order (newest-first: new
  *  ids are unshifted, so `list()` needs no separate sort). Re-creating an id that already
  *  exists overwrites the record in place without duplicating the order entry — unless that id's
  *  attempt is still running (`hasLiveAttempt`): a second attempt never replaces a running one, so
  *  this throws `AttemptInFlight` and writes nothing. */
  create(input: CreatePendingBuildInput): PendingBuildRecord {
    if (this.hasLiveAttempt(input.id)) throw new AttemptInFlight(input.id);
    const order = this.readOrder();
    const now = Date.now();
    const record: PendingBuildRecord = {
      id: input.id,
      prompt: input.prompt,
      workingTitle: input.workingTitle,
      ...(input.proposedName ? { proposedName: input.proposedName } : {}),
      state: 'building',
      createdAt: now,
      updatedAt: now,
      ...(input.editingAppId ? { editingAppId: input.editingAppId } : {}),
      ...(input.baseVersionId ? { baseVersionId: input.baseVersionId } : {}),
      ...(input.copyOf ? { copyOf: input.copyOf } : {}),
      journalUnavailable: true,
    };
    this.kv.set(PENDING_KEY(input.id), JSON.stringify(record));
    if (!order.includes(input.id)) {
      this.writeOrder([input.id, ...order]);
    }
    this.current.set(input.id, { record, durability: 'persisted' });
    return record;
  }

  /** All records, newest first. Drops any dangling or corrupt order id (same idiom as
   *  `AppIndex.list`). */
  list(): PendingBuildRecord[] {
    const out: PendingBuildRecord[] = [];
    for (const id of this.readOrder()) {
      const rec = this.get(id);
      if (rec) out.push(rec);
    }
    return out;
  }

  isOrderExcluded(id: string): boolean {
    return !this.readOrder().includes(id);
  }

  /** The store's process-current view. Raw `get`/`list` remain strictly persisted reads. */
  readCurrent(id: string): PendingBuildView | null {
    const retained = this.current.get(id);
    if (retained?.durability === 'volatile') return retained;
    const record = this.get(id);
    return record ? { record, durability: 'persisted' } : null;
  }

  /** Current entries replace raw entries by id and retained volatile entries survive partial delete. */
  listCurrent(): PendingBuildView[] {
    const out: PendingBuildView[] = [];
    const seen = new Set<string>();
    for (const id of this.readOrder()) {
      if (seen.has(id)) continue;
      const view = this.readCurrent(id);
      if (view) {
        out.push(view);
        seen.add(id);
      }
    }
    for (const [id, view] of this.current) {
      if (!seen.has(id) && view.durability === 'volatile') out.push(view);
    }
    return out;
  }

  activateAttempt(id: string): PendingAttemptLease {
    const record = this.get(id);
    if (!record) throw new Error('cannot activate a missing pending attempt');
    const lease: PendingAttemptLease = { id, token: Symbol(id) };
    this.attempts.set(id, lease);
    this.started.set(lease.token, record);
    this.current.set(id, { record, durability: 'persisted' });
    return lease;
  }

  /** An attempt for `id` was activated in this process and has not been released or deleted: it is
   *  still running. */
  hasLiveAttempt(id: string): boolean {
    return this.attempts.has(id);
  }

  isCurrentAttempt(lease: PendingAttemptLease): boolean {
    return this.attempts.get(lease.id)?.token === lease.token;
  }

  /** Retain only a completion that still owns this id; timestamps are deliberately irrelevant. */
  retainFailed(lease: PendingAttemptLease, failure: PendingBuildFailure): boolean {
    if (!this.isCurrentAttempt(lease)) return false;
    const started = this.started.get(lease.token);
    if (!started) return false;
    this.current.set(lease.id, {
      durability: 'volatile',
      record: { ...started, state: 'failed', failure, updatedAt: Date.now(), journalUnavailable: true },
    });
    return true;
  }

  releaseAttempt(lease: PendingAttemptLease): void {
    if (!this.isCurrentAttempt(lease)) return;
    this.attempts.delete(lease.id);
    this.started.delete(lease.token);
  }

  /** Drop this process's volatile view of `id` (a discard read every persisted trace of it back gone). */
  forgetRetained(id: string): void {
    if (this.current.get(id)?.durability === 'volatile') this.current.delete(id);
  }

  setJournalAvailability(id: string, availability: PendingJournalAvailability): void {
    const rec = this.get(id);
    if (!rec) return;
    const updated: PendingBuildRecord = {
      ...rec,
      ...(availability === 'unavailable' ? { journalUnavailable: true } : { journalUnavailable: undefined }),
      updatedAt: Date.now(),
    };
    this.kv.set(PENDING_KEY(id), JSON.stringify(updated));
    this.current.set(id, { record: updated, durability: 'persisted' });
  }

  /** Write down what the change `id`'s request was built on (`PendingBuildRecord.knownSchema`). Throws when
   *  it cannot be kept, so no change is asked for whose landing could not tell what the app gained since. */
  setKnownSchema(id: string, knownSchema: AppliedSchema): void {
    const rec = this.get(id);
    if (!rec) throw new Error('no pending attempt to write the known schema on');
    const updated: PendingBuildRecord = { ...rec, knownSchema, updatedAt: Date.now() };
    this.kv.set(PENDING_KEY(id), JSON.stringify(updated));
    this.current.set(id, { record: updated, durability: 'persisted' });
  }

  /** Set a record's state to `failed` and persist the failure payload. A no-op (no throw) if the
   *  id has no record — the single-writer discipline means this should never happen in practice,
   *  but a missing/corrupt record must not crash the caller. */
  setFailed(id: string, failure: PendingBuildFailure, availability?: PendingJournalAvailability): void {
    const rec = this.get(id);
    if (!rec) return;
    const updated: PendingBuildRecord = {
      ...rec,
      state: 'failed',
      failure,
      updatedAt: Date.now(),
      ...(availability === 'unavailable' ? { journalUnavailable: true } : {}),
      ...(availability === 'verified' ? { journalUnavailable: undefined } : {}),
    };
    this.kv.set(PENDING_KEY(id), JSON.stringify(updated));
    this.current.set(id, { record: updated, durability: 'persisted' });
  }

  /** The person stopped this attempt: its record becomes `interrupted`, marked `stopped`, and stays
   *  on the grid as a stopped tile to try again or discard. A no-op if the id has no record. */
  stop(id: string): void {
    const rec = this.get(id);
    if (!rec) return;
    const updated: PendingBuildRecord = { ...rec, state: 'interrupted', stopped: true, updatedAt: Date.now() };
    this.kv.set(PENDING_KEY(id), JSON.stringify(updated));
    this.current.set(id, { record: updated, durability: 'persisted' });
  }

  /** Drop a record and its order entry; survivors keep their relative order. A no-op if the id
   *  was never present. */
  delete(id: string): void {
    this.kv.delete(PENDING_KEY(id));
    if (this.has(id)) return;
    this.writeOrder(this.readOrder().filter((x) => x !== id));
    if (this.readOrder().includes(id)) return;
    this.current.delete(id);
    const lease = this.attempts.get(id);
    this.attempts.delete(id);
    if (lease) this.started.delete(lease.token);
  }

  /**
   * Demote every `building` record to `interrupted`. MUST run once, before the first grid render,
   * at every app launch (spec "A live building record is demoted to interrupted at launch") — the
   * process that owned the generation stream is gone, so a `building` state can no longer be
   * truthful. `failed`/`interrupted` records are untouched. Corrupt records are skipped (already
   * logged by the underlying `get`).
   */
  demoteBuildingToInterrupted(): void {
    for (const id of this.readOrder()) {
      const rec = this.get(id);
      if (rec?.state === 'building') {
        const updated: PendingBuildRecord = { ...rec, state: 'interrupted', updatedAt: Date.now() };
        try {
          this.kv.set(PENDING_KEY(id), JSON.stringify(updated));
          this.current.set(id, { record: updated, durability: 'persisted' });
        } catch (error) {
          log.warn(CHANNELS.app, 'pending-build interruption did not persist', {
            pendingId: id,
            detail: error instanceof Error ? error.message : String(error),
          });
          this.current.set(id, { record: updated, durability: 'volatile' });
        }
      }
    }
  }
}
