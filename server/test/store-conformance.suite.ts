/**
 * The server-store conformance suite (durable-server-stores D5; specs/server-storage-backends
 * "Every backend honours the same store contracts", "Admission is atomic on every backend",
 * "Retention purges run identically on every backend").
 *
 * `STORE_CONFORMANCE_CASES` is the contract every backend's `UsageStore`, `UsageRecordKeeping`,
 * `ReportStore`, `ReportRecordKeeping` and `WaitlistStore` must honour. `runStoreConformance` runs
 * them against one `StoreBackendFactory`: each case gets freshly opened, empty stores, runs under
 * a ref'd timeout, and is closed after. `npm run server:test` runs it against the in-memory and
 * SQLite backends; the Firestore entry (`server/test/firestore.run.mjs`) runs the same cases
 * against the emulator. Cases assert observable behaviour only, never a backend's mechanism.
 */
import nodeAssert from 'node:assert';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inspect } from 'node:util';
import { check, eq, section } from './harness';
import { loadServerConfig } from '../src/config';
import { openStores, type OpenedStores, type StoreConfig } from '../src/stores';
import { InMemoryUsageStore, NodeSqliteUsageStore, policyCheckRowId, type AdmitParams, type AdmitResult, type FailureReason, type LedgerRow, type UsageRecordKeeping, type UsageStore } from '../src/usage-store';
import { firestoreKey } from '../src/firestore/usage-store';
import { InMemoryReportStore, type InsertReportParams } from '../src/reports/store';
import {
  InMemoryWaitlistStore,
  NodeSqliteWaitlistStore,
  WAITLIST_FINGERPRINT_KEY_MIN_LENGTH,
  WAITLIST_FINGERPRINT_RETENTION_DAYS,
  WAITLIST_RETENTION_DAYS,
  WAITLIST_SUPPRESSED_TABLE,
  WRITTEN_REQUEST_NOTICE_ID,
  readWaitlistFile,
  waitlistFingerprint,
  type WaitlistPlatform,
  type WaitlistRow,
  type WaitlistSignup,
  type WaitlistStore,
} from '../src/waitlist/store';
import { LEGACY_ROWS, LEGACY_SIGNUPS, createLegacySqliteSchema, legacySqliteUpsert, readdOptOutColumn, type LegacySignup } from './waitlist-legacy-fixtures';

/** The clock a case drives. The usage store reads it (through the factory) for `credit`'s day. */
export interface ConformanceClock {
  now: number;
}

/** One opened backend's waitlist storage, reached beneath the store: how the waitlist cases write
 *  what the opt-out-model code wrote, and see everything the backend keeps. */
export interface WaitlistBackdoor {
  /** The key the opened waitlist store fingerprints with. */
  readonly fingerprintKey: string;
  /** Runs the opt-out-model code's `upsert` for each signup, in order, against this backend's storage
   *  (`waitlist-legacy-fixtures.ts`), with no opt-in-model code in between. */
  legacyUpsert(signups: readonly LegacySignup[]): Promise<void>;
  /** Every stored waitlist record, rows and fingerprints with their ids, as text. */
  dump(): Promise<string>;
}

/** One backend, opened for one case. */
export interface OpenedBackend {
  readonly stores: OpenedStores;
  readonly waitlist: WaitlistBackdoor;
}

/** Opens one backend's stores for one case. */
export interface StoreBackendFactory {
  /** Prefixes every case name in the report, e.g. `sqlite`. */
  readonly label: string;
  /** Fresh stores holding no record any earlier `open` wrote. `now` is the usage store's injected
   *  clock (`UsageStoreOptions.now`). */
  open(now: () => number): Promise<OpenedBackend>;
}

export interface StoreConformanceCase {
  readonly name: string;
  /** Rejects (an `AssertionError` or a store error) when the backend breaks the contract. */
  run(stores: OpenedStores, clock: ConformanceClock, waitlist: WaitlistBackdoor): Promise<void>;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Noon UTC, so `retryAfterSec` on this day is exactly 12 hours. */
const T0 = Date.UTC(2026, 9, 7, 12, 0, 0);
const NEXT_MIDNIGHT = Date.UTC(2026, 9, 8);
/** A case's ceiling, which only bounds a hang. The slowest Firestore case (the admission race) took
 *  7 s against the emulator idle and 12 s at background QoS beside a busy CPU, close to the old
 *  20 s; the in-memory and SQLite cases take milliseconds (#144). */
const CASE_TIMEOUT_MS = 120_000;

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function admitParams(requestId: string, deviceId: string, extra: Partial<AdmitParams> = {}): AdmitParams {
  return { requestId, deviceId, kind: 'generate', now: T0, deviceLimit: 100, ...extra };
}

function admittedCount(results: readonly AdmitResult[]): number {
  return results.filter((result) => result.ok).length;
}

async function ledgerRow(stores: OpenedStores, deviceId: string, id: string): Promise<LedgerRow> {
  const row = (await stores.usage.deviceRecords(deviceId)).ledger.find((r) => r.id === id);
  nodeAssert.ok(row, `ledger row ${id} of ${deviceId} exists`);
  return row;
}

async function ledgerIds(stores: OpenedStores, deviceId: string): Promise<string[]> {
  return (await stores.usage.deviceRecords(deviceId)).ledger.map((row) => row.id);
}

function report(deviceId: string, now: number, extra: Partial<InsertReportParams> = {}): InsertReportParams {
  return { deviceId, reason: 'broken', now, ...extra };
}

/** A signup with the news box ticked, or not (`updatesOptIn`: only a withdrawal writes then). */
function signup(email: string, platform: WaitlistPlatform, now: number, updatesOptIn = true): WaitlistSignup {
  return { email, platform, updatesOptIn, noticeId: 'notice-1', now };
}

const admissionLimits: StoreConformanceCase = {
  name: 'admission checks the device limit, then the global limit, per kind and UTC day',
  async run(stores) {
    const { usage } = stores;
    const limits = { deviceLimit: 2, globalLimit: 3 };
    const twelveHours = 12 * 3600;
    nodeAssert.deepStrictEqual(await usage.admit(admitParams('a1', 'dev-a', limits)), { ok: true, requestId: 'a1' });
    nodeAssert.deepStrictEqual(await usage.admit(admitParams('a2', 'dev-a', limits)), { ok: true, requestId: 'a2' });
    nodeAssert.deepStrictEqual(await usage.admit(admitParams('a3', 'dev-a', limits)), { ok: false, reason: 'device', retryAfterSec: twelveHours });
    nodeAssert.deepStrictEqual(await usage.admit(admitParams('b1', 'dev-b', limits)), { ok: true, requestId: 'b1' });
    nodeAssert.deepStrictEqual(await usage.admit(admitParams('b2', 'dev-b', limits)), { ok: false, reason: 'global', retryAfterSec: twelveHours });
    nodeAssert.deepStrictEqual(await usage.admit(admitParams('a4', 'dev-a', limits)), { ok: false, reason: 'device', retryAfterSec: twelveHours }, 'over both limits refuses as device');
    nodeAssert.deepStrictEqual(await ledgerIds(stores, 'dev-a'), ['a1', 'a2'], 'a refusal records nothing');

    const query = { deviceId: 'dev-c', kind: 'generate' as const, now: T0, deviceLimit: 2 };
    nodeAssert.deepStrictEqual(await usage.unitAvailable({ ...query, globalLimit: 3 }), { ok: false, reason: 'global', retryAfterSec: twelveHours });
    nodeAssert.deepStrictEqual(await usage.unitAvailable({ ...query, globalLimit: 4 }), { ok: true });
    nodeAssert.deepStrictEqual(await usage.unitAvailable({ ...query, deviceId: 'dev-a', globalLimit: 4 }), { ok: false, reason: 'device', retryAfterSec: twelveHours });
    // unitAvailable wrote nothing: a global limit of 4 still has exactly one unit.
    nodeAssert.deepStrictEqual(await usage.admit(admitParams('c1', 'dev-c', { ...limits, globalLimit: 4 })), { ok: true, requestId: 'c1' });
    nodeAssert.strictEqual((await usage.admit(admitParams('c2', 'dev-c', { ...limits, globalLimit: 4 }))).ok, false);

    // Each kind counts on its own; clarify and rewrite share one global ceiling through globalKinds.
    const unary = { deviceLimit: 5, globalLimit: 2, globalKinds: ['clarify', 'rewrite'] as const };
    nodeAssert.strictEqual((await usage.admit(admitParams('k1', 'dev-a', { ...unary, kind: 'clarify' }))).ok, true, 'generate units do not count toward clarify');
    nodeAssert.strictEqual((await usage.admit(admitParams('k2', 'dev-b', { ...unary, kind: 'rewrite' }))).ok, true);
    nodeAssert.deepStrictEqual(await usage.admit(admitParams('k3', 'dev-c', { ...unary, kind: 'clarify' })), { ok: false, reason: 'global', retryAfterSec: twelveHours });
    nodeAssert.strictEqual((await usage.admit(admitParams('k4', 'dev-c', { kind: 'clarify', deviceLimit: 5, globalLimit: 2 }))).ok, true, 'globalKinds defaults to the admitted kind alone');

    nodeAssert.deepStrictEqual(await usage.admit(admitParams('a5', 'dev-a', { ...limits, now: NEXT_MIDNIGHT - 200 })), { ok: false, reason: 'device', retryAfterSec: 1 }, 'retryAfterSec is at least 1');
    nodeAssert.deepStrictEqual(await usage.admit(admitParams('a6', 'dev-a', { ...limits, now: NEXT_MIDNIGHT })), { ok: true, requestId: 'a6' }, 'the next UTC day starts empty');
  },
};

const admissionRace: StoreConformanceCase = {
  name: 'concurrent admissions for the last unit admit exactly one',
  async run({ usage }) {
    const device = { deviceLimit: 3, globalLimit: 1000 };
    await usage.admit(admitParams('d1', 'dev-race', device));
    await usage.admit(admitParams('d2', 'dev-race', device));
    const deviceRace = await Promise.all(Array.from({ length: 10 }, (_, i) => usage.admit(admitParams(`dr${i}`, 'dev-race', device))));
    nodeAssert.strictEqual(admittedCount(deviceRace), 1, 'exactly one admission takes the last device unit');
    nodeAssert.ok(deviceRace.every((result) => result.ok || result.reason === 'device'), 'the others are refused as device');

    const global = { deviceLimit: 10, globalLimit: 5, kind: 'report' as const };
    for (let i = 0; i < 4; i++) await usage.admit(admitParams(`g${i}`, `dev-g${i}`, global));
    const globalRace = await Promise.all(Array.from({ length: 8 }, (_, i) => usage.admit(admitParams(`gr${i}`, `dev-gr${i}`, global))));
    nodeAssert.strictEqual(admittedCount(globalRace), 1, 'exactly one admission takes the last global unit');
    nodeAssert.ok(globalRace.every((result) => result.ok || result.reason === 'global'), 'the others are refused as global');
  },
};

const reusedRequestId: StoreConformanceCase = {
  name: 'a reused request id is rejected and consumes no unit',
  async run(stores) {
    const { usage } = stores;
    const device = { deviceLimit: 2 };
    nodeAssert.strictEqual((await usage.admit(admitParams('dup', 'dev-a', device))).ok, true);
    await nodeAssert.rejects(usage.admit(admitParams('dup', 'dev-a', device)));
    nodeAssert.strictEqual((await usage.admit(admitParams('other', 'dev-a', device))).ok, true, 'the rejected reuse left the second device unit free');
    nodeAssert.strictEqual((await usage.admit(admitParams('third', 'dev-a', device))).ok, false);
    nodeAssert.deepStrictEqual((await ledgerIds(stores, 'dev-a')).sort((a, b) => a.localeCompare(b)), ['dup', 'other']);

    const global = { deviceLimit: 10, globalLimit: 2, kind: 'rewrite' as const };
    nodeAssert.strictEqual((await usage.admit(admitParams('gdup', 'dev-x', global))).ok, true);
    await nodeAssert.rejects(usage.admit(admitParams('gdup', 'dev-y', global)));
    nodeAssert.strictEqual((await usage.admit(admitParams('gother', 'dev-z', global))).ok, true, 'the rejected reuse left the second global unit free');
    nodeAssert.deepStrictEqual(await usage.admit(admitParams('gthird', 'dev-w', global)), { ok: false, reason: 'global', retryAfterSec: 12 * 3600 });
    nodeAssert.deepStrictEqual(await ledgerIds(stores, 'dev-y'), [], 'the reuse wrote no row under the other device');
  },
};

const refundOnce: StoreConformanceCase = {
  name: 'a refund frees its unit exactly once',
  async run(stores) {
    const { usage } = stores;
    const device = { deviceLimit: 2 };
    await usage.admit(admitParams('r1', 'dev-a', device));
    await usage.admit(admitParams('r2', 'dev-a', device));
    await usage.refund('r1');
    await usage.refund('r1');
    await usage.refund('never-admitted');
    nodeAssert.strictEqual((await usage.admit(admitParams('r3', 'dev-a', device))).ok, true, 'the refund freed one device unit');
    nodeAssert.strictEqual((await usage.admit(admitParams('r4', 'dev-a', device))).ok, false, 'the second refund freed nothing more');
    nodeAssert.deepStrictEqual(
      (await usage.deviceRecords('dev-a')).ledger.map((row) => [row.id, row.refunded]).sort(([a], [b]) => String(a).localeCompare(String(b))),
      [['r1', true], ['r2', false], ['r3', false]],
    );

    const global = { deviceLimit: 10, globalLimit: 2, kind: 'clarify' as const };
    await usage.admit(admitParams('q1', 'dev-p', global));
    await usage.admit(admitParams('q2', 'dev-q', global));
    await usage.refund('q1');
    await usage.refund('q1');
    nodeAssert.strictEqual((await usage.admit(admitParams('q3', 'dev-r', global))).ok, true, 'the refund freed one global unit');
    nodeAssert.deepStrictEqual(await usage.admit(admitParams('q4', 'dev-s', global)), { ok: false, reason: 'global', retryAfterSec: 12 * 3600 });
  },
};

const settleFirstWins: StoreConformanceCase = {
  name: 'settlement keeps the first outcome and the admission UTC day',
  async run(stores) {
    const { usage } = stores;
    const admittedAt = NEXT_MIDNIGHT - 1000;
    await usage.admit(admitParams('s1', 'dev-a', { now: admittedAt, deviceLimit: 1 }));
    await usage.settle('s1', { outcome: 'failed', failureReason: 'model_failure', usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 }, now: NEXT_MIDNIGHT + 5000 });
    await usage.settle('s1', { outcome: 'delivered', usage: { promptTokens: 9, completionTokens: 9, totalTokens: 18 }, now: NEXT_MIDNIGHT + 9000 });
    const row = await ledgerRow(stores, 'dev-a', 's1');
    nodeAssert.deepStrictEqual(
      [row.utcDay, row.endedAt, row.outcome, row.failureReason, row.promptTokens, row.completionTokens],
      [utcDay(admittedAt), NEXT_MIDNIGHT + 5000, 'failed', 'model_failure', 1, 2],
    );
    const query = { deviceId: 'dev-a', kind: 'generate' as const, deviceLimit: 1 };
    nodeAssert.strictEqual((await usage.unitAvailable({ ...query, now: admittedAt })).ok, false, 'the unit still counts on its admission day');
    nodeAssert.strictEqual((await usage.unitAvailable({ ...query, now: NEXT_MIDNIGHT + 10_000 })).ok, true, 'and not on the day it settled');

    await usage.admit(admitParams('s2', 'dev-a'));
    await nodeAssert.rejects(usage.settle('s2', { outcome: 'failed', failureReason: 'free text' as FailureReason, now: T0 }));
    await nodeAssert.rejects(usage.settle('s2', { outcome: 'delivered', failureReason: 'model_failure', now: T0 }));
    const untouched = await ledgerRow(stores, 'dev-a', 's2');
    nodeAssert.deepStrictEqual([untouched.endedAt, untouched.outcome, untouched.failureReason], [null, null, null], 'a rejected settle writes nothing');
    await usage.settle('s2', { outcome: 'refused', failureReason: 'daily_limit', now: T0 + 1 });
    nodeAssert.deepStrictEqual([(await ledgerRow(stores, 'dev-a', 's2')).outcome, (await ledgerRow(stores, 'dev-a', 's2')).failureReason], ['refused', 'daily_limit']);
    await usage.settle('never-admitted', { outcome: 'ok', now: T0 });
  },
};

const costStates: StoreConformanceCase = {
  name: 'recordCost: pending accepts anything, unresolved only upgrades, resolved is final',
  async run(stores) {
    const { usage } = stores;
    const cost = async (id: string): Promise<[string, number | null, readonly string[] | null]> => {
      const row = await ledgerRow(stores, 'dev-a', id);
      return [row.costState, row.costUsd, row.generationIds];
    };
    await usage.admit(admitParams('c1', 'dev-a'));
    nodeAssert.deepStrictEqual(await cost('c1'), ['pending', null, null]);
    await usage.recordCost('c1', { state: 'pending', generationIds: ['g1', 'g2'] });
    nodeAssert.deepStrictEqual(await cost('c1'), ['pending', null, ['g1', 'g2']], 'pending registers ids');
    await usage.recordCost('c1', { state: 'unresolved' });
    nodeAssert.deepStrictEqual(await cost('c1'), ['unresolved', null, ['g1', 'g2']], 'pending to unresolved keeps the ids');
    await usage.recordCost('c1', { state: 'unresolved', costUsd: 5, generationIds: ['zz'] });
    nodeAssert.deepStrictEqual(await cost('c1'), ['unresolved', null, ['g1', 'g2']], 'unresolved to unresolved changes nothing');
    await usage.recordCost('c1', { state: 'resolved', costUsd: 0.25 });
    nodeAssert.deepStrictEqual(await cost('c1'), ['resolved', 0.25, null], 'unresolved upgrades to resolved and drops the ids');
    for (const state of ['resolved', 'unresolved', 'pending'] as const) {
      await usage.recordCost('c1', { state, costUsd: 9, generationIds: ['late'] });
    }
    nodeAssert.deepStrictEqual(await cost('c1'), ['resolved', 0.25, null], 'resolved is final');

    await usage.admit(admitParams('c2', 'dev-a'));
    await usage.recordCost('c2', { state: 'resolved', costUsd: 0.1, generationIds: ['x'] });
    nodeAssert.deepStrictEqual(await cost('c2'), ['resolved', 0.1, null], 'pending resolves directly');
    await usage.recordCost('never-admitted', { state: 'resolved', costUsd: 1 });
  },
};

const costSweepCandidates: StoreConformanceCase = {
  name: 'the cost sweep lists unresolved and stale pending rows with ids, oldest first',
  async run({ usage }) {
    const now = T0 + 10 * HOUR_MS;
    const row = async (id: string, startedAt: number, endedAt: number | undefined, state: 'pending' | 'unresolved' | 'resolved', ids?: string[]): Promise<void> => {
      await usage.admit(admitParams(id, 'dev-a', { now: startedAt }));
      if (endedAt !== undefined) await usage.settle(id, { outcome: 'delivered', now: endedAt });
      await usage.recordCost(id, { state, costUsd: state === 'resolved' ? 1 : undefined, generationIds: ids });
    };
    await row('late-unresolved', T0 + 5 * 60_000, T0 + 3 * HOUR_MS, 'unresolved', ['f']);
    await row('unresolved', T0, T0 + HOUR_MS, 'unresolved', ['a']);
    await row('stale-pending', T0 + 60_000, T0 + 2 * HOUR_MS, 'pending', ['b']);
    await row('fresh-pending', T0 + 2 * 60_000, now - 10 * 60_000, 'pending', ['c']);
    await row('no-ids', T0 + 3 * 60_000, T0 + HOUR_MS, 'unresolved');
    await row('too-old', T0 - 3 * DAY_MS, T0 - 3 * DAY_MS + HOUR_MS, 'unresolved', ['d']);
    await row('never-ended', T0 + 4 * 60_000, undefined, 'unresolved', ['e']);
    await row('resolved', T0 + 6 * 60_000, T0 + HOUR_MS, 'resolved', ['g']);
    const query = { now, stalePendingAfterMs: HOUR_MS, maxAgeMs: 2 * DAY_MS, limit: 10 };
    nodeAssert.deepStrictEqual(await usage.listUnresolvedCostRows(query), [
      { requestId: 'unresolved', generationIds: ['a'] },
      { requestId: 'stale-pending', generationIds: ['b'] },
      { requestId: 'late-unresolved', generationIds: ['f'] },
    ]);
    nodeAssert.deepStrictEqual((await usage.listUnresolvedCostRows({ ...query, limit: 2 })).map((c) => c.requestId), ['unresolved', 'stale-pending']);
  },
};

const summary: StoreConformanceCase = {
  name: 'summary counts, costs and failure reasons over the trailing UTC days',
  async run({ usage }) {
    const yesterday = T0 - DAY_MS;
    const admit = async (id: string, deviceId: string, now: number, kind: AdmitParams['kind'] = 'generate'): Promise<void> => {
      await usage.admit(admitParams(id, deviceId, { now, kind }));
    };
    await admit('y1', 'dev-c', yesterday);
    await usage.recordCost('y1', { state: 'resolved', costUsd: 1 });
    await admit('g1', 'dev-a', T0);
    await usage.recordCost('g1', { state: 'resolved', costUsd: 0.5 });
    await admit('g2', 'dev-b', T0);
    await usage.recordCost('g2', { state: 'resolved', costUsd: 0.25 });
    await admit('g3', 'dev-b', T0);
    await usage.settle('g3', { outcome: 'failed', failureReason: 'model_failure', now: T0 });
    await usage.recordCost('g3', { state: 'unresolved', generationIds: ['x'] });
    await admit('g4', 'dev-a', T0);
    await usage.refund('g4');
    await admit('c1', 'dev-a', T0, 'clarify');
    await usage.recordCost('c1', { state: 'resolved', costUsd: 0.125 });
    await admit('old', 'dev-d', T0 - 5 * DAY_MS);
    await usage.recordCost('old', { state: 'resolved', costUsd: 7 });

    nodeAssert.deepStrictEqual(await usage.summary({ days: 2, top: 2, now: T0 }), {
      days: [
        { utcDay: utcDay(yesterday), countByKind: { generate: 1 }, costUsdByKind: { generate: 1 } },
        { utcDay: utcDay(T0), countByKind: { generate: 3, clarify: 1 }, costUsdByKind: { generate: 0.75, clarify: 0.125 } },
      ],
      topDevicesByCost: [
        { deviceId: 'dev-c', costUsd: 1 },
        { deviceId: 'dev-a', costUsd: 0.625 },
      ],
      generationStats: { count: 5, meanCostUsd: 1.75 / 3, medianCostUsd: 0.5, p95CostUsd: 1, maxCostUsd: 1, unresolvedCount: 1 },
      failureReasonCounts: { model_failure: 1 },
    });
  },
};

const policyCheckRows: StoreConformanceCase = {
  name: 'a policy-check row admits, limits and purges as its own kind, and its cost joins its generation\'s',
  async run(stores) {
    const { usage } = stores;
    const twelveHours = 12 * 3600;
    const checkLimits = { kind: 'policy-check' as const, deviceLimit: 2, globalLimit: 3 };
    const checkId = (id: string): string => policyCheckRowId(id);
    nodeAssert.deepStrictEqual(await usage.admit(admitParams(checkId('p1'), 'dev-a', checkLimits)), { ok: true, requestId: checkId('p1') });
    nodeAssert.strictEqual((await usage.admit(admitParams(checkId('p2'), 'dev-a', checkLimits))).ok, true);
    nodeAssert.deepStrictEqual(await usage.admit(admitParams(checkId('p3'), 'dev-a', checkLimits)), { ok: false, reason: 'device', retryAfterSec: twelveHours });
    nodeAssert.strictEqual((await usage.admit(admitParams(checkId('p4'), 'dev-b', checkLimits))).ok, true);
    nodeAssert.deepStrictEqual(await usage.admit(admitParams(checkId('p5'), 'dev-c', checkLimits)), { ok: false, reason: 'global', retryAfterSec: twelveHours });
    nodeAssert.deepStrictEqual(
      await usage.unitAvailable({ deviceId: 'dev-a', kind: 'generate', now: T0, deviceLimit: 1, globalLimit: 1 }),
      { ok: true },
      'policy-check rows spend no generate unit',
    );

    // The request's own generate row sits beside its check row under the same prefix.
    nodeAssert.strictEqual((await usage.admit(admitParams('p1', 'dev-a', { deviceLimit: 1 }))).ok, true, 'the request id itself stays free for its generate row');
    await usage.settle(checkId('p1'), { outcome: 'ok', usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 }, now: T0 });
    await usage.settle(checkId('p2'), { outcome: 'unavailable', failureReason: 'policy_unavailable', now: T0 });
    await usage.recordCost('p1', { state: 'resolved', costUsd: 0.5 });
    await usage.recordCost(checkId('p1'), { state: 'resolved', costUsd: 0.25 });
    await usage.recordCost(checkId('p2'), { state: 'resolved', costUsd: 0.125 });
    await usage.admit(admitParams('p4', 'dev-b', { deviceLimit: 1 }));
    await usage.recordCost('p4', { state: 'resolved', costUsd: 0.5 });
    await usage.recordCost(checkId('p4'), { state: 'unresolved', generationIds: ['x'] });
    const checkRow = await ledgerRow(stores, 'dev-a', checkId('p1'));
    nodeAssert.deepStrictEqual([checkRow.kind, checkRow.outcome, checkRow.promptTokens], ['policy-check', 'ok', 3], 'the check row keeps its kind, outcome and tokens');

    const day = (await usage.summary({ days: 1, now: T0 })).days[0];
    nodeAssert.deepStrictEqual([day?.countByKind, day?.costUsdByKind], [{ 'policy-check': 3, generate: 2 }, { 'policy-check': 0.375, generate: 1 }]);
    nodeAssert.deepStrictEqual(
      (await usage.summary({ days: 1, now: T0 })).generationStats,
      { count: 2, meanCostUsd: 0.75, medianCostUsd: 0.75, p95CostUsd: 0.75, maxCostUsd: 0.75, unresolvedCount: 1 },
      'a generation costs its own row plus its check row, and an unresolved check row leaves it unresolved',
    );

    const dayBefore = T0 - DAY_MS;
    const oneCheck = { kind: 'policy-check' as const, deviceLimit: 1, globalLimit: 1, now: dayBefore };
    await usage.admit(admitParams(checkId('old'), 'dev-d', oneCheck));
    nodeAssert.strictEqual((await usage.admit(admitParams(checkId('old-2'), 'dev-e', oneCheck))).ok, false, 'the earlier day is full');
    nodeAssert.strictEqual(await usage.purgeLedger(utcDay(T0)), 1);
    nodeAssert.deepStrictEqual(await ledgerIds(stores, 'dev-d'), []);
    nodeAssert.strictEqual((await usage.admit(admitParams(checkId('old-3'), 'dev-e', oneCheck))).ok, true, 'the purged day no longer counts toward either limit');
  },
};

const lineRefusalReasons: StoreConformanceCase = {
  name: 'a refusal in line counts once among the failure reasons, and a check with no generate row still counts',
  async run({ usage }) {
    const inLine = { kind: 'policy-check' as const, deviceLimit: 10 };
    const settle = (id: string, outcome: 'refused' | 'unavailable', failureReason: FailureReason) => usage.settle(id, { outcome, failureReason, now: T0 });
    // Refused in line: both rows settle refused for content_policy (ruling 3).
    await usage.admit(admitParams(policyCheckRowId('both'), 'dev-a', inLine));
    await settle(policyCheckRowId('both'), 'refused', 'content_policy');
    await usage.admit(admitParams('both', 'dev-a'));
    await settle('both', 'refused', 'content_policy');
    // Refused in line after the generate ceiling filled: only the check row exists.
    await usage.admit(admitParams(policyCheckRowId('check-only'), 'dev-b', inLine));
    await settle(policyCheckRowId('check-only'), 'refused', 'content_policy');
    // No verdict in line: the check row alone.
    await usage.admit(admitParams(policyCheckRowId('down'), 'dev-c', inLine));
    await settle(policyCheckRowId('down'), 'unavailable', 'policy_unavailable');
    nodeAssert.deepStrictEqual((await usage.summary({ days: 1, now: T0 })).failureReasonCounts, { content_policy: 2, policy_unavailable: 1 });
  },
};

const creditIncrements: StoreConformanceCase = {
  name: 'credit increments the lifetime totals and stamps the day it ran',
  async run({ usage }, clock) {
    nodeAssert.deepStrictEqual(await usage.read('nobody'), { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    clock.now = T0;
    await usage.credit('dev-a', { promptTokens: 1, completionTokens: 2, totalTokens: 3 });
    clock.now = T0 + 2 * DAY_MS;
    await usage.credit('dev-a', { promptTokens: 10, completionTokens: 20, totalTokens: 30 });
    nodeAssert.deepStrictEqual(await usage.read('dev-a'), { promptTokens: 11, completionTokens: 22, totalTokens: 33 });
    nodeAssert.deepStrictEqual((await usage.deviceRecords('dev-a')).usage, {
      deviceId: 'dev-a',
      promptTokens: 11,
      completionTokens: 22,
      totalTokens: 33,
      lastCreditedDay: utcDay(T0 + 2 * DAY_MS),
    });
    await Promise.all(Array.from({ length: 5 }, () => usage.credit('dev-b', { promptTokens: 1, completionTokens: 1, totalTokens: 2 })));
    nodeAssert.deepStrictEqual(await usage.read('dev-b'), { promptTokens: 5, completionTokens: 5, totalTokens: 10 }, 'concurrent credits all land');
  },
};

const reportListing: StoreConformanceCase = {
  name: 'reports list newest first, by window and limit, and read back whole',
  async run({ reports }) {
    const bare = await reports.insert(report('dev-a', T0));
    const full = await reports.insert(report('dev-a', T0 + 1000, { reason: 'harmful', note: 'n', appName: 'App', prompt: 'héllo', source: 'abc' }));
    const newest = await reports.insert(report('dev-b', T0 + 2000));
    nodeAssert.deepStrictEqual(await reports.get(bare), {
      reportId: bare, receivedAt: T0, deviceId: 'dev-a', reason: 'broken', note: '', appName: '', prompt: '', source: '',
    }, 'an unsent optional field reads back as an empty string');
    nodeAssert.strictEqual(await reports.get('missing'), undefined);
    const now = T0 + 2000;
    nodeAssert.deepStrictEqual((await reports.list({ now })).map((item) => item.reportId), [newest, full, bare]);
    nodeAssert.deepStrictEqual((await reports.list({ now, limit: 2 }))[1], {
      reportId: full, receivedAt: T0 + 1000, reason: 'harmful', appName: 'App', note: 'n', promptBytes: 6, sourceBytes: 3,
    }, 'a list item carries byte sizes, never the text');
    nodeAssert.strictEqual((await reports.list({ now, limit: 2 })).length, 2);

    const edge = await reports.insert(report('dev-c', now - 5 * DAY_MS));
    await reports.insert(report('dev-c', now - 5 * DAY_MS - 1));
    nodeAssert.deepStrictEqual((await reports.list({ now, sinceDays: 5 })).map((item) => item.reportId), [newest, full, bare, edge], 'the window includes its cutoff');

    for (let i = 0; i < 50; i++) await reports.insert(report('dev-bulk', T0 - HOUR_MS - i));
    nodeAssert.strictEqual((await reports.list({ now })).length, 50, 'the default limit is 50');
  },
};

const waitlistRows: StoreConformanceCase = {
  name: 'the waitlist keeps one row per normalized email, oldest first, removable in any casing',
  async run({ waitlist }) {
    nodeAssert.strictEqual(await waitlist.upsert(signup('  Person@Example.COM ', 'android', T0)), 'stored');
    nodeAssert.strictEqual(await waitlist.upsert({ ...signup('person@example.com', 'ios', T0 + DAY_MS), noticeId: 'notice-2' }), 'updated');
    nodeAssert.deepStrictEqual(
      await waitlist.export(),
      [
        {
          email: 'person@example.com',
          platform: 'ios',
          noticeId: 'notice-2',
          createdAt: T0,
          updatedAt: T0 + DAY_MS,
          updatesOptIn: true,
          updatesConsentAt: T0,
          updatesConsentNoticeId: 'notice-1',
          updatesWithdrawnAt: null,
        },
      ],
      'a repeat signup updates platform and notice, and keeps created_at and the first news consent under its notice',
    );

    await waitlist.upsert(signup('zed@example.com', 'android', T0 - 2));
    await waitlist.upsert(signup('bea@example.com', 'android', T0 - 1));
    await waitlist.upsert(signup('amy@example.com', 'android', T0 - 1));
    await waitlist.upsert(signup('out@example.com', 'other', T0 + 5));
    await waitlist.setUpdates('out@example.com', false, T0 + 5);
    const emails = async (filter?: Parameters<OpenedStores['waitlist']['export']>[0]): Promise<string[]> => (await waitlist.export(filter)).map((row) => row.email);
    nodeAssert.deepStrictEqual(await emails(), ['zed@example.com', 'amy@example.com', 'bea@example.com', 'person@example.com', 'out@example.com'], 'oldest signup first, ties by email');
    nodeAssert.deepStrictEqual(await emails({ platform: 'android' }), ['zed@example.com', 'amy@example.com', 'bea@example.com']);
    nodeAssert.deepStrictEqual(await emails({ updatesOk: true }), ['zed@example.com', 'amy@example.com', 'bea@example.com', 'person@example.com'], 'updatesOk lists exactly the rows with news consent');

    nodeAssert.strictEqual(await waitlist.remove('  AMY@example.com', T0), true);
    nodeAssert.strictEqual(await waitlist.remove('amy@example.com', T0), false);
    nodeAssert.deepStrictEqual(await emails({ platform: 'android' }), ['zed@example.com', 'bea@example.com']);
  },
};

const waitlistConcurrentSignups: StoreConformanceCase = {
  name: 'concurrent signups of one new email store it exactly once',
  async run({ waitlist }) {
    const spellings = ['new@example.com', 'NEW@example.com', ' new@example.com', 'New@Example.com ', 'new@EXAMPLE.com', '  nEw@example.COM'];
    const outcomes = await Promise.all(spellings.map((email) => waitlist.upsert(signup(email, 'ios', T0))));
    nodeAssert.strictEqual(outcomes.filter((outcome) => outcome === 'stored').length, 1, `one signup stores the row, the rest update it: ${outcomes.join(', ')}`);
    nodeAssert.deepStrictEqual((await waitlist.export()).map((row) => [row.email, row.createdAt]), [['new@example.com', T0]]);
  },
};

/** The consent fields of `email`'s row, or `undefined` when it has none. */
async function consentOf(waitlist: WaitlistStore, email: string): Promise<Pick<WaitlistRow, 'updatesOptIn' | 'updatesConsentAt' | 'updatesConsentNoticeId' | 'updatesWithdrawnAt'> | undefined> {
  const row = (await waitlist.export()).find((candidate) => candidate.email === email);
  if (row === undefined) return undefined;
  const { updatesOptIn, updatesConsentAt, updatesConsentNoticeId, updatesWithdrawnAt } = row;
  return { updatesOptIn, updatesConsentAt, updatesConsentNoticeId, updatesWithdrawnAt };
}

const waitlistConsentRules: StoreConformanceCase = {
  name: 'news consent comes only from a ticked box or the operator, no row starts without it, and no signup undoes a withdrawal',
  async run({ waitlist }, _clock, backdoor) {
    const ticked = (email: string, at: number, noticeId = 'notice-1'): WaitlistSignup => ({ ...signup(email, 'ios', at), noticeId });
    const unticked = (email: string, at: number): WaitlistSignup => signup(email, 'ios', at, false);

    await waitlist.upsert(ticked('a@example.com', T0));
    nodeAssert.deepStrictEqual(await consentOf(waitlist, 'a@example.com'), { updatesOptIn: true, updatesConsentAt: T0, updatesConsentNoticeId: 'notice-1', updatesWithdrawnAt: null }, 'a new ticked signup records consent now, under its notice');
    nodeAssert.strictEqual(await waitlist.upsert(unticked('none@example.com', T0)), 'unticked');
    nodeAssert.strictEqual(await consentOf(waitlist, 'none@example.com'), undefined, 'a new unticked signup stores no row');
    // Rows from before the box was required can have no consent.
    await backdoor.legacyUpsert(['b@example.com', 'c@example.com'].map((email) => ({ email, platform: 'ios', updatesOptOut: false, noticeId: 'notice-1', now: T0 })));

    await waitlist.upsert(ticked('A@example.com', T0 + 1, 'notice-2'));
    nodeAssert.deepStrictEqual(await consentOf(waitlist, 'a@example.com'), { updatesOptIn: true, updatesConsentAt: T0, updatesConsentNoticeId: 'notice-1', updatesWithdrawnAt: null }, 'ticked with consent recorded: the earlier record is kept');
    const before = await waitlist.export();
    nodeAssert.strictEqual(await waitlist.upsert({ ...unticked('b@example.com', T0 + 1), platform: 'android' }), 'unticked');
    nodeAssert.deepStrictEqual(await waitlist.export(), before, 'unticked with no consent: nothing changes, the platform and updated_at included');
    await waitlist.upsert(ticked('b@example.com', T0 + 2, 'notice-2'));
    nodeAssert.deepStrictEqual(await consentOf(waitlist, 'b@example.com'), { updatesOptIn: true, updatesConsentAt: T0 + 2, updatesConsentNoticeId: 'notice-2', updatesWithdrawnAt: null }, 'ticked, never withdrawn, no consent: consent is recorded now');

    nodeAssert.strictEqual(await waitlist.upsert(unticked('a@example.com', T0 + 3)), 'updated');
    nodeAssert.deepStrictEqual(await consentOf(waitlist, 'a@example.com'), { updatesOptIn: false, updatesConsentAt: T0, updatesConsentNoticeId: 'notice-1', updatesWithdrawnAt: T0 + 3 }, 'unticked with consent: withdrawn now, the consent it withdrew kept as its record');
    await waitlist.upsert(ticked('a@example.com', T0 + 4, 'notice-3'));
    nodeAssert.deepStrictEqual(await consentOf(waitlist, 'a@example.com'), { updatesOptIn: false, updatesConsentAt: T0, updatesConsentNoticeId: 'notice-1', updatesWithdrawnAt: T0 + 3 }, 'ticked after a withdrawal: nothing about consent changes');
    nodeAssert.deepStrictEqual((await waitlist.export({ updatesOk: true })).map((row) => row.email), ['b@example.com'], 'updatesOk omits the withdrawn row');

    nodeAssert.strictEqual(await waitlist.setUpdates('A@Example.com ', true, T0 + 5), true);
    nodeAssert.deepStrictEqual(await consentOf(waitlist, 'a@example.com'), { updatesOptIn: true, updatesConsentAt: T0 + 5, updatesConsentNoticeId: WRITTEN_REQUEST_NOTICE_ID, updatesWithdrawnAt: null }, 'a written request restores consent under written-request');

    nodeAssert.strictEqual(await waitlist.setUpdates('c@example.com', false, T0 + 6), true);
    await waitlist.upsert(ticked('c@example.com', T0 + 7));
    nodeAssert.deepStrictEqual(await consentOf(waitlist, 'c@example.com'), { updatesOptIn: false, updatesConsentAt: null, updatesConsentNoticeId: null, updatesWithdrawnAt: T0 + 6 }, 'an operator stop on a row that never consented is a withdrawal no signup undoes');
    nodeAssert.strictEqual(await waitlist.setUpdates('b@example.com', false, T0 + 8), true);
    nodeAssert.deepStrictEqual(await consentOf(waitlist, 'b@example.com'), { updatesOptIn: false, updatesConsentAt: T0 + 2, updatesConsentNoticeId: 'notice-2', updatesWithdrawnAt: T0 + 8 }, 'an operator stop withdraws consent');

    const updatedAt = (await waitlist.export()).find((row) => row.email === 'b@example.com')?.updatedAt;
    nodeAssert.strictEqual(updatedAt, T0 + 2, 'an operator change leaves updated_at, which the retention counts from, as it was');
    nodeAssert.strictEqual(await waitlist.setUpdates('nobody@example.com', true, T0), false, 'an address with no row reports none');
    nodeAssert.deepStrictEqual((await waitlist.export()).map((row) => row.email), ['a@example.com', 'b@example.com', 'c@example.com'], 'and gains none');
  },
};

const waitlistFingerprints: StoreConformanceCase = {
  name: 'a removal keeps a keyed fingerprint that refuses a later signup until restore, and keeps no address',
  async run({ waitlist }, _clock, backdoor) {
    await waitlist.upsert(signup('gone@example.com', 'ios', T0));
    await waitlist.upsert(signup('stays@example.com', 'ios', T0));
    nodeAssert.strictEqual(await waitlist.remove(' Gone@Example.com', T0 + 1), true, 'the removal found the row');
    nodeAssert.strictEqual(await waitlist.upsert(signup('GONE@example.com ', 'android', T0 + 2)), 'suppressed', 'a later signup in any casing is refused as suppressed');
    nodeAssert.deepStrictEqual((await waitlist.export()).map((row) => row.email), ['stays@example.com'], '  ... storing nothing');

    const stored = await backdoor.dump();
    for (const [what, secret] of [
      ['the removed address', 'gone@example.com'],
      ['its unkeyed SHA-256', createHash('sha256').update('gone@example.com').digest('hex')],
      ['the fingerprint key', backdoor.fingerprintKey],
    ] as const) {
      nodeAssert.ok(!stored.includes(secret), `nothing the backend stores holds ${what}`);
    }
    nodeAssert.ok(stored.includes(waitlistFingerprint(backdoor.fingerprintKey, 'gone@example.com')), 'the backend keeps the keyed fingerprint of the removed address');

    nodeAssert.strictEqual(await waitlist.remove('never@example.com', T0), false, 'removing an address with no row reports none');
    nodeAssert.strictEqual(await waitlist.upsert(signup('never@example.com', 'ios', T0 + 1)), 'suppressed', '  ... and still refuses its later signup');

    nodeAssert.strictEqual(await waitlist.restore('GONE@example.com'), true, 'restore lifts the fingerprint');
    nodeAssert.strictEqual(await waitlist.restore('gone@example.com'), false, '  ... once');
    nodeAssert.strictEqual(await waitlist.upsert(signup('gone@example.com', 'android', T0 + 3)), 'stored', 'after restore, a signup is stored');
    nodeAssert.deepStrictEqual(await consentOf(waitlist, 'gone@example.com'), { updatesOptIn: true, updatesConsentAt: T0 + 3, updatesConsentNoticeId: 'notice-1', updatesWithdrawnAt: null });
  },
};

const waitlistLegacyRows: StoreConformanceCase = {
  name: 'rows the opt-out model wrote read as no news consent, a ticked opt-out as a withdrawal, nothing else changed',
  async run({ waitlist }, _clock, backdoor) {
    await backdoor.legacyUpsert(LEGACY_SIGNUPS);
    nodeAssert.deepStrictEqual(
      await waitlist.export(),
      LEGACY_ROWS.map(({ optedOut, ...kept }) => ({ ...kept, updatesOptIn: false, updatesConsentAt: null, updatesConsentNoticeId: null, updatesWithdrawnAt: optedOut ? kept.updatedAt : null })),
      'every legacy row keeps email, platform, notice id and both timestamps, with no consent',
    );
    nodeAssert.deepStrictEqual(await waitlist.export({ updatesOk: true }), [], 'updatesOk lists none of them');

    const now = T0 + 1000;
    await waitlist.upsert({ ...signup('tick@example.com', 'android', now), noticeId: 'notice-2' });
    nodeAssert.deepStrictEqual(await consentOf(waitlist, 'tick@example.com'), { updatesOptIn: false, updatesConsentAt: null, updatesConsentNoticeId: null, updatesWithdrawnAt: LEGACY_ROWS[1].updatedAt }, 'a legacy opt-out stays respected: a ticked signup gains no consent');
    await waitlist.upsert({ ...signup('una@example.com', 'android', now), noticeId: 'notice-2' });
    nodeAssert.deepStrictEqual(await consentOf(waitlist, 'una@example.com'), { updatesOptIn: true, updatesConsentAt: now, updatesConsentNoticeId: 'notice-2', updatesWithdrawnAt: null }, 'a legacy row without the opt-out gains consent from a ticked signup');
    await waitlist.upsert(signup('untick@example.com', 'ios', now));
    const rows = new Map((await waitlist.export()).map((row) => [row.email, row]));
    nodeAssert.deepStrictEqual(
      [rows.get('untick@example.com')?.platform, rows.get('untick@example.com')?.createdAt, rows.get('untick@example.com')?.updatesWithdrawnAt, rows.get('tick@example.com')?.createdAt],
      ['ios', LEGACY_ROWS[3].createdAt, null, LEGACY_ROWS[1].createdAt],
      'a write to a legacy row keeps its created_at and applies the rules to its mapped consent',
    );
    nodeAssert.strictEqual(await waitlist.setUpdates('last@example.com', false, now), true);
    nodeAssert.strictEqual(await waitlist.remove('later-tick@example.com', now), true, 'a legacy row can be removed');
    nodeAssert.strictEqual(await waitlist.upsert(signup('later-tick@example.com', 'ios', now + 1)), 'suppressed', '  ... and stays removed');
    nodeAssert.deepStrictEqual((await waitlist.export({ updatesOk: true })).map((row) => row.email), ['una@example.com', 'untick@example.com']);
  },
};

const waitlistSignupRacesRemoval: StoreConformanceCase = {
  name: 'a signup racing a removal of the same email ends removed or refused, never as a row beside its fingerprint',
  async run({ waitlist }) {
    await waitlist.upsert(signup('race-0@example.com', 'ios', T0));
    const emails = Array.from({ length: 6 }, (_, i) => `race-${i}@example.com`);
    const outcomes = await Promise.all(emails.map(async (email, i) => {
      const [upserted] = await Promise.all([waitlist.upsert(signup(i % 2 === 0 ? email.toUpperCase() : email, 'android', T0 + 1)), waitlist.remove(email, T0 + 1)]);
      return upserted;
    }));
    nodeAssert.ok(outcomes.every((outcome) => outcome === 'stored' || outcome === 'updated' || outcome === 'suppressed'), outcomes.join(', '));
    nodeAssert.deepStrictEqual(await waitlist.export(), [], 'no raced row survives its removal');
    const later = await Promise.all(emails.map((email) => waitlist.upsert(signup(email, 'ios', T0 + 2))));
    nodeAssert.deepStrictEqual(later, emails.map(() => 'suppressed'), 'every raced address keeps its fingerprint');
  },
};

const deviceRecords: StoreConformanceCase = {
  name: 'device export and delete cover every record keyed by one device id',
  async run({ usage, reports }) {
    await usage.admit(admitParams('later', 'dev-a', { now: T0 + 5 }));
    await usage.admit(admitParams('earlier', 'dev-a', { now: T0 }));
    await usage.admit(admitParams('theirs', 'dev-b'));
    await usage.credit('dev-a', { promptTokens: 1, completionTokens: 1, totalTokens: 2 });
    await usage.credit('dev-b', { promptTokens: 4, completionTokens: 4, totalTokens: 8 });
    const exported = await usage.deviceRecords('dev-a');
    nodeAssert.deepStrictEqual(exported.ledger.map((row) => row.id), ['earlier', 'later'], 'ledger rows oldest first');
    nodeAssert.deepStrictEqual([exported.usage?.deviceId, exported.usage?.totalTokens], ['dev-a', 2]);
    nodeAssert.deepStrictEqual(await usage.deviceRecords('nobody'), { ledger: [], usage: null });

    nodeAssert.deepStrictEqual(await usage.deleteDeviceRecords('dev-a'), { ledger: 2, usage: 1 });
    nodeAssert.deepStrictEqual(await usage.deviceRecords('dev-a'), { ledger: [], usage: null });
    nodeAssert.deepStrictEqual(await usage.read('dev-a'), { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    nodeAssert.deepStrictEqual(await usage.deleteDeviceRecords('dev-a'), { ledger: 0, usage: 0 });
    const kept = await usage.deviceRecords('dev-b');
    nodeAssert.deepStrictEqual([kept.ledger.map((row) => row.id), kept.usage?.totalTokens], [['theirs'], 8], 'another device is untouched');

    const second = await reports.insert(report('dev-a', T0 + 5));
    const first = await reports.insert(report('dev-a', T0));
    const other = await reports.insert(report('dev-b', T0));
    nodeAssert.deepStrictEqual((await reports.listByDevice('dev-a')).map((row) => row.reportId), [first, second], 'reports oldest first');
    nodeAssert.strictEqual(await reports.deleteByDevice('dev-a'), 2);
    nodeAssert.deepStrictEqual(await reports.listByDevice('dev-a'), []);
    nodeAssert.deepStrictEqual((await reports.listByDevice('dev-b')).map((row) => row.reportId), [other]);
    nodeAssert.strictEqual(await reports.deleteByDevice('nobody'), 0);
  },
};

const deviceDeleteReleasesUnits: StoreConformanceCase = {
  name: 'deleting a device\'s records frees the units its rows held, and no others',
  async run({ usage }) {
    const limits = { deviceLimit: 2, globalLimit: 3 };
    await usage.admit(admitParams('a1', 'dev-a', limits));
    await usage.admit(admitParams('a2', 'dev-a', limits));
    await usage.admit(admitParams('b1', 'dev-b', limits));
    await usage.refund('a1');
    nodeAssert.strictEqual((await usage.admit(admitParams('a3', 'dev-a', limits))).ok, true, 'the refund freed one unit');
    nodeAssert.deepStrictEqual(await usage.unitAvailable({ deviceId: 'dev-c', kind: 'generate', now: T0, ...limits }), { ok: false, reason: 'global', retryAfterSec: 12 * 3600 });

    nodeAssert.deepStrictEqual(await usage.deleteDeviceRecords('dev-a'), { ledger: 3, usage: 0 });
    // What is left to count is b1 alone: dev-a has no unit in use and the day has one.
    nodeAssert.deepStrictEqual(await usage.unitAvailable({ deviceId: 'dev-a', kind: 'generate', now: T0, deviceLimit: 1, globalLimit: 2 }), { ok: true }, 'the deleted rows count toward neither limit');
    nodeAssert.strictEqual((await usage.admit(admitParams('c1', 'dev-c', { deviceLimit: 5, globalLimit: 2 }))).ok, true);
    nodeAssert.deepStrictEqual(
      await usage.admit(admitParams('c2', 'dev-c', { deviceLimit: 5, globalLimit: 2 })),
      { ok: false, reason: 'global', retryAfterSec: 12 * 3600 },
      'the refunded row freed its unit once, at the refund, not again at the delete',
    );
  },
};

const retention: StoreConformanceCase = {
  name: 'each retention purge deletes strictly before its cutoff, admission counts with their day',
  async run(stores, clock) {
    const { usage, reports, waitlist } = stores;
    const cutoffMs = T0;
    await reports.insert(report('dev-a', cutoffMs - 1));
    const atCutoff = await reports.insert(report('dev-a', cutoffMs));
    const after = await reports.insert(report('dev-a', cutoffMs + 1));
    nodeAssert.strictEqual(await reports.purgeOlderThan(cutoffMs), 1);
    nodeAssert.deepStrictEqual((await reports.listByDevice('dev-a')).map((row) => row.reportId), [atCutoff, after]);

    const dayBefore = T0 - DAY_MS;
    await usage.admit(admitParams('old', 'dev-a', { now: dayBefore, deviceLimit: 1, globalLimit: 1 }));
    await usage.admit(admitParams('kept', 'dev-a', { now: T0 }));
    await usage.admit(admitParams('newer', 'dev-a', { now: T0 + DAY_MS }));
    nodeAssert.strictEqual((await usage.admit(admitParams('refused', 'dev-a', { now: dayBefore, deviceLimit: 1, globalLimit: 1 }))).ok, false);
    nodeAssert.strictEqual(await usage.purgeLedger(utcDay(T0)), 1);
    nodeAssert.deepStrictEqual(await ledgerIds(stores, 'dev-a'), ['kept', 'newer']);
    nodeAssert.strictEqual(
      (await usage.admit(admitParams('readmitted', 'dev-a', { now: dayBefore, deviceLimit: 1, globalLimit: 1 }))).ok,
      true,
      'the purged day no longer counts toward either limit',
    );

    for (const [deviceId, at] of [['idle', dayBefore], ['edge', T0], ['active', T0 + DAY_MS]] as const) {
      clock.now = at;
      await usage.credit(deviceId, { promptTokens: 1, completionTokens: 1, totalTokens: 2 });
    }
    nodeAssert.strictEqual(await usage.purgeIdleUsage(utcDay(T0)), 1);
    nodeAssert.deepStrictEqual(
      await Promise.all(['idle', 'edge', 'active'].map(async (id) => (await usage.read(id)).totalTokens)),
      [0, 2, 2],
    );

    const now = T0 + 1000 * DAY_MS;
    await waitlist.upsert(signup('expired@example.com', 'ios', now - (WAITLIST_RETENTION_DAYS + 1) * DAY_MS));
    await waitlist.upsert(signup('at-cutoff@example.com', 'ios', now - WAITLIST_RETENTION_DAYS * DAY_MS));
    await waitlist.upsert(signup('recent@example.com', 'ios', now - (WAITLIST_RETENTION_DAYS - 1) * DAY_MS));
    await waitlist.upsert(signup('renewed@example.com', 'ios', now - 900 * DAY_MS));
    await waitlist.upsert(signup('renewed@example.com', 'ios', now - DAY_MS));
    const keptAt = (days: number): number => now - days * DAY_MS;
    await waitlist.remove('gone-expired@example.com', keptAt(WAITLIST_FINGERPRINT_RETENTION_DAYS) - 1);
    await waitlist.remove('gone-at-cutoff@example.com', keptAt(WAITLIST_FINGERPRINT_RETENTION_DAYS));
    await waitlist.remove('gone-recent@example.com', keptAt(1));
    nodeAssert.deepStrictEqual(await waitlist.purge(now), { rows: 1, fingerprints: 1 }, 'the purge counts the rows and the fingerprints it deleted');
    nodeAssert.deepStrictEqual((await waitlist.export()).map((row) => row.email), ['renewed@example.com', 'at-cutoff@example.com', 'recent@example.com']);
    nodeAssert.deepStrictEqual(
      await Promise.all(['gone-expired', 'gone-at-cutoff', 'gone-recent'].map((name) => waitlist.upsert(signup(`${name}@example.com`, 'ios', now)))),
      ['stored', 'suppressed', 'suppressed'],
      `a fingerprint kept more than ${WAITLIST_FINGERPRINT_RETENTION_DAYS} days ago is gone; one kept at the cutoff or later remains`,
    );
  },
};

/** UTF-8 byte order, which is how SQLite compares text; `localeCompare` would put `_` before `.`. */
function utf8Order(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** U+E000 sorts before U+1F600 by UTF-8 bytes (EE.. < F0..) but after it by UTF-16 code units
 *  (U+1F600 is the surrogate pair D83D DE00, and D83D < E000). */
const PRIVATE_USE = '\uE000';
const ASTRAL = '\u{1F600}';

const tiesInByteOrder: StoreConformanceCase = {
  name: 'rows that tie on time are ordered by id or email in UTF-8 byte order, as SQLite orders text',
  async run(stores) {
    const { usage, reports, waitlist } = stores;
    await waitlist.upsert(signup('a_b@x.com', 'ios', T0));
    await waitlist.upsert(signup('a.b@x.com', 'ios', T0));
    await waitlist.upsert(signup(`${ASTRAL}@x.com`, 'ios', T0));
    await waitlist.upsert(signup(`${PRIVATE_USE}@x.com`, 'ios', T0));
    nodeAssert.deepStrictEqual((await waitlist.export()).map((row) => row.email), ['a.b@x.com', 'a_b@x.com', `${PRIVATE_USE}@x.com`, `${ASTRAL}@x.com`], 'the waitlist export');

    await usage.admit(admitParams('r_1', 'dev-t'));
    await usage.admit(admitParams('r.1', 'dev-t'));
    await usage.admit(admitParams(ASTRAL, 'dev-t'));
    await usage.admit(admitParams(PRIVATE_USE, 'dev-t'));
    nodeAssert.deepStrictEqual(await ledgerIds(stores, 'dev-t'), ['r.1', 'r_1', PRIVATE_USE, ASTRAL], 'a device\'s ledger rows');

    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await reports.insert(report('dev-t', T0)));
    const ascending = [...ids].sort(utf8Order);
    nodeAssert.deepStrictEqual((await reports.list({ now: T0 })).map((item) => item.reportId), [...ascending].reverse(), 'the newest-first report list');
    nodeAssert.deepStrictEqual((await reports.listByDevice('dev-t')).map((row) => row.reportId), ascending, 'a device\'s reports');
  },
};

const unstorableIds: StoreConformanceCase = {
  name: 'an id no document can be named by reads as not found, and the empty id is a key like any other',
  async run({ usage, reports, waitlist }) {
    // Firestore's document ids are at most 1500 UTF-8 bytes: 751 'é' are 1502 bytes in 751 code units.
    for (const id of ['', 'a/b', 'a/b/c', '.', '..', '__x__', 'r'.repeat(1501), 'é'.repeat(751)]) {
      nodeAssert.strictEqual(await reports.get(id), undefined, `reports.get(${JSON.stringify(id)})`);
    }
    nodeAssert.deepStrictEqual(await reports.listByDevice(''), []);
    nodeAssert.strictEqual(await reports.deleteByDevice(''), 0);
    nodeAssert.strictEqual(await waitlist.remove('', T0), false);
    nodeAssert.deepStrictEqual(await usage.read(''), { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    nodeAssert.deepStrictEqual(await usage.deviceRecords(''), { ledger: [], usage: null });
    nodeAssert.deepStrictEqual(await usage.deleteDeviceRecords(''), { ledger: 0, usage: 0 });
    await usage.refund('');
    await usage.settle('', { outcome: 'delivered', now: T0 });
    await usage.recordCost('', { state: 'pending', generationIds: ['gen-1'] });

    nodeAssert.deepStrictEqual(await usage.admit(admitParams('', '')), { ok: true, requestId: '' });
    await usage.credit('', { promptTokens: 1, completionTokens: 1, totalTokens: 2 });
    const records = await usage.deviceRecords('');
    nodeAssert.deepStrictEqual([records.ledger.map((row) => [row.id, row.deviceId]), records.usage?.deviceId, records.usage?.totalTokens], [[['', '']], '', 2]);
    nodeAssert.deepStrictEqual(await usage.deleteDeviceRecords(''), { ledger: 1, usage: 1 });
  },
};

/** Every case the spec's conformance requirement lists, in run order. */
export const STORE_CONFORMANCE_CASES: readonly StoreConformanceCase[] = [
  admissionLimits,
  admissionRace,
  reusedRequestId,
  refundOnce,
  settleFirstWins,
  costStates,
  costSweepCandidates,
  summary,
  policyCheckRows,
  lineRefusalReasons,
  creditIncrements,
  reportListing,
  waitlistRows,
  waitlistConcurrentSignups,
  waitlistConsentRules,
  waitlistFingerprints,
  waitlistLegacyRows,
  waitlistSignupRacesRemoval,
  deviceRecords,
  deviceDeleteReleasesUnits,
  retention,
  tiesInByteOrder,
  unstorableIds,
];

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Runs one case on fresh stores; the failure message, or `undefined` when it passed. */
export async function runConformanceCase(factory: StoreBackendFactory, testCase: StoreConformanceCase, timeoutMs = CASE_TIMEOUT_MS): Promise<string | undefined> {
  const clock: ConformanceClock = { now: T0 };
  let stores: OpenedStores;
  let backdoor: WaitlistBackdoor;
  try {
    ({ stores, waitlist: backdoor } = await factory.open(() => clock.now));
  } catch (err) {
    return `could not open the stores: ${messageOf(err)}`;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`timed out after ${timeoutMs} ms`), timeoutMs);
  });
  try {
    return await Promise.race([testCase.run(stores, clock, backdoor).then(() => undefined, messageOf), timedOut]);
  } finally {
    clearTimeout(timer);
    await stores.close().catch((err: unknown) => {
      check(`${factory.label}: ${testCase.name}: the stores close`, false, messageOf(err));
    });
  }
}

/** Runs `cases` (every case by default) against `factory`, one harness check per case. */
export async function runStoreConformance(factory: StoreBackendFactory, cases: readonly StoreConformanceCase[] = STORE_CONFORMANCE_CASES): Promise<void> {
  for (const testCase of cases) {
    const failure = await runConformanceCase(factory, testCase);
    check(`${factory.label}: ${testCase.name}`, failure === undefined, failure);
  }
}

/** The key the conformance backends fingerprint with. */
const CONFORMANCE_FINGERPRINT_KEY = 'conformance-fingerprint-key-0123456789abcdef';

const inMemoryBackend: StoreBackendFactory = {
  label: 'in-memory',
  async open(now) {
    const usage = new InMemoryUsageStore({ now });
    const reports = new InMemoryReportStore();
    const waitlist = new InMemoryWaitlistStore({ fingerprintKey: CONFORMANCE_FINGERPRINT_KEY });
    return {
      stores: { usage, reports, waitlist, close: async () => {} },
      waitlist: {
        fingerprintKey: CONFORMANCE_FINGERPRINT_KEY,
        // The opt-out-model in-memory upsert: the whole row replaced, created_at kept.
        legacyUpsert: async (signups) => {
          for (const legacy of signups) {
            const email = legacy.email.trim().toLowerCase();
            const existing = (await waitlist.export()).find((row) => row.email === email);
            waitlist.insertLegacyRow({ email, platform: legacy.platform, updatesOptOut: legacy.updatesOptOut, noticeId: legacy.noticeId, createdAt: existing?.createdAt ?? legacy.now, updatedAt: legacy.now });
          }
        },
        dump: async () => inspect(waitlist, { depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity }),
      },
    };
  },
};

/** Every row of the SQLite waitlist file at `file`, raw, as text. */
function sqliteDump(db: DatabaseSync): string {
  return JSON.stringify([db.prepare('SELECT * FROM waitlist').all(), db.prepare(`SELECT * FROM ${WAITLIST_SUPPRESSED_TABLE}`).all()]);
}

/** The production SQLite backend, opened through `openStores` on a fresh data directory per case. */
function sqliteBackend(): StoreBackendFactory {
  return {
    label: 'sqlite',
    async open(now) {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-store-conformance-'));
      const config = { ...sqliteConfig(dataDir), now };
      const stores = await openStores(config);
      const raw = new DatabaseSync(path.join(dataDir, 'waitlist.db'));
      return {
        stores: {
          ...stores,
          close: async () => {
            try {
              raw.close();
              await stores.close();
            } finally {
              fs.rmSync(dataDir, { recursive: true, force: true });
            }
          },
        },
        waitlist: {
          fingerprintKey: config.waitlistFingerprintKey,
          // An open store has already dropped the opt-out column, so the rows arrive as they can
          // for real: in a file that still has it, which the next open converts.
          legacyUpsert: async (signups) => {
            const file = path.join(dataDir, 'waitlist.db');
            const older = new DatabaseSync(file);
            readdOptOutColumn(older);
            for (const legacy of signups) legacySqliteUpsert(older, legacy);
            older.close();
            await new NodeSqliteWaitlistStore(file, { fingerprintKey: config.waitlistFingerprintKey }).close();
          },
          dump: async () => sqliteDump(raw),
        },
      };
    },
  };
}

function sqliteConfig(dataDir: string): StoreConfig {
  const config = loadServerConfig({ WHIM_DATA_DIR: dataDir, WHIM_WAITLIST_FINGERPRINT_KEY: CONFORMANCE_FINGERPRINT_KEY });
  return { ...config, storeBackend: 'sqlite' };
}

/** A backend whose admission ignores the device limit — the negative control that proves the
 *  admission cases can fail. */
function deviceLimitSkippingBackend(inner: StoreBackendFactory): StoreBackendFactory {
  return {
    label: `${inner.label} without the device limit`,
    async open(now) {
      const { stores, waitlist } = await inner.open(now);
      const usage = new Proxy(stores.usage, {
        get(target, property) {
          if (property === 'admit') return (params: AdmitParams) => target.admit({ ...params, deviceLimit: Number.MAX_SAFE_INTEGER });
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      return { stores: { ...stores, usage, close: () => stores.close() }, waitlist };
    },
  };
}

async function negativeControlTests(): Promise<void> {
  section('Store conformance: a backend that breaks the contract fails it');

  const broken = deviceLimitSkippingBackend(inMemoryBackend);
  for (const testCase of [admissionLimits, admissionRace, reusedRequestId, refundOnce]) {
    const failure = await runConformanceCase(broken, testCase);
    check(`${broken.label}: "${testCase.name}" fails`, failure !== undefined);
  }
  check(`${broken.label}: an unrelated case still passes`, (await runConformanceCase(broken, waitlistRows)) === undefined);
}

async function factoryTests(): Promise<void> {
  section('openStores: one factory for every store (durable-server-stores D1)');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-open-stores-'));
  try {
    const first = await openStores(sqliteConfig(dataDir));
    await first.waitlist.upsert(signup('kept@example.com', 'ios', T0));
    await first.reports.insert(report('dev-a', T0));
    await first.usage.credit('dev-a', { promptTokens: 1, completionTokens: 1, totalTokens: 2 });
    await first.close();
    check(
      'sqlite: the three stores are node:sqlite files under WHIM_DATA_DIR',
      ['usage.db', 'reports.db', 'waitlist.db'].every((file) => fs.existsSync(path.join(dataDir, file))),
      fs.readdirSync(dataDir).join(', '),
    );
    const reopened = await openStores(sqliteConfig(dataDir));
    check(
      '  ... and what one open wrote, the next reads back',
      (await reopened.waitlist.export()).length === 1 && (await reopened.reports.listByDevice('dev-a')).length === 1 && (await reopened.usage.read('dev-a')).totalTokens === 2,
    );
    await reopened.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  const firestoreConfig: StoreConfig = { ...sqliteConfig(os.tmpdir()), storeBackend: 'firestore', firestoreDatabase: 'whim-test' };
  const { stores: injected } = await inMemoryBackend.open(Date.now);
  let seen: StoreConfig | undefined;
  const opened = await openStores(firestoreConfig, {
    openFirestore: async (config) => {
      seen = config;
      return injected;
    },
  });
  check('firestore: the injected opener receives the config and its stores are returned', seen?.firestoreDatabase === 'whim-test' && opened === injected);

  let outcome: string;
  try {
    outcome = await openStores(firestoreConfig, {
      openFirestore: () => {
        throw new Error('boom');
      },
    }).then(
      () => 'resolved',
      (err: unknown) => `rejected: ${messageOf(err)}`,
    );
  } catch (err) {
    outcome = `threw: ${messageOf(err)}`;
  }
  check('firestore: an opener that throws makes openStores reject with its error', outcome === 'rejected: boom', outcome);
}

/** Runs `body` on a fresh temp directory, removed after. */
async function inTempDir(label: string, body: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `whim-waitlist-${label}-`));
  try {
    await body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The raw `waitlist` rows of the file at `file`, by email. */
function rawRows(file: string): Record<string, unknown>[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT * FROM waitlist ORDER BY email').all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

/** waitlist-hardening ruling 5 and design D2/D5: the fingerprint is keyed, SQLite brings an
 *  opt-out-model file to the opt-in model on open, and a row's consent never comes from the opt-out
 *  column once it has consent fields. */
async function waitlistStorageTests(): Promise<void> {
  section('Waitlist fingerprints are keyed');

  const keyA = 'a'.repeat(WAITLIST_FINGERPRINT_KEY_MIN_LENGTH);
  const keyB = 'b'.repeat(WAITLIST_FINGERPRINT_KEY_MIN_LENGTH);
  check('one address in any casing has one fingerprint under one key', waitlistFingerprint(keyA, ' Person@Example.com ') === waitlistFingerprint(keyA, 'person@example.com'));
  check('  ... and another under another key', waitlistFingerprint(keyA, 'person@example.com') !== waitlistFingerprint(keyB, 'person@example.com'));
  check('  ... neither of them the unkeyed SHA-256 of the address', ![keyA, keyB].some((key) => waitlistFingerprint(key, 'person@example.com') === createHash('sha256').update('person@example.com').digest('hex')));
  for (const [label, construct] of [
    ['in-memory', (key: string) => new InMemoryWaitlistStore({ fingerprintKey: key })],
    ['sqlite', (key: string) => new NodeSqliteWaitlistStore(':memory:', { fingerprintKey: key })],
  ] as const) {
    let refused: unknown;
    try {
      construct(keyA.slice(1));
    } catch (err) {
      refused = err;
    }
    check(`${label}: a key one character under the minimum is refused, without echoing it`, refused instanceof Error && !refused.message.includes(keyA.slice(1)), messageOf(refused));
    const accepted = construct(keyA);
    check(`${label}: a key of exactly the minimum is accepted`, (await accepted.export()).length === 0);
    await accepted.close();
  }

  await inTempDir('keyed', async (dir) => {
    const file = path.join(dir, 'waitlist.db');
    const underA = new NodeSqliteWaitlistStore(file, { fingerprintKey: keyA });
    await underA.remove('person@example.com', T0);
    await underA.close();
    const underB = new NodeSqliteWaitlistStore(file, { fingerprintKey: keyB });
    const withB = await underB.upsert(signup('person@example.com', 'ios', T0 + 1));
    await underB.remove('person@example.com', T0 + 2);
    await underB.restore('person@example.com');
    await underB.close();
    const againA = new NodeSqliteWaitlistStore(file, { fingerprintKey: keyA });
    const withA = await againA.upsert(signup('person@example.com', 'ios', T0 + 3));
    await againA.close();
    eq('sqlite: a fingerprint kept under one key does not refuse a signup under another', withB, 'stored');
    eq('  ... and still refuses one under its own key', withA, 'suppressed');
  });

  section('SQLite waitlist: an opt-out-model file moves to the opt-in model on open');

  await inTempDir('migrate', async (dir) => {
    const file = path.join(dir, 'waitlist.db');
    const legacy = new DatabaseSync(file);
    legacy.exec('PRAGMA journal_mode = WAL');
    createLegacySqliteSchema(legacy);
    for (const legacySignup of LEGACY_SIGNUPS) legacySqliteUpsert(legacy, legacySignup);
    legacy.close();
    const before = rawRows(file);

    const opened = new NodeSqliteWaitlistStore(file, { fingerprintKey: keyA });
    await opened.close();
    const after = rawRows(file);
    const kept = (rows: Record<string, unknown>[]): unknown[] => rows.map(({ email, platform, notice_id, created_at, updated_at }) => [email, platform, notice_id, created_at, updated_at]);
    eq('every row keeps email, platform, notice id, created_at and updated_at', kept(after), kept(before));
    const byEmail = new Map(LEGACY_ROWS.map((row) => [row.email, row]));
    eq(
      'every row is converted: no consent, a ticked opt-out a withdrawal at updated_at, and the opt-out column is gone',
      after.map((row) => [row.email, row.updates_opt_in, row.updates_consent_at, row.updates_consent_notice_id, row.updates_withdrawn_at, 'updates_opt_out' in row]),
      before.map((row) => {
        const legacyRow = byEmail.get(row.email as (typeof LEGACY_ROWS)[number]['email']);
        return [row.email, 0, null, null, legacyRow?.optedOut ? legacyRow.updatedAt : null, false];
      }),
    );

    const consenting = new NodeSqliteWaitlistStore(file, { fingerprintKey: keyA });
    await consenting.setUpdates('una@example.com', true, T0);
    await consenting.close();
    const consented = rawRows(file);
    const reopened = new NodeSqliteWaitlistStore(file, { fingerprintKey: keyA });
    await reopened.close();
    eq('reopening converts nothing again: a migrated row keeps the consent written since', rawRows(file), consented);
    check('  ... which is consent under written-request', consented.some((row) => row.email === 'una@example.com' && row.updates_opt_in === 1 && row.updates_consent_notice_id === WRITTEN_REQUEST_NOTICE_ID));
  });

  section('SQLite waitlist: on a row with consent fields the opt-out column decides nothing, and it is dropped on open');

  await inTempDir('opt-out-column', async (dir) => {
    const file = path.join(dir, 'waitlist.db');
    const store = new NodeSqliteWaitlistStore(file, { fingerprintKey: keyA });
    await store.upsert(signup('yes@example.com', 'ios', T0));
    await store.upsert(signup('stopped@example.com', 'ios', T0 + 1));
    await store.upsert(signup('stopped@example.com', 'ios', T0 + 2, false));
    const written = await store.export();
    await store.close();
    // A file from the time every write also set the column, with the column saying the opposite.
    const older = new DatabaseSync(file);
    readdOptOutColumn(older);
    older.exec("UPDATE waitlist SET updates_opt_out = CASE updates_opt_in WHEN 1 THEN 1 ELSE 0 END");
    older.close();
    eq('the read-only reader takes consent from the consent fields', readWaitlistFile(file), written);
    const reopened = new NodeSqliteWaitlistStore(file, { fingerprintKey: keyA });
    eq('  ... and so does the store', await reopened.export(), written);
    eq('  ... so only the person who said yes may be sent news', (await reopened.export({ updatesOk: true })).map((row) => row.email), ['yes@example.com']);
    await reopened.close();
    check('the open dropped the column', rawRows(file).every((row) => !('updates_opt_out' in row)), JSON.stringify(rawRows(file)));
  });
}

/** How `call` ends: `rejected`, `resolved`, or `threw: …` when it throws before returning a promise. */
async function outcomeOf(call: () => Promise<unknown>): Promise<string> {
  let pending: Promise<unknown>;
  try {
    pending = call();
  } catch (err) {
    return `threw: ${messageOf(err)}`;
  }
  return pending.then(
    () => 'resolved',
    () => 'rejected',
  );
}

/** Every usage-store call with arguments that reach the database. */
function usageCalls(usage: UsageStore & UsageRecordKeeping): [string, () => Promise<unknown>][] {
  return [
    ['credit', () => usage.credit('dev-a', { promptTokens: 1, completionTokens: 1, totalTokens: 2 })],
    ['read', () => usage.read('dev-a')],
    ['admit', () => usage.admit(admitParams('r2', 'dev-a'))],
    ['unitAvailable', () => usage.unitAvailable({ deviceId: 'dev-a', kind: 'generate', now: T0, deviceLimit: 5 })],
    ['refund', () => usage.refund('r1')],
    ['settle', () => usage.settle('r1', { outcome: 'delivered', now: T0 })],
    ['recordCost', () => usage.recordCost('r1', { state: 'resolved', costUsd: 1 })],
    ['listUnresolvedCostRows', () => usage.listUnresolvedCostRows({ now: T0, stalePendingAfterMs: HOUR_MS, maxAgeMs: DAY_MS, limit: 10 })],
    ['summary', () => usage.summary({ days: 1, now: T0 })],
    ['purgeLedger', () => usage.purgeLedger(utcDay(T0))],
    ['purgeIdleUsage', () => usage.purgeIdleUsage(utcDay(T0))],
    ['deviceRecords', () => usage.deviceRecords('dev-a')],
    ['deleteDeviceRecords', () => usage.deleteDeviceRecords('dev-a')],
    ['close', () => usage.close()],
  ];
}

/** A failure inside a usage-store call must reach the caller as a rejection: callers such as the
 *  scheduled purge only `.catch` the returned promise, so a synchronous throw escapes them. */
async function failureRejectsTests(): Promise<void> {
  section('Usage stores: a call that fails rejects, never throws');

  const unknownReason = { outcome: 'failed' as const, failureReason: 'not_a_code' as FailureReason, now: T0 };
  for (const [label, usage] of [
    ['in-memory', new InMemoryUsageStore({ now: () => T0 })],
    ['sqlite', new NodeSqliteUsageStore(':memory:', { now: () => T0 })],
  ] as const) {
    await usage.admit(admitParams('r1', 'dev-a'));
    const outcome = await outcomeOf(() => usage.settle('r1', unknownReason));
    check(`${label}: settle with an unknown failure reason rejects`, outcome === 'rejected', outcome);
    await usage.close();
  }

  const closed = new NodeSqliteUsageStore(':memory:', { now: () => T0 });
  await closed.close();
  for (const [method, call] of usageCalls(closed)) {
    const outcome = await outcomeOf(call);
    check(`sqlite: ${method} on a closed store rejects`, outcome === 'rejected', outcome);
  }
}

/** `firestoreKey` names stored documents, so its output for any key is fixed for good: an encoding
 *  change would orphan every document written under the old id. */
function firestoreKeyTests(): void {
  section('firestoreKey: document ids never change');

  const golden: [string, string][] = [
    ['dev-A9', 'dev-A9'],
    ['a/b', 'a%2Fb'],
    ['.', '%2E'],
    ['..', '%2E%2E'],
    ['__x__', '%5F%5Fx%5F%5F'],
    ['%', '%25'],
    ['', '%'],
    ["!~*'()", '%21%7E%2A%27%28%29'],
    ['é', '%C3%A9'],
    ['', '%EE%80%80'],
    ['😀', '%F0%9F%98%80'],
  ];
  for (const [key, id] of golden) {
    check(`firestoreKey(${JSON.stringify(key)}) is ${id}`, firestoreKey(key) === id, firestoreKey(key));
  }
  for (const lone of ['\uD83D', '\uDE00']) {
    let thrown: unknown;
    try {
      firestoreKey(lone);
    } catch (err) {
      thrown = err;
    }
    check(`firestoreKey(${JSON.stringify(lone)}) refuses a lone surrogate`, thrown instanceof URIError, messageOf(thrown));
  }
}

export async function runStoreConformanceTests(): Promise<void> {
  firestoreKeyTests();
  await failureRejectsTests();
  section('Store conformance: in-memory');
  await runStoreConformance(inMemoryBackend);
  section('Store conformance: sqlite (through openStores)');
  await runStoreConformance(sqliteBackend());
  await negativeControlTests();
  await factoryTests();
  await waitlistStorageTests();
}
