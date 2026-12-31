/**
 * Admission core and identity acceptance (public-generation-server chain-3). Scaffolded here by chain-1
 * (task 2.5, pre-registered in acceptance.ts); chain-3 fills it in — this module is
 * chain-3's alone to edit.
 *
 * Covers the route-agnostic primitives: the slot controller (specs/server-admission-control "A device
 * runs at most one generation at a time", "Global concurrency caps protect the server"), the refusal
 * bodies ("Every refusal is a structured, user-facing ApiError"), the device verifier seam
 * (specs/generation-server "Device-identity middleware") and the operator credit check ("The server
 * refuses admission when the operator's provider credit is exhausted"). Route wiring is tested by
 * the route suites.
 */
import { ApiError, DeviceIdError, ServiceRefusalCode, type GenerationEvent } from '@whim/contract';
import { caught, check, eq, section } from './harness';
import { createApp } from '../src/app';
import { loadServerConfig } from '../src/config';
import type { Pipeline } from '../src/pipeline';
import { createProviderBreaker, type ProviderBreaker } from '../src/admission/provider-breaker';
import { modelFailureOf } from '../src/model-failure';
import { OpenRouterCreditError, OpenRouterNetworkError } from '../src/openrouter';
import { defaultModelRoster } from '../src/generation/model';
import { ScriptedModelClient, type ScriptedTurn } from './scripted-model';
import { captureLogs, withMessage } from './log-capture';
import { PROTOCOL_HEADERS, RecordingUsageStore, TIMED_OUT, creditsResponse, healthyCredits, within } from './route-doubles';
import { log } from '../src/logger';
import {
  createSlotController,
  DEFAULT_MAX_CONCURRENT_PROBES,
  type AcquireResult,
  type LineEntry,
  type LineOutcome,
  type LineTicket,
  type SlotController,
  type SlotHandle,
  type SlotKind,
  type SlotRefusalReason,
} from '../src/admission/slots';
import {
  REFUSAL_HINTS,
  budgetExhaustedRefusal,
  breakerRefusal,
  consentRequiredRefusal,
  contentPolicyRefusal,
  nothingLeftRefusal,
  dailyLimitRefusal,
  deviceBusyRefusal,
  payloadTooLargeRefusal,
  policyUnavailableRefusal,
  serverBusyCeilingRefusal,
  serverBusyRefusal,
  providerUnavailableRefusal,
  slotRefusal,
  updateRequiredRefusal,
  type ServiceRefusal,
} from '../src/admission/refusals';
import { shapeOnlyVerifier } from '../src/device-identity';
import {
  BALANCE_LOW_MESSAGE,
  BALANCE_UNREADABLE_MESSAGE,
  BALANCE_UNREADABLE_MS,
  checkCredit,
  createOpenRouterCreditTransport,
  invalidateCreditCache,
  type CreditLookupResponse,
  type CreditTransport,
} from '../src/admission/credit';

// ---------------------------------------------------------------------------------------------
// Async helpers (local: wave-2 chains must not edit harness.ts)
// ---------------------------------------------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SETTLE_GUARD_MS = 2000;

/** Awaits `promise` under a ref'd guard timer, so a promise that never settles fails a named check
 *  instead of silently ending the process. */
async function settle<T>(promise: Promise<T>): Promise<{ settled: true; value: T } | { settled: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<{ settled: false }>((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), SETTLE_GUARD_MS);
  });
  try {
    return await Promise.race([promise.then((value) => ({ settled: true as const, value })), guard]);
  } finally {
    clearTimeout(timer);
  }
}

async function settledValue<T>(name: string, promise: Promise<T>): Promise<T | undefined> {
  const outcome = await settle(promise);
  check(`${name} settles`, outcome.settled, `did not settle within ${SETTLE_GUARD_MS}ms`);
  return outcome.settled ? outcome.value : undefined;
}

// ---------------------------------------------------------------------------------------------
// Slots
// ---------------------------------------------------------------------------------------------

function acquireOk(controller: SlotController, kind: SlotKind, deviceId: string) {
  const result = controller.acquire(kind, deviceId);
  return result.ok ? result.handle : undefined;
}

function refusalOf(controller: SlotController, kind: SlotKind, deviceId: string): SlotRefusalReason | 'admitted' {
  const result = controller.acquire(kind, deviceId);
  if (result.ok) {
    result.handle.release();
    return 'admitted';
  }
  return result.reason;
}

function runSlotBasics(): void {
  const slots = createSlotController({ maxConcurrentGenerations: 3, maxConcurrentUnary: 2 });

  const a = acquireOk(slots, 'generate', 'device-a');
  check('a device with no running generation is admitted', a !== undefined);
  eq('a second concurrent generation from the same device is refused device_busy', refusalOf(slots, 'generate', 'device-a'), 'device_busy');
  eq('a refused acquire takes no slot', slots.counts().generations, 1);
  eq('another device is not affected by device-a being busy', refusalOf(slots, 'generate', 'device-b'), 'admitted');
  eq('a device running a generation can still make a unary call', refusalOf(slots, 'unary', 'device-a'), 'admitted');

  a?.release();
  eq('a finished generation frees the device', refusalOf(slots, 'generate', 'device-a'), 'admitted');
  eq('all slots are free again', slots.counts(), { generations: 0, queued: 0, unary: 0, probes: 0, draining: false });
}

function runGlobalCaps(): void {
  const slots = createSlotController({ maxConcurrentGenerations: 3, maxConcurrentUnary: 2 });
  const running = ['device-1', 'device-2', 'device-3'].map((d) => acquireOk(slots, 'generate', d));
  check('three generations from three devices run under a cap of 3', running.every((h) => h !== undefined));
  eq('a fourth device is refused at the generation cap', refusalOf(slots, 'generate', 'device-4'), 'at_capacity');
  eq('the capacity refusal takes no slot', slots.counts().generations, 3);
  eq('a busy device at the cap is refused device_busy, not at_capacity (order)', refusalOf(slots, 'generate', 'device-1'), 'device_busy');
  eq('unary calls are not bounded by the generation cap', refusalOf(slots, 'unary', 'device-4'), 'admitted');

  running[1]?.release();
  eq('capacity returns when a generation ends', refusalOf(slots, 'generate', 'device-4'), 'admitted');

  const u1 = acquireOk(slots, 'unary', 'device-x');
  const u2 = acquireOk(slots, 'unary', 'device-x');
  check('two unary calls run under a unary cap of 2, even from one device', u1 !== undefined && u2 !== undefined);
  eq('a third unary call is refused at the unary cap', refusalOf(slots, 'unary', 'device-y'), 'at_capacity');
  eq('generations are not bounded by the unary cap', refusalOf(slots, 'generate', 'device-5'), 'admitted');
  u1?.release();
  eq('unary capacity returns when a call ends', refusalOf(slots, 'unary', 'device-y'), 'admitted');

  // The /healthz/sse probe has its OWN pool (specs/server-deployment "An anonymous stream probe
  // verifies proxy flushing"): anonymous probe traffic must not be able to wedge the paid unary
  // pool, and a full probe pool must not refuse a clarify call.

  // The cap is configuration (`WHIM_LIMIT_PROBE_CONCURRENCY`), like every sibling cap — a
  // controller built with a different one honours it, and still keeps the pool separate.
  const wideProbes = createSlotController({ maxConcurrentGenerations: 1, maxConcurrentUnary: 1, maxConcurrentProbes: 4 });
  const fourProbes = Array.from({ length: 4 }, () => acquireOk(wideProbes, 'probe', 'healthz-probe'));
  check('a configured probe cap of 4 admits four probes', fourProbes.every((h) => h !== undefined));
  eq('the fifth is refused at the configured cap', refusalOf(wideProbes, 'probe', 'healthz-probe'), 'at_capacity');
  eq('a configured probe cap still consumes no unary slots', wideProbes.counts().unary, 0);
  fourProbes.forEach((h) => h?.release());

  const probed = createSlotController({ maxConcurrentGenerations: 1, maxConcurrentUnary: 1 });
  const probeHandles = Array.from({ length: DEFAULT_MAX_CONCURRENT_PROBES }, () => acquireOk(probed, 'probe', 'healthz-probe'));
  check('the probe pool admits up to its own cap', probeHandles.every((h) => h !== undefined));
  eq('probes do not consume unary slots', probed.counts().unary, 0);
  eq('the probe pool is counted separately', probed.counts().probes, DEFAULT_MAX_CONCURRENT_PROBES);
  eq('one probe past the cap is refused at_capacity', refusalOf(probed, 'probe', 'healthz-probe'), 'at_capacity');
  eq('a full probe pool still admits a unary call', refusalOf(probed, 'unary', 'device-p'), 'admitted');
  const heldUnaryProbe = acquireOk(probed, 'unary', 'device-q');
  check('setup: the one unary slot is held', heldUnaryProbe !== undefined);
  eq('a full unary pool still admits nothing extra to the probe pool', refusalOf(probed, 'probe', 'healthz-probe'), 'at_capacity');
  probeHandles[0]?.release();
  eq('probe capacity returns when a probe ends', refusalOf(probed, 'probe', 'healthz-probe'), 'admitted');
  probed.startDraining();
  eq('a probe is refused while draining', refusalOf(probed, 'probe', 'healthz-probe'), 'draining');
}

function runIdempotentRelease(): void {
  const slots = createSlotController({ maxConcurrentGenerations: 2, maxConcurrentUnary: 1 });
  const a = acquireOk(slots, 'generate', 'device-a');
  acquireOk(slots, 'generate', 'device-b');
  a?.release();
  a?.release();
  eq('releasing one handle twice frees exactly one generation slot', slots.counts().generations, 1);
  eq('the freed slot is taken by a new device', refusalOf(slots, 'generate', 'device-c'), 'admitted');
  acquireOk(slots, 'generate', 'device-c');
  eq('the double release did not free a second slot', refusalOf(slots, 'generate', 'device-d'), 'at_capacity');

  const mine = createSlotController({ maxConcurrentGenerations: 3, maxConcurrentUnary: 1 });
  const first = acquireOk(mine, 'generate', 'device-a');
  first?.release();
  const second = acquireOk(mine, 'generate', 'device-a');
  first?.release();
  eq("a stale handle's late release does not free the device's newer generation", refusalOf(mine, 'generate', 'device-a'), 'device_busy');
  eq('the newer generation still counts', mine.counts().generations, 1);
  second?.release();

  const u = acquireOk(slots, 'unary', 'device-a');
  u?.release();
  u?.release();
  acquireOk(slots, 'unary', 'device-b');
  eq('releasing a unary handle twice frees exactly one unary slot', refusalOf(slots, 'unary', 'device-c'), 'at_capacity');
}

function runDraining(): void {
  const slots = createSlotController({ maxConcurrentGenerations: 3, maxConcurrentUnary: 3 });
  const held = acquireOk(slots, 'generate', 'device-a');
  const heldUnary = acquireOk(slots, 'unary', 'device-b');
  slots.startDraining();
  check('the controller reports draining', slots.isDraining() && slots.counts().draining);
  eq('a new generation is refused while draining', refusalOf(slots, 'generate', 'device-c'), 'draining');
  eq('a new unary call is refused while draining', refusalOf(slots, 'unary', 'device-c'), 'draining');
  eq('drain state precedes device exclusivity (order)', refusalOf(slots, 'generate', 'device-a'), 'draining');

  held?.release();
  held?.release();
  heldUnary?.release();
  eq('held slots release safely, exactly once, after drain began', slots.counts(), { generations: 0, queued: 0, unary: 0, probes: 0, draining: true });
  eq('draining is one-way: an emptied controller still refuses', refusalOf(slots, 'generate', 'device-a'), 'draining');
}

// ---------------------------------------------------------------------------------------------
// The generation line (beta-1 D8)
// ---------------------------------------------------------------------------------------------

function lineController(maxQueuedGenerations: number): SlotController {
  return createSlotController({ maxConcurrentGenerations: 1, maxConcurrentUnary: 1, maxQueuedGenerations });
}

function slotOf(entry: LineEntry): SlotHandle | undefined {
  return entry.kind === 'slot' ? entry.handle : undefined;
}

function ticketOf(entry: LineEntry): LineTicket | undefined {
  return entry.kind === 'line' ? entry.ticket : undefined;
}

function entryKind(entry: LineEntry): string {
  return entry.kind === 'refused' ? `refused ${entry.reason}` : entry.kind;
}

/** The ticket's outcome, bounded: `left`/`draining`/`slot`, or `unsettled`. */
async function outcomeOf(name: string, ticket: LineTicket | undefined): Promise<LineOutcome | undefined> {
  if (!ticket) return undefined;
  return settledValue(name, ticket.outcome);
}

function outcomeKind(outcome: LineOutcome | undefined): string {
  if (!outcome) return 'unsettled';
  return outcome.ok ? 'slot' : outcome.reason;
}

async function runLineOrder(): Promise<void> {
  const slots = lineController(3);
  const a = slotOf(slots.acquireInLine('device-a'));
  check('a free slot with nobody waiting is taken at once', a !== undefined);
  const b = ticketOf(slots.acquireInLine('device-b'));
  const c = ticketOf(slots.acquireInLine('device-c'));
  eq('with every slot busy, two generations join the line in arrival order', [b?.position(), c?.position()], [1, 2]);
  eq('the line holds two, the one slot is still held', [slots.counts().queued, slots.counts().generations], [2, 1]);
  eq('a waiting device is busy: a second generation of its own is refused', entryKind(slots.acquireInLine('device-b')), 'refused device_busy');
  eq('a waiting device is busy for the synchronous acquire too', refusalOf(slots, 'generate', 'device-c'), 'device_busy');
  eq('the synchronous acquire does not jump the line', refusalOf(slots, 'generate', 'device-z'), 'at_capacity');

  a?.release();
  const bOutcome = await outcomeOf('the head of the line', b);
  eq('releasing the slot hands it to the one that joined first', outcomeKind(bOutcome), 'slot');
  eq('the other moves up to the head', c?.position(), 1);
  eq('the handed slot counts as running', [slots.counts().generations, slots.counts().queued], [1, 1]);

  a?.release();
  eq('a second release of the same handle hands nothing over', [c?.position(), slots.counts().generations], [1, 1]);

  if (bOutcome?.ok) bOutcome.handle.release();
  const cOutcome = await outcomeOf('the second in line', c);
  eq('the next release hands the slot to the next in line', outcomeKind(cOutcome), 'slot');
  eq('the line is empty and one slot is held', [slots.counts().generations, slots.counts().queued], [1, 0]);
  if (cOutcome?.ok) cOutcome.handle.release();
  eq('everything is free again', [slots.counts().generations, slots.counts().queued], [0, 0]);
}

async function runLineLeave(): Promise<void> {
  const slots = lineController(5);
  const running = slotOf(slots.acquireInLine('device-a'));
  const waiting = ['device-b', 'device-c', 'device-d', 'device-e'].map((device) => ticketOf(slots.acquireInLine(device)));
  const heard: number[][] = waiting.map(() => []);
  waiting.forEach((ticket, i) => ticket?.onMove((position) => heard[i].push(position)));

  waiting[1]?.leave();
  eq('the one that left settles as left', outcomeKind(await outcomeOf('the waiter that left', waiting[1])), 'left');
  eq('it no longer has a place', waiting[1]?.position(), 0);
  eq('everyone behind it moves up', waiting.map((t) => t?.position()), [1, 0, 2, 3]);
  eq('each of them hears its new position once; the one ahead hears nothing', heard, [[], [], [2], [3]]);
  eq('the line shrank by one', slots.counts().queued, 3);
  eq('the device that left is free to generate again', entryKind(slots.acquireInLine('device-c')), 'line');

  waiting[1]?.leave();
  eq('leaving twice changes nothing', slots.counts().queued, 4);

  running?.release();
  eq('the head still gets the slot after the line changed', outcomeKind(await outcomeOf('the head', waiting[0])), 'slot');
}

async function runLineHandoffRace(): Promise<void> {
  // The head gives up in the very turn the slot is handed to it: the slot must reach the next
  // waiter, never sit with a ticket nobody will run.
  {
    const slots = lineController(3);
    const running = slotOf(slots.acquireInLine('device-a'));
    const b = ticketOf(slots.acquireInLine('device-b'));
    const c = ticketOf(slots.acquireInLine('device-c'));
    running?.release();
    b?.leave();
    eq('a head that leaves as the slot reaches it settles as left', outcomeKind(await outcomeOf('the head that left at handoff', b)), 'left');
    eq('the slot passes on to the next waiter', outcomeKind(await outcomeOf('the next waiter', c)), 'slot');
    eq('exactly one slot is held and nobody waits', [slots.counts().generations, slots.counts().queued], [1, 0]);
  }

  // Nobody else waits: the slot goes back to free.
  {
    const slots = lineController(3);
    const running = slotOf(slots.acquireInLine('device-a'));
    const b = ticketOf(slots.acquireInLine('device-b'));
    running?.release();
    b?.leave();
    await outcomeOf('the lone head that left at handoff', b);
    eq('with nobody behind it, the slot is free again', [slots.counts().generations, slots.counts().queued], [0, 0]);
    eq('and a new device takes it at once', entryKind(slots.acquireInLine('device-c')), 'slot');
  }

  // The slot was already delivered, and the holder gives up before using it (a refusal that came
  // after the handoff): leave() gives it back.
  {
    const slots = lineController(3);
    const running = slotOf(slots.acquireInLine('device-a'));
    const b = ticketOf(slots.acquireInLine('device-b'));
    const c = ticketOf(slots.acquireInLine('device-c'));
    running?.release();
    eq('setup: the head was handed the slot', outcomeKind(await outcomeOf('the head', b)), 'slot');
    b?.leave();
    eq('leaving after delivery gives the slot to the next waiter', outcomeKind(await outcomeOf('the next waiter', c)), 'slot');
    eq('still exactly one slot held', slots.counts().generations, 1);
  }
}

async function runLineBoundsAndDrain(): Promise<void> {
  const slots = lineController(2);
  const running = slotOf(slots.acquireInLine('device-a'));
  const waiting = [ticketOf(slots.acquireInLine('device-b')), ticketOf(slots.acquireInLine('device-c'))];
  eq('a line of two is full with two waiting', entryKind(slots.acquireInLine('device-d')), 'refused at_capacity');
  eq('the refused one takes no place', slots.counts().queued, 2);
  eq('the refused device is not left busy', entryKind(slots.acquireInLine('device-d')), 'refused at_capacity');

  slots.startDraining();
  const outcomes = await Promise.all(waiting.map((ticket, i) => outcomeOf(`waiter ${i + 1} under drain`, ticket)));
  eq('a drain sends every waiter away without a slot', outcomes.map(outcomeKind), ['draining', 'draining']);
  eq('the line is empty; the running generation keeps its slot', [slots.counts().queued, slots.counts().generations], [0, 1]);
  eq('new generations are refused as draining', entryKind(slots.acquireInLine('device-e')), 'refused draining');
  running?.release();
  eq('releasing after the drain hands nothing to anyone', [slots.counts().queued, slots.counts().generations], [0, 0]);

  const noLine = lineController(0);
  slotOf(noLine.acquireInLine('device-a'));
  eq('with no line configured, a busy server refuses at once', entryKind(noLine.acquireInLine('device-b')), 'refused at_capacity');

  check('a negative line length is refused', (await caught(() => { lineController(-1); })) instanceof RangeError);
}

// ---------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------

const AT_2200_UTC = Date.UTC(2026, 8, 14, 22, 0, 0);

/** Internal identifiers a user-facing hint must never carry: snake_case or camelCase tokens, env
 *  variable or header names, the provider, numbers (limits, dollar amounts), or a refusal code. */
function internalIdentifierIn(hint: string): string | undefined {
  const patterns: Array<[string, RegExp]> = [
    ['snake_case token', /\b[a-z]+_[a-z_]+\b/i],
    ['camelCase token', /\b[a-z]+[A-Z]\w*\b/],
    ['env variable', /WHIM_|OPENROUTER|API_KEY|NODE_ENV/],
    ['header name', /x-whim/i],
    ['provider name', /openrouter|deepseek|anthropic|openai|gemini|claude|gpt/i],
    ['number or amount', /[\d$]/],
  ];
  const hit = patterns.find(([, re]) => re.test(hint));
  if (hit) return hit[0];
  return ServiceRefusalCode.options.find((code) => hint.includes(code));
}

function runRefusals(): void {
  const clock = () => AT_2200_UTC;
  const cases: Array<{ name: string; refusal: ServiceRefusal; status: number; code: ServiceRefusalCode; retryAfter?: string }> = [
    { name: 'payload_too_large', refusal: payloadTooLargeRefusal(), status: 413, code: 'payload_too_large' },
    { name: 'daily_limit', refusal: dailyLimitRefusal(clock), status: 429, code: 'daily_limit', retryAfter: '7200' },
    { name: 'device_busy', refusal: deviceBusyRefusal(), status: 429, code: 'device_busy' },
    { name: 'server_busy (capacity)', refusal: serverBusyRefusal(), status: 429, code: 'server_busy' },
    { name: 'server_busy (global ceiling)', refusal: serverBusyCeilingRefusal(clock), status: 429, code: 'server_busy', retryAfter: '7200' },
    { name: 'content_policy', refusal: contentPolicyRefusal(), status: 422, code: 'content_policy' },
    { name: 'nothing left to make', refusal: nothingLeftRefusal(), status: 422, code: 'content_policy' },
    { name: 'policy_unavailable', refusal: policyUnavailableRefusal(), status: 503, code: 'policy_unavailable' },
    { name: 'budget_exhausted', refusal: budgetExhaustedRefusal(), status: 503, code: 'budget_exhausted' },
    { name: 'provider_unavailable', refusal: providerUnavailableRefusal(), status: 503, code: 'provider_unavailable' },
    { name: 'update_required', refusal: updateRequiredRefusal(), status: 426, code: 'update_required' },
    { name: 'consent_required', refusal: consentRequiredRefusal(), status: 403, code: 'consent_required' },
  ];

  for (const c of cases) {
    const { refusal } = c;
    const api = ApiError.safeParse(refusal.body);
    const code = ServiceRefusalCode.safeParse(refusal.body.error);
    check(`${c.name}: body validates as ApiError with a ServiceRefusalCode`, api.success && code.success && refusal.body.error === c.code);
    eq(`${c.name}: status`, refusal.status, c.status);
    const leak = internalIdentifierIn(refusal.body.hint);
    check(`${c.name}: hint is free of internal identifiers`, refusal.body.hint.length > 0 && leak === undefined, leak);
    const retryAfterLabel = c.retryAfter ? 'is ' + c.retryAfter + 's at 22:00:00 UTC' : 'is absent';
    eq(`${c.name}: Retry-After ${retryAfterLabel}`, refusal.headers['Retry-After'], c.retryAfter);
  }

  const covered = new Set(cases.map((c) => c.code));
  check('every ServiceRefusalCode has a builder', ServiceRefusalCode.options.every((code) => covered.has(code)));

  eq('provider_unavailable carries Retry-After exactly when given a window, in whole seconds', [breakerRefusal(45).headers, providerUnavailableRefusal().headers], [{ 'Retry-After': '45' }, {}]);

  const onlyKnowable = [deviceBusyRefusal(), serverBusyRefusal(), dailyLimitRefusal(clock)].map((r) => 'Retry-After' in r.headers);
  eq('of device_busy, concurrency server_busy and daily_limit, only daily_limit carries Retry-After', onlyKnowable, [false, false, true]);

  const midnight = Date.UTC(2026, 8, 15, 0, 0, 0);
  eq('exactly at UTC midnight the next reset is a full day away', dailyLimitRefusal(() => midnight).headers['Retry-After'], '86400');
  eq('a fraction of a second before midnight rounds up to 1s, never 0', dailyLimitRefusal(() => midnight - 1).headers['Retry-After'], '1');
  eq('Retry-After rounds up, so a client never retries early', dailyLimitRefusal(() => AT_2200_UTC + 500).headers['Retry-After'], '7200');

  // slotRefusal is a thin dispatcher over the SAME builders `runRefusals`' cases already exercise
  // above — cross-check against those builders' own hints, never a second copy of the hint text.
  const fromSlots: Array<[SlotRefusalReason, ServiceRefusal, ServiceRefusal]> = [
    ['device_busy', slotRefusal('device_busy'), deviceBusyRefusal()],
    ['at_capacity', slotRefusal('at_capacity'), serverBusyRefusal()],
    ['draining', slotRefusal('draining'), serverBusyRefusal()],
  ];
  for (const [reason, fromSlot, direct] of fromSlots) {
    eq(`slot refusal (${reason}): status matches the direct builder`, fromSlot.status, direct.status);
    eq(`slot refusal (${reason}): code matches the direct builder`, fromSlot.body.error, direct.body.error);
    eq(`slot refusal (${reason}): hint matches the direct builder verbatim`, fromSlot.body.hint, direct.body.hint);
    eq(`slot refusal (${reason}): no Retry-After`, Object.keys(fromSlot.headers).length, 0);
  }
}

// ---------------------------------------------------------------------------------------------
// Device verifier
// ---------------------------------------------------------------------------------------------

async function runVerifier(): Promise<void> {
  const uuid = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

  const missing = await shapeOnlyVerifier.verify(new Headers());
  check('missing x-whim-device → 400 missing_device_id, non-empty hint', !missing.ok && missing.status === 400 && missing.body.error === 'missing_device_id' && missing.body.hint.length > 0);
  check('the missing-header body validates as DeviceIdError and ApiError', !missing.ok && DeviceIdError.safeParse(missing.body).success && ApiError.safeParse(missing.body).success);

  const empty = await shapeOnlyVerifier.verify(new Headers({ 'x-whim-device': '' }));
  check('an empty x-whim-device is treated as missing', !empty.ok && empty.body.error === 'missing_device_id');

  for (const bad of ['not-a-uuid', `${uuid}0`, `x${uuid}`, '3f2504e0-4f89-41d3-9a0c-0305e82c330g']) {
    const refused = await shapeOnlyVerifier.verify(new Headers({ 'x-whim-device': bad }));
    check(
      `malformed x-whim-device "${bad}" → 400 invalid_device_id, non-empty hint`,
      !refused.ok && refused.status === 400 && refused.body.error === 'invalid_device_id' && refused.body.hint.length > 0,
    );
  }

  eq('a UUID is verified as the device id', await shapeOnlyVerifier.verify(new Headers({ 'x-whim-device': uuid })), { ok: true, deviceId: uuid });
  const upper = uuid.toUpperCase();
  eq('an upper-case UUID is accepted as today', await shapeOnlyVerifier.verify(new Headers({ 'x-whim-device': upper })), { ok: true, deviceId: upper });
}

// ---------------------------------------------------------------------------------------------
// Operator credit
// ---------------------------------------------------------------------------------------------

const keyBody = (limitRemaining: unknown): string =>
  JSON.stringify({ data: { label: 'sk-or-v1-abc...xyz', limit: 50, usage: 1, limit_remaining: limitRemaining } });

/** The balance half of a check's options, at the configured defaults. */
const BALANCE = { balanceFloorUsd: 1, balanceAlertUsd: 5, logger: log };

/** Answers every key lookup with `next()`; counts calls. */
function answeringTransport(next: () => Promise<CreditLookupResponse>): CreditTransport & { calls: number } {
  const transport = {
    calls: 0,
    lookupKey() {
      transport.calls++;
      return next();
    },
    lookupCredits: healthyCredits,
  };
  return transport;
}

/** Holds every lookup open until the test resolves it. */
function heldTransport(): CreditTransport & { held: Array<Deferred<CreditLookupResponse>> } {
  const held: Array<Deferred<CreditLookupResponse>> = [];
  return {
    held,
    lookupKey() {
      const d = deferred<CreditLookupResponse>();
      held.push(d);
      return d.promise;
    },
    lookupCredits: healthyCredits,
  };
}

const ok200 = (limitRemaining: unknown): Promise<CreditLookupResponse> => Promise.resolve({ status: 200, bodyText: keyBody(limitRemaining) });

async function runCreditDecisions(): Promise<void> {
  const t0 = AT_2200_UTC;
  let now = t0;
  const clock = () => now;
  const ttlMs = 60_000;
  const floorUsd = 0.5;

  invalidateCreditCache();
  const low = answeringTransport(() => ok200(0.1));
  eq('limit_remaining 0.10 under a 0.50 floor refuses budget_exhausted', await checkCredit({ transport: low, clock, ttlMs, floorUsd, ...BALANCE }), { ok: false, reason: 'budget_exhausted' });

  invalidateCreditCache();
  const atFloor = answeringTransport(() => ok200(0.5));
  eq('limit_remaining exactly at the floor is not below it', await checkCredit({ transport: atFloor, clock, ttlMs, floorUsd, ...BALANCE }), { ok: true });

  invalidateCreditCache();
  const unlimited = answeringTransport(() => ok200(null));
  const unlimitedFirst = await checkCredit({ transport: unlimited, clock, ttlMs, floorUsd: 1e9, ...BALANCE });
  now = t0 + ttlMs;
  const unlimitedRequeried = await checkCredit({ transport: unlimited, clock, ttlMs, floorUsd: 1e9, ...BALANCE });
  eq('a key with no limit (null) never refuses, cached or re-queried', [unlimitedFirst, unlimitedRequeried], [{ ok: true }, { ok: true }]);
  eq('the unlimited key was re-queried after the TTL', unlimited.calls, 2);

  invalidateCreditCache();
  now = t0;
  const plenty = answeringTransport(() => ok200(5));
  const first = await checkCredit({ transport: plenty, clock, ttlMs, floorUsd, ...BALANCE });
  now = t0 + ttlMs - 1;
  const second = await checkCredit({ transport: plenty, clock, ttlMs, floorUsd, ...BALANCE });
  eq('two admissions inside the TTL both pass', [first, second], [{ ok: true }, { ok: true }]);
  eq('two admissions inside the TTL query the key endpoint once', plenty.calls, 1);
  now = t0 + ttlMs;
  await checkCredit({ transport: plenty, clock, ttlMs, floorUsd, ...BALANCE });
  eq('an admission at the TTL boundary re-queries', plenty.calls, 2);

  invalidateCreditCache();
  now = t0;
  let remaining = 0.1;
  const toppedUp = answeringTransport(() => ok200(remaining));
  await checkCredit({ transport: toppedUp, clock, ttlMs, floorUsd, ...BALANCE });
  remaining = 40;
  now = t0 + 10;
  eq('a cached below-floor value keeps refusing inside the TTL', await checkCredit({ transport: toppedUp, clock, ttlMs, floorUsd, ...BALANCE }), { ok: false, reason: 'budget_exhausted' });
  eq('the cached refusal made no second lookup', toppedUp.calls, 1);

  invalidateCreditCache();
  now = t0;
  let credit = 5;
  const refilled = answeringTransport(() => ok200(credit));
  await checkCredit({ transport: refilled, clock, ttlMs, floorUsd, ...BALANCE });
  credit = 0;
  now = t0 + 1;
  invalidateCreditCache();
  eq('after invalidateCreditCache() the next check re-queries inside the TTL and sees the new value', await checkCredit({ transport: refilled, clock, ttlMs, floorUsd, ...BALANCE }), { ok: false, reason: 'budget_exhausted' });
  eq('invalidation forced exactly one extra lookup', refilled.calls, 2);
}

async function runCreditFailOpen(): Promise<void> {
  const clock = () => AT_2200_UTC;
  const ttlMs = 60_000;
  const floorUsd = 0.5;
  const failures: Array<[string, () => Promise<CreditLookupResponse>, string]> = [
    ['a transport error', () => Promise.reject(new TypeError('fetch failed')), 'transport_error'],
    ['a non-2xx status', () => Promise.resolve({ status: 500, bodyText: keyBody(0) }), 'http_status'],
    ['a 401 whose body would refuse', () => Promise.resolve({ status: 401, bodyText: keyBody(0) }), 'http_status'],
    ['an unparseable body', () => Promise.resolve({ status: 200, bodyText: '<html>bad gateway</html>' }), 'malformed_body'],
    ['a body without limit_remaining', () => Promise.resolve({ status: 200, bodyText: JSON.stringify({ data: { limit: 50 } }) }), 'malformed_body'],
    ['a non-numeric limit_remaining', () => Promise.resolve({ status: 200, bodyText: keyBody('0.10') }), 'malformed_body'],
    ['a non-object body', () => Promise.resolve({ status: 200, bodyText: 'null' }), 'malformed_body'],
  ];
  for (const [name, answer, failure] of failures) {
    invalidateCreditCache();
    const transport = answeringTransport(answer);
    eq(`${name} fails open with its warning flag set`, await checkCredit({ transport, clock, ttlMs, floorUsd, ...BALANCE }), { ok: true, lookupFailed: failure });
  }

  invalidateCreditCache();
  let broken = true;
  const flaky = answeringTransport(() => (broken ? Promise.reject(new Error('ECONNRESET')) : ok200(0.1)));
  await checkCredit({ transport: flaky, clock, ttlMs, floorUsd, ...BALANCE });
  broken = false;
  eq('a failed lookup caches nothing: the next check re-queries and can refuse', await checkCredit({ transport: flaky, clock, ttlMs, floorUsd, ...BALANCE }), { ok: false, reason: 'budget_exhausted' });
  eq('the failed and the retried lookup were two calls', flaky.calls, 2);

  invalidateCreditCache();
  let now = AT_2200_UTC;
  let lookupBroken = false;
  const stale = answeringTransport(() => (lookupBroken ? Promise.reject(new Error('timeout')) : ok200(0.1)));
  await checkCredit({ transport: stale, clock: () => now, ttlMs, floorUsd, ...BALANCE });
  now += ttlMs;
  lookupBroken = true;
  eq(
    'a failed re-query after expiry fails open rather than reusing the stale below-floor value',
    await checkCredit({ transport: stale, clock: () => now, ttlMs, floorUsd, ...BALANCE }),
    { ok: true, lookupFailed: 'transport_error' },
  );
}

async function runCreditConcurrency(): Promise<void> {
  const clock = () => AT_2200_UTC;
  const ttlMs = 60_000;
  const floorUsd = 0.5;

  invalidateCreditCache();
  const shared = heldTransport();
  const a = checkCredit({ transport: shared, clock, ttlMs, floorUsd, ...BALANCE });
  const b = checkCredit({ transport: shared, clock, ttlMs, floorUsd, ...BALANCE });
  eq('two concurrent checks with an empty cache share one in-flight lookup', shared.held.length, 1);
  shared.held[0]?.resolve({ status: 200, bodyText: keyBody(0.1) });
  eq(
    'both concurrent checks get the shared lookup result',
    [await settledValue('concurrent check a', a), await settledValue('concurrent check b', b)],
    [{ ok: false, reason: 'budget_exhausted' }, { ok: false, reason: 'budget_exhausted' }],
  );

  invalidateCreditCache();
  const raced = heldTransport();
  const before = checkCredit({ transport: raced, clock, ttlMs, floorUsd, ...BALANCE });
  invalidateCreditCache();
  const after = checkCredit({ transport: raced, clock, ttlMs, floorUsd, ...BALANCE });
  eq('a check after invalidation does not join the lookup that started before it', raced.held.length, 2);
  raced.held[1]?.resolve({ status: 200, bodyText: keyBody(0.1) });
  eq('the post-invalidation check sees its own lookup', await settledValue('post-invalidation check', after), { ok: false, reason: 'budget_exhausted' });
  raced.held[0]?.resolve({ status: 200, bodyText: keyBody(100) });
  eq('the pre-invalidation check still settles with its own lookup', await settledValue('pre-invalidation check', before), { ok: true });
  eq(
    'a lookup that started before invalidation cannot overwrite the newer cached value when it lands late',
    await settledValue('check after the late landing', checkCredit({ transport: raced, clock, ttlMs, floorUsd, ...BALANCE })),
    { ok: false, reason: 'budget_exhausted' },
  );
  eq('that last check was served from the cache', raced.held.length, 2);
  invalidateCreditCache();
}

/** A transport whose key always has plenty of limit left and whose account is `balance()`; counts the
 *  balance lookups. */
function accountTransport(balance: () => Promise<CreditLookupResponse>): CreditTransport & { lookups: number } {
  const transport = {
    lookups: 0,
    lookupKey: () => ok200(40),
    lookupCredits() {
      transport.lookups++;
      return balance();
    },
  };
  return transport;
}

/** The account's real balance (#321), beside a key that always passes its own check. */
async function runAccountBalance(): Promise<void> {
  const t0 = AT_2200_UTC;
  let now = t0;
  const clock = () => now;
  const ttlMs = 60_000;
  const check1 = (transport: CreditTransport) => checkCredit({ transport, clock, ttlMs, floorUsd: 0.5, ...BALANCE });
  const refused = { ok: false, reason: 'budget_exhausted' };

  invalidateCreditCache();
  eq('plenty of key limit on an account under $1 refuses budget_exhausted', await check1(accountTransport(async () => creditsResponse(0.9))), refused);
  invalidateCreditCache();
  eq('an account at exactly $1 is not below the floor', await check1(accountTransport(async () => creditsResponse(1))), { ok: true });
  invalidateCreditCache();
  eq('an overdrawn account refuses', await check1(accountTransport(async () => creditsResponse(-0.4))), refused);

  invalidateCreditCache();
  const cached = accountTransport(async () => creditsResponse(60));
  await check1(cached);
  now = t0 + ttlMs - 1;
  await check1(cached);
  eq('the balance is looked up once inside the TTL', cached.lookups, 1);
  now = t0 + ttlMs;
  await check1(cached);
  eq('  ... and again after it', cached.lookups, 2);
  invalidateCreditCache();
  await check1(cached);
  eq('  ... and at once after a 402 invalidated it', cached.lookups, 3);

  const failures: Array<[string, () => Promise<CreditLookupResponse>, string]> = [
    ['a transport error', () => Promise.reject(new TypeError('fetch failed')), 'transport_error'],
    // The body recorded on 2026-12-28 for a key OpenRouter does not know.
    ['a refused key', async () => ({ status: 401, bodyText: '{"error":{"message":"User not found.","code":401}}' }), 'http_status'],
    ['a body without total_usage', async () => ({ status: 200, bodyText: '{"data":{"total_credits":100}}' }), 'malformed_body'],
    ['a balance sent as strings', async () => ({ status: 200, bodyText: '{"data":{"total_credits":"100","total_usage":"99.9"}}' }), 'malformed_body'],
  ];
  for (const [name, balance, failure] of failures) {
    invalidateCreditCache();
    eq(`${name} on the balance lookup admits, saying which lookup failed`, await check1(accountTransport(balance)), { ok: true, balanceLookupFailed: failure });
  }
  invalidateCreditCache();
  const emptyKey: CreditTransport = { lookupKey: () => ok200(0.1), lookupCredits: () => Promise.reject(new Error('timeout')) };
  eq('an unreadable balance does not open the gate for a key that is out of limit', await check1(emptyKey), refused);
  invalidateCreditCache();
  const emptyAccount: CreditTransport = { lookupKey: () => Promise.reject(new Error('timeout')), lookupCredits: async () => creditsResponse(0.2) };
  eq('an unreadable key limit does not open it for an empty account', await check1(emptyAccount), refused);
  invalidateCreditCache();
}

/** The two log lines the "credit running low" alert matches. */
async function runBalanceAlerts(): Promise<void> {
  let now = AT_2200_UTC;
  const check1 = (transport: CreditTransport) => checkCredit({ transport, clock: () => now, ttlMs: 60_000, floorUsd: 0.5, ...BALANCE });
  const linesDuring = async (work: () => Promise<unknown>, message: string): Promise<Record<string, unknown>[]> => {
    const capture = captureLogs();
    try {
      await work();
    } finally {
      capture.stop();
    }
    return withMessage(capture, message);
  };

  invalidateCreditCache();
  const low = accountTransport(async () => creditsResponse(4.99));
  const lowLines = await linesDuring(async () => {
    eq('an account between $1 and $5 still admits', await check1(low), { ok: true });
    await check1(low);
  }, BALANCE_LOW_MESSAGE);
  eq('  ... and logs one low-balance line per lookup, not per check', lowLines.map((r) => [r.scope, r.balanceUsd, r.alertBelowUsd]), [['credit', 4.99, 5]]);
  invalidateCreditCache();
  eq('an account at $5 logs none', (await linesDuring(() => check1(accountTransport(async () => creditsResponse(5))), BALANCE_LOW_MESSAGE)).length, 0);

  let broken = true;
  const flaky = accountTransport(() => (broken ? Promise.reject(new Error('timeout')) : Promise.resolve(creditsResponse(60))));
  const unreadableAfter = async (ms: number): Promise<number> => {
    now += ms;
    return (await linesDuring(() => check1(flaky), BALANCE_UNREADABLE_MESSAGE)).length;
  };
  invalidateCreditCache();
  eq('the first failed balance lookup is not an outage', await unreadableAfter(0), 0);
  eq('nor is one short of the limit', await unreadableAfter(BALANCE_UNREADABLE_MS - 1), 0);
  eq('lookups failing for the whole limit log that the balance is unreadable', await unreadableAfter(1), 1);
  broken = false;
  eq('a lookup that works ends the run', await unreadableAfter(60_000), 0);
  broken = true;
  eq('  ... so the next failure starts a new one', await unreadableAfter(60_000), 0);
  invalidateCreditCache();
}

async function runCreditTransport(): Promise<void> {
  const clock = () => AT_2200_UTC;
  const requests: Array<{ url: string; method: string | undefined; authorization: string | null; hasSignal: boolean }> = [];
  let status = 200;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method,
      authorization: new Headers(init?.headers).get('authorization'),
      hasSignal: init?.signal instanceof AbortSignal,
    });
    return new Response(String(input).endsWith('/credits') ? creditsResponse(60).bodyText : keyBody(12.5), { status });
  }) as typeof globalThis.fetch;

  invalidateCreditCache();
  const transport = createOpenRouterCreditTransport({ apiKey: 'sk-test-key', fetchFn });
  eq('the real transport admits on a healthy key', await checkCredit({ transport, clock, ttlMs: 60_000, floorUsd: 0.5, ...BALANCE }), { ok: true });
  eq('it GETs the key record and the account credits with the operator key, each under a signal', requests, [
    { url: 'https://openrouter.ai/api/v1/key', method: 'GET', authorization: 'Bearer sk-test-key', hasSignal: true },
    { url: 'https://openrouter.ai/api/v1/credits', method: 'GET', authorization: 'Bearer sk-test-key', hasSignal: true },
  ]);

  invalidateCreditCache();
  status = 402;
  eq('a non-2xx from the real transport fails open', await checkCredit({ transport, clock, ttlMs: 60_000, floorUsd: 0.5, ...BALANCE }), { ok: true, lookupFailed: 'http_status', balanceLookupFailed: 'http_status' });

  invalidateCreditCache();
  const hanging = ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })) as typeof globalThis.fetch;
  const bounded = createOpenRouterCreditTransport({ apiKey: 'sk-test-key', fetchFn: hanging, timeoutMs: 20 });
  eq(
    'hanging endpoints are cut off by the lookup timeout and fail open',
    await settledValue('hanging lookup', checkCredit({ transport: bounded, clock, ttlMs: 60_000, floorUsd: 0.5, ...BALANCE })),
    { ok: true, lookupFailed: 'transport_error', balanceLookupFailed: 'transport_error' },
  );
  invalidateCreditCache();
}

export async function runAdmissionTests(): Promise<void> {
  section('Admission core and identity');

  section('  slots');
  runSlotBasics();
  runGlobalCaps();
  runIdempotentRelease();
  runDraining();

  section('  the generation line');
  await runLineOrder();
  await runLineLeave();
  await runLineHandoffRace();
  await runLineBoundsAndDrain();

  section('  refusals');
  runRefusals();

  section('  device verifier');
  await runVerifier();

  section('  operator credit');
  await runCreditDecisions();
  await runCreditFailOpen();
  await runCreditConcurrency();
  await runAccountBalance();
  await runBalanceAlerts();
  await runCreditTransport();

  section('  provider breaker at admission');
  await runBreakerAdmission();
}

// ---------------------------------------------------------------------------------------------
// The provider breaker at admission (generation-reliability D8, specs/server-admission-control
// "An open provider breaker refuses admission", "Admission checks run in a fixed order...")
// ---------------------------------------------------------------------------------------------

const BREAKER_DEVICE = 'e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e5';
const BREAKER_BODY = { prompt: 'a tip splitter' };
const BREAKER_ROSTER = defaultModelRoster('vendor/rewrite-a', 'vendor/engineer-a');

interface BreakerRig {
  app: ReturnType<typeof createApp>;
  usage: RecordingUsageStore;
  model: ScriptedModelClient;
  slots: SlotController;
  slotAcquires: () => number;
  creditLookups: () => number;
  pipelineRuns: () => number;
  breaker: ProviderBreaker;
  advance(ms: number): void;
}

/** The real app on the real routes, with a breaker the test opens by feeding it four real
 *  upstream failures. Every resource a wrongly admitted request would touch is observable: the
 *  ledger, the slot controller, the credit endpoint, the scripted model and the pipeline. */
function breakerRig(open: boolean, probe: () => Promise<void> = () => Promise.reject(new Error('the admission rig expects no probe')), turns: ScriptedTurn[] = []): BreakerRig {
  let now = Date.UTC(2026, 0, 15, 12, 0, 0);
  const breaker = createProviderBreaker({
    failures: 4,
    windowMs: 180_000,
    cooldownMs: 60_000,
    clock: () => now,
    log: log.child({ scope: 'admission-test-breaker' }),
    probe,
  });
  if (open) {
    for (let i = 0; i < 4; i++) breaker.record(modelFailureOf(new OpenRouterNetworkError('provider down', undefined, 503)));
    now += 20_000;
  }
  const usage = new RecordingUsageStore();
  const model = new ScriptedModelClient(BREAKER_ROSTER, turns);
  const inner = createSlotController({ maxConcurrentGenerations: 3, maxConcurrentUnary: 3 });
  let slotAcquires = 0;
  const slots: SlotController = {
    acquire: (kind, deviceId): AcquireResult => {
      slotAcquires++;
      return inner.acquire(kind, deviceId);
    },
    acquireInLine: (deviceId): LineEntry => {
      slotAcquires++;
      return inner.acquireInLine(deviceId);
    },
    startDraining: () => inner.startDraining(),
    isDraining: () => inner.isDraining(),
    counts: () => inner.counts(),
  };
  let creditLookups = 0;
  const creditTransport: CreditTransport = {
    lookupKey: async () => {
      creditLookups++;
      return { status: 200, bodyText: keyBody(5) };
    },
    lookupCredits: healthyCredits,
  };
  let pipelineRuns = 0;
  const pipeline: Pipeline = {
    run(): AsyncIterable<GenerationEvent> {
      pipelineRuns++;
      return { [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }) };
    },
  };
  invalidateCreditCache();
  const app = createApp({
    pipeline,
    usageStore: usage,
    model,
    roster: BREAKER_ROSTER,
    config: { ...loadServerConfig({}), now: () => now },
    slots,
    creditTransport,
    providerBreaker: breaker,
  });
  return {
    app,
    usage,
    model,
    slots,
    slotAcquires: () => slotAcquires,
    creditLookups: () => creditLookups,
    pipelineRuns: () => pipelineRuns,
    breaker,
    advance: (ms) => {
      now += ms;
    },
  };
}

function postBreaker(rig: BreakerRig, route: string, body: unknown): Promise<Response | typeof TIMED_OUT> {
  return within(
    Promise.resolve(
      rig.app.request(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-whim-device': BREAKER_DEVICE, ...PROTOCOL_HEADERS },
        body: JSON.stringify(body),
      }),
    ),
  );
}

async function runBreakerAdmission(): Promise<void> {
  for (const route of ['/v1/generate', '/v1/clarify', '/v1/rewrite']) {
    const rig = breakerRig(true);
    const res = await postBreaker(rig, route, BREAKER_BODY);
    if (res === TIMED_OUT) {
      check(`${route}: an open breaker answers`, false, 'no response');
      continue;
    }
    const body = ApiError.safeParse(await res.json());
    eq(`${route}: an open breaker refuses 503`, res.status, 503);
    eq(
      `${route}: ... with provider_unavailable and the provider hint, a valid ApiError`,
      body.success ? [body.data.error, body.data.hint] : body.error.message,
      ['provider_unavailable', REFUSAL_HINTS.provider_unavailable],
    );
    eq(`${route}: ... and Retry-After the 40 s left of a 60 s cooldown opened 20 s ago`, res.headers.get('retry-after'), '40');
    eq(`${route}: no daily unit consumed and no ledger row admitted`, rig.usage.admitted.length, 0);
    eq(`${route}: no slot acquired, none held`, [rig.slotAcquires(), rig.slots.counts().generations, rig.slots.counts().unary], [0, 0, 0]);
    eq(`${route}: the credit endpoint was not queried although the credit cache is empty`, rig.creditLookups(), 0);
    eq(`${route}: no model call, no pipeline run`, [rig.model.requests.length, rig.pipelineRuns()], [0, 0]);
  }

  {
    const rig = breakerRig(true);
    rig.slots.startDraining();
    const res = await postBreaker(rig, '/v1/clarify', BREAKER_BODY);
    eq('an open breaker is checked before drain state: provider_unavailable, not server_busy', res === TIMED_OUT ? res : ((await res.json()) as ApiError).error, 'provider_unavailable');
  }

  {
    const rig = breakerRig(true);
    const res = await postBreaker(rig, '/v1/clarify', { notAPrompt: true });
    eq('body validation comes before the breaker: a malformed body is still a 400', res === TIMED_OUT ? res : res.status, 400);
  }

  {
    const rig = breakerRig(true);
    rig.advance(15_000);
    const res = await postBreaker(rig, '/v1/rewrite', BREAKER_BODY);
    eq('the Retry-After counts down with the clock: 15 s later it reads 25', res === TIMED_OUT ? res : res.headers.get('retry-after'), '25');
  }

  {
    let probes = 0;
    const rig = breakerRig(true, () => {
      probes++;
      return Promise.resolve();
    });
    rig.advance(40_000);
    const res = await postBreaker(rig, '/v1/generate', BREAKER_BODY);
    if (res === TIMED_OUT) {
      check('a request after the cooldown is answered', false, 'no response');
    } else {
      await res.body?.cancel();
      eq('the first request after the cooldown probes once, and a completed probe lets it through', [res.status, probes, rig.usage.admitted.length], [200, 1, 1]);
    }
  }

  {
    let probes = 0;
    const rig = breakerRig(true, () => {
      probes++;
      return Promise.reject(new OpenRouterNetworkError('bad gateway', undefined, 502));
    });
    rig.advance(40_000);
    const res = await postBreaker(rig, '/v1/clarify', BREAKER_BODY);
    eq('a probe that fails refuses the request with the full cooldown as Retry-After', res === TIMED_OUT ? res : [res.status, res.headers.get('retry-after')], [503, '60']);
    eq('... having probed once and admitted nothing', [probes, rig.usage.admitted.length, rig.slotAcquires(), rig.creditLookups()], [1, 0, 0, 0]);
  }

  {
    const rig = breakerRig(false);
    const res = await postBreaker(rig, '/v1/generate', BREAKER_BODY);
    if (res === TIMED_OUT) {
      check('a closed breaker lets generate through', false, 'no response');
    } else {
      await res.body?.cancel();
      eq('a closed breaker admits: a ledger row, and the credit check still made', [res.status, rig.usage.admitted.length, rig.creditLookups()], [200, 1, 1]);
    }
  }
  await runBreakerNonUpstreamProbe();
  await runBreakerRequestLine();
}

async function runBreakerNonUpstreamProbe(): Promise<void> {
  let probes = 0;
  const rig = breakerRig(true, () => {
    probes++;
    return Promise.reject(new OpenRouterCreditError('out of credit'));
  });
  rig.advance(40_000);
  const res = await postBreaker(rig, '/v1/generate', BREAKER_BODY);
  if (res === TIMED_OUT) {
    check('a request after a 402 probe is answered', false, 'no response');
  } else {
    await res.body?.cancel();
    eq('a probe the provider answered 402 closes the breaker: the request goes on to the credit check and is admitted', [res.status, probes, rig.creditLookups(), rig.usage.admitted.length], [200, 1, 1, 1]);
    const next = await postBreaker(rig, '/v1/generate', BREAKER_BODY);
    if (next !== TIMED_OUT) await next.body?.cancel();
    eq('... and the next request needs no probe', [next === TIMED_OUT ? next : next.status, probes], [200, 1]);
  }
}

async function runBreakerRequestLine(): Promise<void> {
  section('  the request line tells a breaker refusal from a mid-call provider_unavailable');

  for (const route of ['/v1/generate', '/v1/clarify', '/v1/rewrite']) {
    const rig = breakerRig(true);
    const capture = captureLogs();
    const res = await postBreaker(rig, route, BREAKER_BODY);
    capture.stop();
    if (res !== TIMED_OUT) await res.body?.cancel();
    eq(
      `${route}: an open-breaker refusal's request line carries refusedBy breaker, with the 503 and the code`,
      withMessage(capture, 'request').map((l) => [l.status, l.error, l.refusedBy]),
      [[503, 'provider_unavailable', 'breaker']],
    );
  }

  {
    const rig = breakerRig(false, undefined, [{ role: 'clarify', deltas: [], error: new OpenRouterNetworkError('provider down', undefined, 503) }]);
    const capture = captureLogs();
    const res = await postBreaker(rig, '/v1/clarify', BREAKER_BODY);
    capture.stop();
    if (res !== TIMED_OUT) await res.body?.cancel();
    eq(
      'a clarify call that failed upstream mid-call: the same 503 and code on the request line, no refusedBy',
      withMessage(capture, 'request').map((l) => [l.status, l.error, 'refusedBy' in l]),
      [[503, 'provider_unavailable', false]],
    );
  }
}
