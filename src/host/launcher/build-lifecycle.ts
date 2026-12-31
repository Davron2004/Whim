/**
 * build-lifecycle — one generation attempt's IDENTITY and its persisted transitions
 * (launcher-ghost-tiles design D3/D4/D5; `prompt-flow` + `pending-builds` specs).
 *
 * `LauncherRoot.tsx` keeps the stream loop, the abort controller and the screen state; this module
 * keeps the launcher id and the pending record. The split is not cosmetic: `LauncherRoot.tsx`
 * imports `react-native` and therefore cannot be imported from a Node suite, and the single most
 * important correctness property in this change is an ORDERING — `access.install`/`update` first,
 * the pending record's deletion second — which only a suite that can actually run the delivery can
 * check. So the ordering lives here, where it is watchable.
 *
 * Three rules this module exists to hold in one place:
 *   • The launcher id for an attempt is decided BEFORE the request goes out (D3). A new install
 *     mints one, and so does a change asked for on a copy, which the copy then takes; a rebuild's id
 *     IS the app being rebuilt; a retry reuses the failed record's. Delivery consumes that id.
 *   • A change's record names the version it is made from, before the request goes out, and delivery
 *     lands on that version, never on whatever is active by then (`StoreAccess.landChange`).
 *   • Delivery deletes the pending record only AFTER the store and the index have both been
 *     written (D5). A crash inside delivery therefore leaves a `building` record behind, which the
 *     next launch demotes to `interrupted` — degraded, never a lost app. When the app or the change
 *     was already written, the launch removes the record instead (`settleDeliveredAttempts`).
 *   • A failure PERSISTS the record; only a successful delivery, a user cancel or a user dismiss
 *     deletes it (`pending-builds` spec).
 *
 * Single-writer discipline (D4) is the caller's to keep: only the `LauncherShell` instance driving
 * the attempt calls these.
 */

import type { GenerationEvent, RunSummary, WireAppRecord } from '@whim/contract';
import type { AppManifest, AppRecord } from '../bridge';
import type { SchemaArtifact } from '../storage-engine';
import type { AppliedSchema } from '../storage-engine/schema';
import type { AppIndex, InstalledApp } from './app-index';
import type { Change, StoreAccess } from './store-access';
import type { PendingBuildFailure, PendingBuildRecord, PendingBuildStore, PendingFailureRemedy } from './pending-builds';
import type { MakingScreen, RunSignals } from './prompt-flow';
import type { RunJournalStore, RunTerminalCounts } from './run-journal';
import { accumulateRunAggregates, withLinePlace, withRestart, withTurnStart, workingTitleFromPrompt } from './prompt-flow';
import { promptEnvelope } from './prompt-envelope';
import { declaredTile } from './tile-identity';
import { listVersions } from './history-logic';
import { bundleDefinesApp } from './bundle-validity';
import { COPY } from './copy';
import { log } from '../logging';
import { CHANNELS } from '../logging/channels';
import { messageOf } from '../logging/message-of';

/**
 * Thrown by `deliverResult` when a delivered wire record's bundle fails `bundleDefinesApp` —
 * the install-time guard the stub-bundle incident calls for (never written to the store; the
 * previous version, if any, stays active). `LauncherRoot.tsx`'s generic catch maps this to
 * `COPY.failureEmptyBuild` through `errorReason`, the same failure screen a terminal `failure`
 * event reaches — a bad delivery is a failed generation, not a crash.
 */
export class EmptyBundleError extends Error {
  constructor() {
    super(COPY.failureEmptyBuild);
    this.name = 'EmptyBundleError';
  }
}

/** A fresh, sufficiently-unique launcher id for a brand-new install. Not a security-sensitive
 *  value (only used as a local index/store key), so a timestamp+random string is enough — no new
 *  dependency, mirrors `StoreAccess.fork`'s own cheap id construction in spirit. */
export function freshAppId(): string {
  return `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Maps a `result` event's wire app record into the host-held `AppRecord` `install`/`update`
 *  expect (design D5 "record: <mapped from wire>"). The wire's `manifest`/`schema` only need to
 *  round-trip on the wire (`ManifestShape`/`SchemaShape` are generic records) — they are
 *  structurally the same shapes `AppManifest`/`SchemaArtifact` describe, matching every fixture
 *  `APP_RECORDS` already ships. `schemaArtifact` is omitted entirely when the wire schema has no keys, the same
 *  "only when the app actually declares storage" convention every other record in
 *  `app-records.ts` follows. */
export function mapWireRecord(appId: string, wire: WireAppRecord): AppRecord {
  const hasSchema = Object.keys(wire.schema).length > 0;
  return {
    appId,
    name: wire.name,
    manifest: wire.manifest as unknown as AppManifest,
    ...(hasSchema ? { schemaArtifact: wire.schema as unknown as SchemaArtifact } : {}),
  };
}

/** What an attempt needs to know about itself before the request goes out. */
export interface AttemptStart {
  /** Present when the attempt changes an installed app, or a copy of one, rather than making an app. */
  change?: Change;
  /** The user's VERBATIM prompt (never the rewritten one) — what the record persists. */
  text: string;
  /** The name on the plan of a new app. A change has none: its app is already named. */
  name?: string;
  /** Reuse an already-allocated id instead of deciding one: Retry on a `failed`/`interrupted`
   *  record, which by spec starts a new generation under the SAME launcher id. */
  reuseId?: string;
}

/**
 * Decide the launcher id this attempt will write to and persist its `building` record — both
 * BEFORE any generation request is sent (`pending-builds` "A pending-build record is created at
 * generation start"). Returns the id, which delivery must reuse unchanged. An id whose attempt is
 * still running is refused (`AttemptInFlight`, thrown by the store before anything is written).
 *
 * "Allocate the id for the attempt" means DECIDE the id this attempt writes to, not mint a fresh
 * one: a rebuild's id is the app it rebuilds, and a retry's is the record it retries. Only a new
 * app has no id yet, and a copy the change is asked for on is one: its tile is named as the app it
 * is a copy of, which is the name the copy takes.
 */
export function startPendingBuild(pending: PendingBuildStore, start: AttemptStart): string {
  const { change } = start;
  const { copy } = change?.base ?? {};
  const rebuilds = copy === undefined ? change?.app.id : undefined;
  const id = start.reuseId ?? rebuilds ?? freshAppId();
  pending.create({
    id,
    prompt: start.text,
    workingTitle: change && copy ? change.app.name : workingTitleFromPrompt(start.text),
    proposedName: change ? undefined : start.name,
    editingAppId: rebuilds,
    baseVersionId: change?.base.versionId,
    ...(change && copy ? { copyOf: { id: change.app.id, data: copy } } : {}),
  });
  return id;
}

/**
 * Fold ONE stream event into the attempt's journal AND its in-memory run signals — the whole of
 * what the shell's stream loop does with an event beyond its own screen state
 * (`generation-run-journal` spec; design D3/D6; build-liveness B1/B4). Lives here rather than in
 * the shell for the same reason the delivery ordering does: `LauncherRoot.tsx` cannot be imported
 * under Node, and the write CADENCE is the property worth watching — a `stage` event journals
 * immediately, `token`/`thinking` go through `appendAggregate`, which throttles internally, and
 * every other event writes nothing at all.
 *
 * `at` is the arrival time (the caller's single clock reading for the event). Returns the signals
 * the next event should be folded into. `lastProgressAt` moves for EVERY event this function sees
 * (beta-2-spec-fixes D2: every `GenerationEvent` is progress) — a `diagnostic`/`usage`/terminal
 * event still proves the make is moving even though it journals nothing and moves no counter, so
 * this never returns the exact same object by reference the way the pre-liveness version did.
 * (The keepalive COMMENT frame is not progress and never reaches this function: it is not a
 * `GenerationEvent`, and the SSE parser drops it, `generation-client.ts#framesIn`.)
 *
 * The token's and thinking delta's TEXT are never carried out of here: `accumulateRunAggregates`
 * counts them and discards the text, which is what keeps the counters inside the no-internals
 * rule.
 */
export function journalStreamEvent(
  journal: RunJournalStore,
  launcherId: string,
  prior: RunSignals,
  event: GenerationEvent,
  at: number,
): RunSignals {
  // Any event first settles the build's place in line: the clock starts over when its turn comes.
  const signals = withLinePlace(prior, event, at);
  if (event.type === 'stage') {
    // ONE entry per stage, on its `start` edge only. The wire emits both edges (`status:
    // 'start'|'done'`), so journaling every stage event would double the timeline's spine and give
    // each stage a second, bogus duration measured across the gap to the next stage. `start` is
    // also the edge the shell's own repair tally counts, so the timeline's repair-attempt count and
    // the failure screen's can never disagree. A `done` edge is still PROGRESS — it moves the
    // progress clock, it just writes nothing.
    // A `start` edge also begins the model turn a later `restart` returns to (beta-1 D10).
    if (event.status === 'start') {
      journal.appendStage(launcherId, event.stage);
      return { ...withTurnStart(signals), lastProgressAt: at };
    }
    return { ...signals, lastProgressAt: at };
  }
  if (event.type === 'restart') {
    // The turn's tokens are void: its counts go back to where it began. No journal entry — the
    // build carries on as the same build, with nothing to add to its history.
    return withRestart(signals, at);
  }
  if (event.type === 'token') {
    const aggregates = accumulateRunAggregates(signals.aggregates, event);
    journal.appendAggregate(launcherId, aggregates);
    return { ...signals, aggregates, lastTokenAt: at, lastProgressAt: at };
  }
  if (event.type === 'thinking') {
    // Same throttle, same entry kind as a token's — the journal's aggregate entry carries
    // `thinkingChars` ALONGSIDE `chars`/`tokens` (build-liveness B4), never a second entry kind.
    const aggregates = accumulateRunAggregates(signals.aggregates, event);
    journal.appendAggregate(launcherId, aggregates);
    return { ...signals, aggregates, lastThinkingAt: at, lastProgressAt: at };
  }
  // `queued` (the build waiting its turn, beta-1 D8), `diagnostic`, `usage`, and the terminal
  // events (handled by the caller, not here) still count as progress — the make has plainly moved
  // if the server just sent one of these — but none of them writes a journal entry or moves a
  // counter.
  return { ...signals, lastProgressAt: at };
}

/**
 * D5's delivery routing: a brand-new install (no `change`), or a change landed where the version it
 * was made from says (`landChange`). The ONLY two `StoreAccess` calls a `result` event may produce
 * (spec "Delivery only through StoreAccess").
 *
 * `text` is the user's VERBATIM prompt (not the rewritten one) and `summary` the run's summary
 * when it produced one — together the `{v:2, text, summary?}` envelope the snapshot tracks.
 */
export interface DeliverSpec {
  access: StoreAccess;
  /** The launcher id allocated at generation START (D3). A new install is written under THIS id;
   *  delivery never mints one of its own, and so is a copy the change was asked for on. */
  appId: string;
  change?: Change;
  /** What the change's request said is stored and declared (`PendingBuildRecord.knownSchema`). */
  knownSchema?: AppliedSchema;
  text: string;
  /** The name a new app has been shown under since its plan (`PendingBuildRecord.proposedName`): it is
   *  installed under it, whatever name the record came back with. */
  name?: string;
  wire: WireAppRecord;
  summary?: RunSummary;
}

export async function deliverResult(spec: DeliverSpec): Promise<InstalledApp> {
  const { access, change, wire } = spec;
  // The install-time guard (the stub-bundle incident): refuse BEFORE either `access.install` or
  // `access.landChange` runs, while the previous good version (if any) is still the active one. A
  // mount-time failure can only show a broken app; this one leaves the grid exactly as it was.
  if (!bundleDefinesApp(wire.bundle)) {
    log.error(CHANNELS.gen, 'delivered bundle defines no app, refusing to store it', {
      bundleLength: wire.bundle.length,
    });
    throw new EmptyBundleError();
  }
  const prompt = promptEnvelope(spec.text, spec.summary);

  if (!change) {
    // The tile comes from the wire's declaration; `install` assigns the tint against the apps
    // installed at the moment it writes.
    const record = mapWireRecord(spec.appId, wire);
    const name = spec.name ?? record.name;
    const tile = { kind: 'assign', declared: declaredTile(wire.manifest, spec.appId, name) } as const;
    return access.install({ id: spec.appId, name, record, bundleSource: wire.bundle, source: wire.source, prompt, example: false, tile });
  }

  // The tile (tint, glyph, override) needs nothing here: `landChange` carries it forward from the
  // index, and writes down the tile a record from before tints was showing.
  const record = mapWireRecord(change.app.record.appId, wire);
  return access.landChange(change, { record, bundleSource: wire.bundle, source: wire.source, prompt, knownSchema: spec.knownSchema }, spec.appId);
}

/**
 * Deliver a terminal `result` and settle the attempt's record. THE ORDER IS THE POINT (design D5):
 * `deliverResult` runs store-first/index-second exactly as before, and the pending record is
 * deleted only once that has RESOLVED. Deleting first — or racing the two — would turn a process
 * death mid-delivery into a silently lost attempt instead of an `interrupted` ghost the user can
 * see and retry.
 */
export async function deliverAndSettle(pending: PendingBuildStore, spec: DeliverSpec): Promise<InstalledApp> {
  const delivered = await deliverResult(spec);
  pending.delete(spec.appId);
  return delivered;
}

/**
 * At launch, before any attempt is demoted or shown: settle the attempts that had already delivered
 * when Whim closed. `deliverAndSettle` lands the app and only then deletes the record, so a death
 * between the two leaves both under one id, and the tile would read Stopped over a finished app, or
 * "Change didn't work" over a change that is there (and a Try again would make it a second time).
 * What landed stands, the run's journal becomes its app's last-run report and the record goes. One
 * that cannot be settled keeps its record for the next launch and does not stop the others.
 */
export async function settleDeliveredAttempts(pending: PendingBuildStore, journal: RunJournalStore, index: AppIndex, access: StoreAccess): Promise<void> {
  for (const record of pending.list()) {
    const { id } = record;
    try {
      if (!(await hasLanded(record, index, access))) continue;
      journal.moveToLastRun(id, id);
      pending.delete(id);
    } catch (e) {
      log.warn(CHANNELS.gen, 'delivered attempt record could not be settled at launch', { pendingId: id, detail: messageOf(e) });
    }
  }
}

/** Whether an attempt's delivery is in place. A new app's id, or a copy's, is minted for its attempt, so
 *  an installed app under it is that delivery. A change is on its app's own line: made from the
 *  newest version, and the one change of its app at a time, so it landed exactly when a version
 *  follows the one it was made from. A change that names no version (an older build's) can't tell. */
async function hasLanded({ id, editingAppId, baseVersionId }: PendingBuildRecord, index: AppIndex, access: StoreAccess): Promise<boolean> {
  if (editingAppId == null) return index.has(id);
  const app = index.get(editingAppId);
  if (app == null || baseVersionId == null) return false;
  return (await listVersions(access, app)).findIndex((version) => version.id === baseVersionId) > 0;
}

/** Delivery can outlive the attempt that started it. Keep the pending mutation at this awaited
 * boundary so a same-ID retry can supersede an older delivery without losing its own record.
 * The delivery stands even when storage refuses to remove the record: a delivered app is never
 * turned into a failed attempt, and the caller purges what is left. */
export async function deliverAndSettleIfOwned(
  pending: PendingBuildStore,
  spec: DeliverSpec,
  ownsAttempt: () => boolean,
): Promise<InstalledApp | undefined> {
  const delivered = await deliverResult(spec);
  if (!ownsAttempt()) return undefined;
  try {
    pending.delete(spec.appId);
  } catch (error) {
    log.warn(CHANNELS.gen, 'delivered attempt record could not be removed', {
      thrown: error instanceof Error ? 'error' : 'non-error',
    });
  }
  return delivered;
}

/** The one separator packing the failure screen's hint rows into the record's single
 *  `diagnostics` string and back. Hints are one-line product sentences, so a newline is a
 *  separator no hint can contain. */
const HINT_SEPARATOR = '\n';

/** The failure payload persisted on the record: the same plain-English `reason` the screen shows
 *  plus its HINT-ONLY rows — never a `Diagnostic`'s `kind`/`symbol`/`message`, since the record is
 *  read straight back into that same screen. No hints at all writes no field, so "none" and
 *  "absent" stay the same state they are on the wire; no `remedy` (rewording may help) likewise. */
export function pendingFailure(
  reason: string,
  diagnostics: readonly { hint: string }[],
  remedy?: PendingFailureRemedy,
): PendingBuildFailure {
  const hints = diagnostics.map((d) => d.hint).filter((hint) => hint.length > 0);
  return {
    reason,
    ...(hints.length > 0 ? { diagnostics: hints.join(HINT_SEPARATOR) } : {}),
    ...(remedy ? { remedy } : {}),
  };
}

/** The failure screen's hint rows rebuilt from a persisted payload — the inverse of
 *  `pendingFailure`. An absent payload (every `interrupted` record has none) is no rows, never an
 *  invented one. */
export function hydratedDiagnostics(failure: PendingBuildFailure | undefined): { hint: string }[] {
  if (!failure?.diagnostics) return [];
  return failure.diagnostics
    .split(HINT_SEPARATOR)
    .filter((hint) => hint.length > 0)
    .map((hint) => ({ hint }));
}

/** A terminal `failure` event, or a stream that ended/threw with no terminal event: the record
 *  moves to `failed` carrying the payload and STAYS on the grid (`pending-builds` "Terminal
 *  failure or a stream error sets the record to failed with a persisted payload"). Never deletes. */
export function failPendingBuild(
  pending: PendingBuildStore,
  id: string,
  reason: string,
  diagnostics: readonly { hint: string }[],
  remedy?: PendingFailureRemedy,
): void {
  pending.setFailed(id, pendingFailure(reason, diagnostics, remedy));
}

/** Whether a record an `update` fallback ended still needs that update: this build is at or below
 *  the protocol level it ended on. Its Failure page then reads "needs a newer Whim"; once the build
 *  is past that level it reads as any other failure, with Try again. */
export function stillNeedsUpdate(rec: PendingBuildRecord, protocolLevel: number): boolean {
  const remedy = rec.failure?.remedy;
  return remedy?.kind === 'update' && protocolLevel <= remedy.protocolLevel;
}

/**
 * A refused `generateApp` call's three-way split (`pending-builds` "A pending-build record is
 * deleted on delivery, cancel, or dismiss, or when the server refuses a fresh plan-started
 * attempt"; design D10), decided by whether this was a Retry and whether the user has already
 * left the build screen (`ctl.detached`): a fresh attempt refused while its own build screen is
 * still showing is dropped — deleted exactly as a cancel deletes it, since no generation took
 * place. A detached attempt, or ANY Retry, settles `failed` instead, so the ghost tile explains
 * itself. Pure so the decision is watchable without `LauncherRoot.tsx`'s stream loop around it.
 */
export type RefusedGenerateOutcome = 'drop' | 'settle';

export function refusedGenerateOutcome(isRetry: boolean, detached: boolean): RefusedGenerateOutcome {
  return !isRetry && !detached ? 'drop' : 'settle';
}

/**
 * The refusal settlement itself, for the outcome `refusedGenerateOutcome` decided: `'drop'`
 * deletes the record and its journal exactly as a cancel does (no generation took place); `'settle'`
 * writes the journal's terminal entry and persists the record `failed` with the refusal's hint as
 * its reason (and `remedy`, when rewording can't get past the refusal), the same shape
 * `failPendingBuild` gives any other stream failure. Pure over
 * `pending`/`journal` — the caller (`LauncherRoot.tsx#handleGenerateRefusal`) still owns releasing
 * its own `liveRef` and refreshing the grid, neither of which this module can see.
 */
export function settleRefusedGenerate(
  pending: PendingBuildStore,
  journal: RunJournalStore,
  id: string,
  outcome: RefusedGenerateOutcome,
  hint: string,
  counts: RunTerminalCounts,
  remedy?: PendingFailureRemedy,
): void {
  if (outcome === 'drop') {
    dropPendingBuild(pending, id);
    journal.delete(id);
    return;
  }
  journal.appendTerminal(id, { failure: { reason: hint, diagnostics: [] }, ...counts });
  failPendingBuild(pending, id, hint, [], remedy);
}

/** The ONE deletion path a user can trigger: cancelling an in-flight attempt and dismissing a
 *  `failed`/`interrupted` record are the same transition — the attempt leaves no trace on the
 *  grid. Successful delivery deletes through `deliverAndSettle` instead, because only there does
 *  the ordering matter. */
export function dropPendingBuild(pending: PendingBuildStore, id: string): void {
  pending.delete(id);
}

/**
 * The build screen a Retry opens. The record persists the user's own words, not the rewritten
 * prompt the original attempt approved (`handoff/pending-store.md`: `prompt` is verbatim), so the
 * stored prompt is both the text tracked into the delivered snapshot and the prompt generation
 * runs against, under the name its tile already has — there is nothing else on the record to honestly
 * build from. The clarify exchange is not replayed: its answers were never persisted either, and
 * inventing them would put words in the user's mouth.
 */
export function retryBuildScreen(rec: PendingBuildRecord, change?: Change): MakingScreen {
  return {
    kind: 'making',
    ...(change ? { editing: change.app, base: change.base } : {}),
    text: rec.prompt,
    ...(!change && rec.proposedName ? { name: rec.proposedName } : {}),
    rewritten: rec.prompt,
    answers: {},
    questions: [],
    stage: null,
    delivering: false,
  };
}
