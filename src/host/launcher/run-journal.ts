/**
 * run-journal — the bounded, persisted history of one generation attempt
 * (generation-observability design D1–D4; `generation-run-journal` spec, all requirements).
 *
 * A SIBLING MMKV key to the pending-build record, not a field on it (design D1): the record is
 * read/written whole on every lifecycle transition and the grid reads it on every render, so the
 * journal's much higher write cadence must not inflate that hot path. Same `KVBackend`, same
 * single-writer discipline as `PendingBuildStore` — only the `LauncherShell` instance driving the
 * generation stream ever appends.
 *
 * Three invariants this module OWNS rather than merely documents:
 *  - `stage` entries carry the WIRE stage vocabulary (`plan`/`generate`/`check`/`run`/`repair`),
 *    never the build screen's four display steps — the display mapping is a `BuildStep` concern.
 *  - an `aggregate` entry carries numeric counts only, never token text, and aggregates are
 *    CUMULATIVE running totals so any single entry renders in isolation.
 *  - a `terminal` entry's failure detail is re-projected here to `{ reason, diagnostics[].hint }`,
 *    so a caller that hands over a richer object cannot leak a diagnostic's `kind`/`symbol`/raw
 *    `message` into storage.
 *
 * Corrupt-record tolerance mirrors `PendingBuildStore`/`AppIndex`: an unreadable journal reads as
 * absent and is logged, never thrown.
 */

import type { KVBackend } from '../version-store/fs/kv-fs';
import type { Stage } from './prompt-flow';
import { log } from '../logging';
import { CHANNELS } from '../logging/channels';

/** Cumulative output counts observed so far in the attempt — never a per-tick delta (design D2).
 *  `thinkingChars` (build-liveness B1/B4) is OPTIONAL rather than required: absent and zero mean
 *  the same thing (the convention this module already uses for `schemaArtifact`/`diagnostics`/
 *  etc), which is what lets a journal written before this change — carrying only `chars`/`tokens`
 *  — still parse as "no thinking observed" instead of failing to read. A caller that never sees a
 *  `thinking` event simply never sets it. */
export interface RunAggregates {
  chars: number;
  tokens: number;
  thinkingChars?: number;
}

/** The only failure detail a journal may hold: the same fields the failure screen already permits
 *  (`reason`, each diagnostic's `hint`) — never a diagnostic's `kind`, `symbol` or raw `message`. */
export interface RunJournalFailure {
  reason: string;
  diagnostics?: readonly { hint: string }[];
}

export type RunJournalEntryKind = 'stage' | 'aggregate' | 'terminal';

/** One journal entry (design D2, additive-only discipline). `t` is epoch ms at append time. */
export interface RunJournalEntry {
  t: number;
  kind: RunJournalEntryKind;
  /** Present only on `kind: 'stage'`. */
  stage?: Stage;
  /** On `kind: 'aggregate'`, the counts that close the window this entry ends. On
   *  `kind: 'terminal'`, the END-OF-STREAM flush: the true final counts, which no aggregate entry
   *  can hold because the last window is never closed by another aggregate. */
  aggregates?: RunAggregates;
  /** Present only on `kind: 'terminal'`: how many `diagnostic` events the device OBSERVED on the
   *  stream — a count, never a diagnostic's content. */
  observedDiagnostics?: number;
  /** Present only on `kind: 'terminal'`, and only when the attempt ended in a failure. */
  failure?: RunJournalFailure;
  /** Present only on the `kind: 'terminal'` a retry leaves on the EARLIER run's journal
   *  (`appendCarriedEnding`): the ending is the retry's, everything before it is not. */
  carried?: true;
}

/** What the shell knows at the instant a stream ends and only it can supply: the running totals it
 *  folded in memory and how many `diagnostic` events went past. NUMBERS ONLY — the redaction rule
 *  is the same one aggregate entries live under, so nothing here can carry content. */
export interface RunTerminalCounts {
  aggregates: RunAggregates;
  observedDiagnostics: number;
}

export type RunJournal = readonly RunJournalEntry[];

/** Whether a terminal entry ends a retry that journaled nothing of its own, on the earlier run's
 *  journal. One without counts was written before `carried` was: only such an ending left them out. */
export function isCarriedEnding(entry: RunJournalEntry): boolean {
  return entry.kind === 'terminal' && (entry.carried === true || entry.aggregates == null);
}

/** The failure detail a terminal entry may hold: `reason` and each diagnostic's `hint`, nothing else. */
function failureDetail(failure: RunJournalFailure): RunJournalFailure {
  return {
    reason: failure.reason,
    ...(failure.diagnostics ? { diagnostics: failure.diagnostics.map((d) => ({ hint: d.hint })) } : {}),
  };
}

export const JOURNAL_KEY = (launcherId: string) => `journal:${launcherId}`;
export const LAST_RUN_KEY = (appId: string) => `lastrun:${appId}`;

/** At most one `aggregate` entry per this much wall time (design D3): a per-token write would
 *  thrash MMKV, and sub-5s precision has no product value in an after-the-fact timeline. */
export const AGGREGATE_THROTTLE_MS = 5_000;

/** ~200 entries (design D4). Exceeded only in the pathological all-`stage` case below. */
export const JOURNAL_ENTRY_CAP = 200;

export class RunJournalStore {
  /**
   * @param kv the same backend `PendingBuildStore` is constructed over.
   * @param now injectable clock — the aggregate throttle is wall-time based, so tests drive it
   *        instead of sleeping.
   */
  constructor(
    private readonly kv: KVBackend,
    private readonly now: () => number = Date.now,
  ) {}

  /** The timestamp of the newest `aggregate` entry this instance KNOWS an attempt's journal to
   *  hold — whether it wrote that entry or read it back off the journal. A positive cache in FRONT
   *  of `appendAggregate`'s throttle check, never a replacement for it: a hit skips the read, a
   *  miss falls through to deriving the answer from the journal exactly as before.
   *
   *  It exists because the throttle bounds WRITES by time but the check itself ran per event: one
   *  `getString` + a `JSON.parse` of the whole journal for every `token` AND every `thinking`
   *  delta. A reasoning model emits thousands of those a minute, and on the device that read is a
   *  native MMKV call feeding a Hermes `JSON.parse` — per-event work that has no business being
   *  proportional to anything.
   *
   *  It cannot loosen the throttle. Under the single-writer discipline this store already requires,
   *  no one else appends to the same journal, so the remembered timestamp is never OLDER than the
   *  truth; and if it somehow were, the fall-through re-derives from the journal itself. */
  private readonly newestAggregateAt = new Map<string, number>();

  private read(key: string): RunJournalEntry[] | null {
    const raw = this.kv.getString(key);
    if (!raw) return null;
    try {
      const v = JSON.parse(raw);
      return Array.isArray(v) ? (v as RunJournalEntry[]) : null;
    } catch (e) {
      // Tolerated (an unreadable journal reads as "no journal"), never silent — same idiom as
      // PendingBuildStore.get. A journal is diagnostic history; losing it must never crash a run.
      log.warn(CHANNELS.app, 'stored run journal is unreadable', {
        key,
        detail: e instanceof Error ? e.message : String(e),
      });
      return null;
    }
  }

  private write(key: string, entries: RunJournalEntry[]): void {
    this.kv.set(key, JSON.stringify(entries));
  }

  /**
   * Append with the cap applied (design D4): when the journal is already at the cap, the OLDEST
   * `aggregate` entry is evicted to make room. `stage` and `terminal` entries are never evicted —
   * so a journal made entirely of them grows one past the cap per append rather than losing the
   * history the timeline actually needs (`generation-run-journal` spec, "Stage and terminal
   * entries survive eviction"). The overshoot stays bounded: the moment one aggregate is present,
   * every later aggregate append evicts it again.
   */
  private appendEntry(launcherId: string, entry: RunJournalEntry): void {
    const entries = this.read(JOURNAL_KEY(launcherId)) ?? [];
    while (entries.length >= JOURNAL_ENTRY_CAP) {
      const oldestAggregate = entries.findIndex((e) => e.kind === 'aggregate');
      if (oldestAggregate < 0) break;
      entries.splice(oldestAggregate, 1);
    }
    entries.push(entry);
    this.write(JOURNAL_KEY(launcherId), entries);
  }

  /** Create an empty journal for an attempt, at the same moment its pending-build record is
   *  created. Re-creating an id discards whatever was there — an attempt starts with no history. */
  create(launcherId: string): void {
    // A re-created journal has no aggregate entries, so anything remembered about the previous
    // attempt under this id would throttle the new one against a window it never lived in.
    this.newestAggregateAt.delete(launcherId);
    this.write(JOURNAL_KEY(launcherId), []);
  }

  /** The attempt's journal, or `null` when there is none (or it is unreadable). */
  get(launcherId: string): RunJournal | null {
    return this.read(JOURNAL_KEY(launcherId));
  }

  /** Whether anything is stored as the attempt's journal, readable or not (`get` reads an unreadable
   *  one as absent): what a deletion reads back. */
  has(launcherId: string): boolean {
    return this.kv.getString(JOURNAL_KEY(launcherId)) != null;
  }

  /** A successful attempt's retained report for an app, or `null`. */
  getLastRun(appId: string): RunJournal | null {
    return this.read(LAST_RUN_KEY(appId));
  }

  /** Every stage transition is journaled the instant it arrives, unthrottled — they are rare and
   *  they are what the timeline is made of. `stage` is the wire name, never a display step. */
  appendStage(launcherId: string, stage: Stage): void {
    this.appendEntry(launcherId, { t: this.now(), kind: 'stage', stage });
  }

  /**
   * Record cumulative output counts, throttled to at most one entry per `AGGREGATE_THROTTLE_MS`
   * (design D3), so the entry count is bounded by elapsed time / ~5s and never by the number of
   * `token` events.
   *
   * WINDOW SEMANTICS, because a doubled reading of them is what makes a growth figure wrong: an
   * entry CLOSES the window that ended at its own timestamp, carrying the LATEST cumulative counts
   * observed up to that instant. Every arrival inside a window is coalesced into the entry that
   * closes it — none is lost, and none is reported as a per-tick delta.
   *
   * The one window an aggregate entry can never close is the LAST one: the stream ends inside it,
   * with no later arrival to write the closing entry. That window is closed by `appendTerminal`'s
   * own `aggregates` flush, which is why a caller must pass the final counts there — without it a
   * 12s stream would persist the figure it had at 10s and silently under-report the rest.
   *
   * The throttle is derived from the journal's own newest `aggregate` entry rather than from
   * instance state, so it survives a store re-instantiation mid-attempt.
   */
  appendAggregate(launcherId: string, aggregates: RunAggregates): void {
    const at = this.now();
    // Inside a window this instance already knows about, the answer is "no" without reading
    // anything (see `newestAggregateAt`) — the hot path for a `thinking`-heavy stream.
    const known = this.newestAggregateAt.get(launcherId);
    if (known !== undefined && at - known < AGGREGATE_THROTTLE_MS) return;

    const entries = this.read(JOURNAL_KEY(launcherId)) ?? [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.kind !== 'aggregate') continue;
      this.newestAggregateAt.set(launcherId, e.t);
      if (at - e.t < AGGREGATE_THROTTLE_MS) return;
      break;
    }
    const thinkingChars = aggregates.thinkingChars ?? 0;
    this.newestAggregateAt.set(launcherId, at);
    this.appendEntry(launcherId, {
      t: at,
      kind: 'aggregate',
      aggregates: { chars: aggregates.chars, tokens: aggregates.tokens, ...(thinkingChars > 0 ? { thinkingChars } : {}) },
    });
  }

  /**
   * The attempt ended — on a `result`, a `failure`, or a stream error with no terminal event.
   * ALWAYS written immediately, bypassing the aggregate throttle: it is the one entry a consumer
   * cannot afford to miss. Failure detail is re-projected to `reason` + diagnostic `hint`s, which
   * is what keeps a richer caller-side object from reaching storage.
   *
   * It is also the stream's END-OF-STREAM FLUSH (see `appendAggregate`): `aggregates` closes the
   * final, otherwise-unclosed throttle window with the true final counts, and `observedDiagnostics`
   * records how many `diagnostic` events went past. All three figures are re-projected field by
   * field AND coerced to numbers here, for the same reason the failure detail is re-projected — a
   * caller cannot widen what reaches storage, and no field is trusted more than its siblings.
   *
   * The counts are required: an ending without them is another run's (`appendCarriedEnding`), and
   * its repair tries read as none.
   */
  appendTerminal(launcherId: string, terminal: { failure?: RunJournalFailure } & RunTerminalCounts): void {
    const { failure, aggregates } = terminal;
    const thinkingChars = Number(aggregates.thinkingChars ?? 0);
    this.appendEntry(launcherId, {
      t: this.now(),
      kind: 'terminal',
      aggregates: {
        chars: Number(aggregates.chars),
        tokens: Number(aggregates.tokens),
        ...(thinkingChars > 0 ? { thinkingChars } : {}),
      },
      observedDiagnostics: Number(terminal.observedDiagnostics),
      ...(failure ? { failure: failureDetail(failure) } : {}),
    });
  }

  /** End the EARLIER run's journal with the failure of a retry that journaled nothing of its own (its
   *  request never reached the server, or was refused). Written like any ending, but marked and
   *  without counts, since the run on the journal is not the one that ended. */
  appendCarriedEnding(launcherId: string, failure: RunJournalFailure): void {
    this.appendEntry(launcherId, { t: this.now(), kind: 'terminal', carried: true, failure: failureDetail(failure) });
  }

  /**
   * Success path (design D5): move the attempt's journal to the app's retained last-run report,
   * overwriting any prior report for that app, and drop the source key. A missing/unreadable
   * source journal writes NOTHING — a rebuild that lost its journal must not overwrite the
   * previous run's report with an empty one, and must not fabricate a report either.
   */
  moveToLastRun(launcherId: string, appId: string): void {
    const entries = this.read(JOURNAL_KEY(launcherId));
    if (entries) this.write(LAST_RUN_KEY(appId), entries);
    this.newestAggregateAt.delete(launcherId);
    this.kv.delete(JOURNAL_KEY(launcherId));
  }

  /** Drop an attempt's journal (dismissing its ghost). A no-op if it was never there. */
  delete(launcherId: string): void {
    this.newestAggregateAt.delete(launcherId);
    this.kv.delete(JOURNAL_KEY(launcherId));
  }

  /** Drop an app's retained last-run report, in the SAME operation that deletes the app itself —
   *  the same discipline "dismissing a ghost deletes its journal" imposes on the attempt key.
   *  Without it a `lastrun:<appId>` outlives the app it describes and is never reclaimed, since
   *  nothing else ever revisits that id. A no-op when there was no report. */
  deleteLastRun(appId: string): void {
    this.kv.delete(LAST_RUN_KEY(appId));
  }
}
