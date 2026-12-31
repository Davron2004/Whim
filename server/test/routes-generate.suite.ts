/**
 * Generate route acceptance (public-generation-server chain-10). Scaffolded here by chain-1
 * (task 2.5, pre-registered in acceptance.ts); chain-10 fills it in — this module is
 * chain-10's alone to edit.
 *
 * Covers `/v1/generate`'s admission (specs/server-admission-control "Admission checks run in a
 * fixed order", "A device runs at most one generation at a time", "Global concurrency caps protect
 * the server", "Per-device daily limits reset at UTC midnight", "Global daily ceilings bound total
 * spend", "The server refuses admission when the operator's provider credit is exhausted"), the
 * route-level content-policy scenarios (specs/content-policy), the stream's single teardown path on
 * every ending, ledger settlement and cost resolution, the mid-run `402` ending
 * (specs/generation-pipeline), and the data-directory scan (specs/generation-server "Server state
 * is the usage store and user-sent reports").
 *
 * Every wait is bounded: a stream read or a condition poll that never completes fails its check by
 * name instead of hanging the suite.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { check, caught, eq, section } from './harness';
import { ScriptedModelClient } from './scripted-model';
import { readSseResponse } from './sse-reader';
import { createApp } from '../src/app';
import { loadServerConfig, type ServerConfig } from '../src/config';
import { createStubPipeline, type Pipeline } from '../src/pipeline';
import { NodeSqliteUsageStore, type RequestOutcome } from '../src/usage-store';
import { NodeSqliteReportStore } from '../src/reports/store';
import {
  createSlotController,
  type AcquireResult,
  type LineEntry,
  type SlotController,
  type SlotHandle,
  type SlotKind,
} from '../src/admission/slots';
import { invalidateCreditCache, type CreditLookupResponse, type CreditTransport } from '../src/admission/credit';
import { cachedPolicy, ModelContentPolicy, type ContentPolicy } from '../src/policy';
import { InFlightGenerations, type LineClock } from '../src/routes/generate';
import { REFUSAL_HINTS, serverBusyCeilingRefusal, serverBusyRefusal } from '../src/admission/refusals';
import { captureLogs, withMessage } from './log-capture';
import { ResolveTracker, type GenerationStats, type UsageAndCostTransport } from '../src/usage/resolve';
import { CREDIT_EXHAUSTED_REASON, EXPIRED_REASON, GENERIC_INTERNAL_ERROR_REASON, GenerationMachine, PROVIDER_UNAVAILABLE_REASON, type Clock, type RunTrace } from '../src/generation/machine';
import { OpenRouterAuthError, OpenRouterCreditError, OpenRouterNetworkError, OpenRouterRateLimitError } from '../src/openrouter';
import { defaultModelRoster, type ModelClient, type ModelRoster } from '../src/generation/model';
import {
  ControlledModelClient,
  PROTOCOL_HEADERS,
  RecordingUsageStore,
  STALL,
  TIMED_OUT,
  healthyCredits,
  machinePipeline,
  waitFor,
  within,
} from './route-doubles';
import {
  ApiError,
  GenerationEvent,
  MAX_DECLARED_FIELDS,
  PROTOCOL_HEADER,
  REQUEST_ID_HEADER,
  ServiceRefusalCode,
  type GenerateRequest,
  type Usage,
  type WireAppRecord,
} from '@whim/contract';

const DEVICE_A = 'a0a0a0a0-a0a0-40a0-80a0-a0a0a0a0a0a0';
const DEVICE_B = 'b0b0b0b0-b0b0-40b0-80b0-b0b0b0b0b0b0';
const DEVICE_C = 'c0c0c0c0-c0c0-40c0-80c0-c0c0c0c0c0c0';
const ROSTER: ModelRoster = defaultModelRoster('vendor/rewrite-g', 'vendor/engineer-g');
/** 22:00:00 UTC — two hours to the reset, so every knowable `Retry-After` is exactly 7200. */
const AT_2200_UTC = Date.UTC(2026, 0, 15, 22, 0, 0);
const PROMPT = { prompt: 'a tip splitter' };
const RUN_USAGE: Usage = { promptTokens: 40, completionTokens: 60, totalTokens: 100 };
const RESULT_APP: WireAppRecord = {
  name: 'Tip Splitter',
  source: "import { defineApp, Screen, Text } from 'vc-sdk'; export default defineApp({ render: () => <Screen><Text>Tip</Text></Screen> });",
  bundle: '(()=>{})();',
  manifest: { capabilities: [] },
  schema: {},
};
const FAST_RESOLVE_BOUNDS = { maxAttempts: 1, totalBudgetMs: 2000, retryDelayMs: 0, perAttemptTimeoutMs: 500 };
const WAIT_MS = 5000;

// ─── Local doubles (route-specific, not shared) ─────────────────────────────

/** Counts every acquire, and every release of each slot handed out at once. A place in the line
 *  passes through unwrapped: the line tests read the controller's own counts instead. */
class SlotSpy {
  acquires = 0;
  readonly releaseCalls: number[] = [];
  readonly controller: SlotController;

  constructor(private readonly inner: SlotController) {
    this.controller = {
      acquire: (kind, deviceId) => this.acquire(kind, deviceId),
      acquireInLine: (deviceId) => this.acquireInLine(deviceId),
      startDraining: () => inner.startDraining(),
      isDraining: () => inner.isDraining(),
      counts: () => inner.counts(),
    };
  }

  get generations(): number {
    return this.inner.counts().generations;
  }

  get queued(): number {
    return this.inner.counts().queued;
  }

  private acquire(kind: SlotKind, deviceId: string): AcquireResult {
    this.acquires++;
    const result = this.inner.acquire(kind, deviceId);
    return result.ok ? { ok: true, handle: this.counted(result.handle) } : result;
  }

  private acquireInLine(deviceId: string): LineEntry {
    this.acquires++;
    const entry = this.inner.acquireInLine(deviceId);
    return entry.kind === 'slot' ? { kind: 'slot', handle: this.counted(entry.handle) } : entry;
  }

  private counted(handle: SlotHandle): SlotHandle {
    const index = this.releaseCalls.push(0) - 1;
    const release = (): void => {
      this.releaseCalls[index]++;
      handle.release();
    };
    return { kind: handle.kind, deviceId: handle.deviceId, release };
  }
}

/** Yields `usage` then a `result` at once. */
function immediatePipeline(): Pipeline {
  return {
    async *run(): AsyncIterable<GenerationEvent> {
      yield { type: 'usage', usage: RUN_USAGE };
      yield { type: 'result', app: RESULT_APP };
    },
  };
}

/** Each run emits a `stage` event and then holds until `releaseOne()` lets it finish with
 *  `usage` + `result`, or its signal aborts (it then stops, as a conforming pipeline does). When
 *  `generationId` is set, the run records it on the trace before holding, as a model call would. */
class HeldPipeline implements Pipeline {
  runs = 0;
  /** The prompt of every run, in the order the runs started. */
  readonly started: string[] = [];
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly generationId?: string) {}

  async *run(request: GenerateRequest, signal?: AbortSignal, trace?: RunTrace): AsyncIterable<GenerationEvent> {
    this.runs++;
    this.started.push(request.prompt);
    if (this.generationId) trace?.generationIds.push(this.generationId);
    yield { type: 'stage', stage: 'plan', status: 'start' };
    await this.hold(signal);
    if (signal?.aborted) return;
    yield { type: 'usage', usage: RUN_USAGE };
    yield { type: 'result', app: RESULT_APP };
  }

  releaseOne(): void {
    this.waiting.shift()?.();
  }

  private hold(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      this.waiting.push(resolve);
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
  }
}

/** A non-conforming pipeline that ignores its signal: it holds until `release()`, then emits a
 *  full `usage` + `result` envelope regardless of any abort. */
class SignalIgnoringPipeline implements Pipeline {
  private releaseGate: () => void = () => undefined;
  private readonly gate = new Promise<void>((resolve) => {
    this.releaseGate = resolve;
  });

  async *run(): AsyncIterable<GenerationEvent> {
    yield { type: 'stage', stage: 'plan', status: 'start' };
    await this.gate;
    yield { type: 'usage', usage: RUN_USAGE };
    yield { type: 'result', app: RESULT_APP };
  }

  release(): void {
    this.releaseGate();
  }
}

/** The structural `402` `isCreditExhaustedError` detects, as `OpenRouterCreditError` carries. */
class FakeProviderCreditError extends Error {
  readonly status = 402;
}

/** A credit transport answering `limits` in order (the last one repeats), counting lookups. */
function sequencedCreditTransport(limits: ReadonlyArray<number | null>): { transport: CreditTransport; lookups: () => number } {
  let lookups = 0;
  return {
    lookups: () => lookups,
    transport: {
      async lookupKey(): Promise<CreditLookupResponse> {
        const limit = limits[Math.min(lookups, limits.length - 1)];
        lookups++;
        return { status: 200, bodyText: JSON.stringify({ data: { limit_remaining: limit } }) };
      },
      lookupCredits: healthyCredits,
    },
  };
}

/** A stats transport answering fixed records by generation id, counting every fetch. */
function statsTransport(records: Readonly<Record<string, GenerationStats>>): { transport: UsageAndCostTransport; fetches: () => number } {
  let fetches = 0;
  return {
    fetches: () => fetches,
    transport: {
      async fetchStats(generationId: string): Promise<GenerationStats | null> {
        fetches++;
        return records[generationId] ?? null;
      },
    },
  };
}

function modelPolicy(modelClient: ModelClient, timeoutMs = 5000): ContentPolicy {
  return cachedPolicy(new ModelContentPolicy({ modelClient, rewriteModelId: ROSTER.rewrite.model, categories: 'test category', timeoutMs }));
}


/** A clock whose timers fire only when the test says so. */
class ManualTimerClock implements Clock {
  private readonly timers: Array<() => void> = [];

  now(): number {
    return AT_2200_UTC;
  }

  setTimer(_delayMs: number, onFire: () => void): () => void {
    this.timers.push(onFire);
    return () => {
      const index = this.timers.indexOf(onFire);
      if (index >= 0) this.timers.splice(index, 1);
    };
  }

  fireAll(): void {
    for (const fire of this.timers.splice(0)) fire();
  }
}

/** The generation line's clock: time moves only when the test advances it. */
class ManualLineClock implements LineClock {
  private at = 0;
  private readonly timers = new Set<{ due: number; fire: () => void }>();

  now(): number {
    return this.at;
  }

  setTimer(delayMs: number, onFire: () => void): () => void {
    const timer = { due: this.at + delayMs, fire: onFire };
    this.timers.add(timer);
    return () => {
      this.timers.delete(timer);
    };
  }

  /** Moves time on by `ms`, firing every timer that falls due, earliest first. */
  advance(ms: number): void {
    this.at += ms;
    const due = [...this.timers].filter((t) => t.due <= this.at).sort((a, b) => a.due - b.due);
    for (const timer of due) {
      this.timers.delete(timer);
      timer.fire();
    }
  }
}

/** Reads a generation stream one event at a time, every read bounded. */
class StreamEvents {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private readonly ready: GenerationEvent[] = [];
  private buffer = '';
  private ended = false;

  constructor(res: Response) {
    this.reader = res.body!.getReader();
  }

  /** The next event, `undefined` once the stream has ended, or `TIMED_OUT`. */
  async next(): Promise<GenerationEvent | undefined | typeof TIMED_OUT> {
    while (this.ready.length === 0 && !this.ended) {
      const chunk = await within(this.reader.read());
      if (chunk === TIMED_OUT) return TIMED_OUT;
      if (chunk.done) {
        this.ended = true;
        break;
      }
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
      const blocks = this.buffer.split('\n\n');
      this.buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const data = block.split('\n').find((line) => line.startsWith('data: '));
        if (data) this.ready.push(GenerationEvent.parse(JSON.parse(data.slice('data: '.length))));
      }
    }
    return this.ready.shift();
  }

  /** Every event left, to the end of the stream (`TIMED_OUT` if it never ends). */
  async rest(): Promise<GenerationEvent[] | typeof TIMED_OUT> {
    const events: GenerationEvent[] = [];
    for (;;) {
      const event = await this.next();
      if (event === TIMED_OUT) return TIMED_OUT;
      if (event === undefined) return events;
      events.push(event);
    }
  }

  cancel(): Promise<void> {
    return this.reader.cancel();
  }
}

// ─── App harness ─────────────────────────────────────────────────────────────

interface HarnessOpts {
  pipeline?: Pipeline;
  config?: Partial<ServerConfig>;
  slots?: SlotController;
  policy?: ContentPolicy;
  creditTransport?: CreditTransport;
  resolveTransport?: UsageAndCostTransport;
  usageStore?: RecordingUsageStore;
  lineClock?: LineClock;
}

interface Harness {
  app: ReturnType<typeof createApp>;
  usageStore: RecordingUsageStore;
  slots: SlotSpy;
  inFlight: InFlightGenerations;
  tracker: ResolveTracker;
}

function harness(opts: HarnessOpts = {}): Harness {
  const config: ServerConfig = { ...loadServerConfig({}), now: () => AT_2200_UTC, ...opts.config };
  const usageStore = opts.usageStore ?? new RecordingUsageStore();
  const slots = new SlotSpy(
    opts.slots ??
      createSlotController({
        maxConcurrentGenerations: config.maxConcurrentGenerations,
        maxConcurrentUnary: config.maxConcurrentUnary,
        maxQueuedGenerations: config.queueMax,
      }),
  );
  const inFlight = new InFlightGenerations();
  const tracker = new ResolveTracker();
  const app = createApp({
    pipeline: opts.pipeline ?? immediatePipeline(),
    usageStore,
    config,
    slots: slots.controller,
    policy: opts.policy,
    creditTransport: opts.creditTransport,
    resolver: { transport: opts.resolveTransport, tracker, bounds: FAST_RESOLVE_BOUNDS },
    inFlight,
    lineClock: opts.lineClock,
  });
  return { app, usageStore, slots, inFlight, tracker };
}

/** Bounded: admission that never answers fails loudly, naming the route, instead of leaving the
 *  suite on a promise only an unref'd timer (a policy timeout, say) could settle. */
async function postJson(app: Harness['app'], route: string, body: unknown, deviceId: string, signal?: AbortSignal): Promise<Response> {
  const res = await within(
    Promise.resolve(
      app.request(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-whim-device': deviceId, ...PROTOCOL_HEADERS },
        body: typeof body === 'string' ? body : JSON.stringify(body),
        signal,
      }),
    ),
  );
  if (res === TIMED_OUT) throw new Error(`POST ${route} did not answer within ${WAIT_MS} ms`);
  return res;
}

function postGenerate(app: Harness['app'], body: unknown, deviceId: string, signal?: AbortSignal): Promise<Response> {
  return postJson(app, '/v1/generate', body, deviceId, signal);
}

async function expectRefusal(
  label: string,
  res: Response,
  status: number,
  code: ServiceRefusalCode,
  retryAfter: string | null,
): Promise<void> {
  eq(`${label}: status`, res.status, status);
  const streamOpened = (res.headers.get('content-type') ?? '').includes('text/event-stream');
  check(`${label}: no SSE stream opened`, !streamOpened);
  // An admitted stream's body never ends on its own: give it back rather than wait on it forever.
  const body = ApiError.safeParse(streamOpened ? await res.body?.cancel() : await res.json());
  check(`${label}: body validates as ApiError`, body.success);
  const error = body.success ? body.data.error : undefined;
  check(`${label}: code is in ServiceRefusalCode`, ServiceRefusalCode.safeParse(error).success);
  eq(`${label}: refusal code`, error, code);
  eq(`${label}: Retry-After`, res.headers.get('retry-after'), retryAfter);
}

/** Reads until `needle` appears in the decoded text (or the stream ends). */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes(needle)) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text;
}

async function readToEnd(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return text;
    text += decoder.decode(chunk.value, { stream: true });
  }
}

function terminalCount(text: string): number {
  return (text.match(/^event: (result|failure)$/gm) ?? []).length;
}

async function readEvents(label: string, res: Response): Promise<GenerationEvent[]> {
  const read = await within(readSseResponse(res));
  check(`${label}: the stream ended`, read !== TIMED_OUT);
  return read === TIMED_OUT ? [] : read.events.map((e) => e.data);
}

// ─── Admission order ─────────────────────────────────────────────────────────

async function testCreditComesFirst(): Promise<void> {
  section('Generate admission: the operator credit check comes before drain, slots and daily units');

  const cases: { label: string; limitGenerationsPerDeviceDay: number; occupy: (slots: SlotController) => unknown }[] = [
    { label: 'credit exhausted + draining', limitGenerationsPerDeviceDay: 15, occupy: (slots) => slots.startDraining() },
    { label: 'credit exhausted + at the generation cap', limitGenerationsPerDeviceDay: 15, occupy: (slots) => slots.acquire('generate', DEVICE_B) },
    { label: 'credit exhausted + daily limit exhausted', limitGenerationsPerDeviceDay: 0, occupy: () => undefined },
  ];
  for (const { label, limitGenerationsPerDeviceDay, occupy } of cases) {
    invalidateCreditCache();
    const inner = createSlotController({ maxConcurrentGenerations: 1, maxConcurrentUnary: 1 });
    occupy(inner);
    const config: Partial<ServerConfig> = { minCreditUsd: 0.5, limitGenerationsPerDeviceDay };
    const classifier = new ScriptedModelClient(ROSTER, []);
    const pipeline = new HeldPipeline();
    const credit = sequencedCreditTransport([0.1]);
    const h = harness({ pipeline, slots: inner, config, creditTransport: credit.transport, policy: modelPolicy(classifier) });

    await expectRefusal(label, await postGenerate(h.app, PROMPT, DEVICE_A), 503, 'budget_exhausted', null);
    eq(`${label}: no slot acquire was attempted`, h.slots.acquires, 0);
    eq(`${label}: no classifier call`, classifier.requests.length, 0);
    eq(`${label}: the pipeline never ran`, pipeline.runs, 0);
    eq(`${label}: no daily unit consumed`, await h.usageStore.generationUnits(AT_2200_UTC), 0);
  }

  // Exhausted credit with room everywhere else is still refused before a slot is taken.
  {
    invalidateCreditCache();
    const credit = sequencedCreditTransport([0.1]);
    const h = harness({ config: { minCreditUsd: 0.5 }, creditTransport: credit.transport });
    await expectRefusal('credit exhausted, caps and allowance free', await postGenerate(h.app, PROMPT, DEVICE_A), 503, 'budget_exhausted', null);
    eq('credit exhausted, caps and allowance free: no slot acquired', h.slots.acquires, 0);
    eq('credit exhausted, caps and allowance free: the generation count stayed 0', h.slots.generations, 0);
  }

  // A key with no limit never refuses.
  {
    invalidateCreditCache();
    const credit = sequencedCreditTransport([null]);
    const h = harness({ creditTransport: credit.transport });
    const res = await postGenerate(h.app, PROMPT, DEVICE_A);
    eq('limit_remaining null → the generation is admitted', res.status, 200);
    await readEvents('limit_remaining null', res);
  }
}

async function testSizeAndValidationComeFirst(): Promise<void> {
  section('Generate admission: size caps and validation refuse before any other check');

  invalidateCreditCache();
  const credit = sequencedCreditTransport([10]);
  const h = harness({ creditTransport: credit.transport });

  await expectRefusal('a 2 MiB body', await postGenerate(h.app, JSON.stringify({ prompt: 'x'.repeat(2 * 1024 * 1024) }), DEVICE_A), 413, 'payload_too_large', null);
  await expectRefusal('a 20 KiB prompt', await postGenerate(h.app, { prompt: 'é'.repeat(10 * 1024) }, DEVICE_A), 413, 'payload_too_large', null);

  const invalid = await postGenerate(h.app, { notPrompt: 'oops' }, DEVICE_A);
  eq('an invalid GenerateRequest → 400', invalid.status, 400);
  check('an invalid GenerateRequest opens no stream', !(invalid.headers.get('content-type') ?? '').includes('text/event-stream'));

  eq('no credit lookup preceded the size and validation refusals', credit.lookups(), 0);
  eq('no slot acquire preceded them', h.slots.acquires, 0);
  eq('no daily unit was consumed', await h.usageStore.generationUnits(AT_2200_UTC), 0);
}

async function testDeclaredFieldsValidated(): Promise<void> {
  section('Generate admission: an applied schema or declaredFields outside the storage engine vocabulary is refused before admission (#213)');

  invalidateCreditCache();
  const credit = sequencedCreditTransport([10, 10]);
  const seen: GenerateRequest[] = [];
  const pipeline: Pipeline = {
    async *run(request: GenerateRequest): AsyncIterable<GenerationEvent> {
      seen.push(request);
      yield { type: 'usage', usage: RUN_USAGE };
      yield { type: 'result', app: RESULT_APP };
    },
  };
  const h = harness({ creditTransport: credit.transport, pipeline });
  const editOf = (declaredFields: unknown, appliedSchema: unknown = { collections: [] }): unknown => ({ prompt: 'add a total', app: { manifest: {}, schema: {}, appliedSchema, declaredFields } });
  const field = (i: number): { collection: string; id: string; type: string } => ({ collection: 'c1', id: `f${i + 1}`, type: 'int' });

  const collection = { id: 'c1', active: [{ id: 'f1', type: 'text' }], retired: [{ id: 'f2', type: 'int' }] };
  const storeOf = (changes: Record<string, unknown>): unknown => ({ collections: [{ ...collection, ...changes }] });
  const malformedStores: Array<[string, unknown]> = [
    ['an applied schema with no collection list', { c1: { f1: 'text' } }],
    ['a collection with no active columns', storeOf({ active: undefined })],
    ['a collection with no retired columns', storeOf({ retired: undefined })],
    ['a collection that is null', { collections: [null] }],
    ['a stored collection id outside the burned-id alphabet', storeOf({ id: 'notes' })],
    ['a column id outside the burned-id alphabet', storeOf({ active: [{ id: 'f1; DROP TABLE c1', type: 'text' }] })],
    ['a retired column of an unknown type', storeOf({ retired: [{ id: 'f2', type: 'number' }] })],
  ];
  const cases: Array<[string, unknown]> = [
    [`a list of ${MAX_DECLARED_FIELDS + 1}`, Array.from({ length: MAX_DECLARED_FIELDS + 1 }, (_, i) => field(i))],
    ['an id outside the burned-id alphabet', [{ collection: 'c1', id: 'f1; DROP TABLE c1', type: 'int' }]],
    ['a collection id outside the burned-id alphabet', [{ collection: 'notes', id: 'f1', type: 'int' }]],
    ['a type outside the closed field-type set', [{ collection: 'c1', id: 'f1', type: 'number' }]],
  ];
  const refused = [...cases.map(([label, declaredFields]) => [label, editOf(declaredFields)] as const), ...malformedStores.map(([label, store]) => [label, editOf([], store)] as const)];
  for (const [label, request] of refused) {
    const res = await postGenerate(h.app, request, DEVICE_A);
    eq(`${label}: status`, res.status, 400);
    const streamOpened = (res.headers.get('content-type') ?? '').includes('text/event-stream');
    check(`${label}: no SSE stream opened`, !streamOpened);
    const body = ApiError.safeParse(streamOpened ? await res.body?.cancel() : await res.json());
    eq(`${label}: one invalid_request refusal`, body.success ? body.data.error : undefined, 'invalid_request');
  }
  eq('no refused list reached the pipeline', seen.length, 0);
  eq('no credit lookup preceded the refusals', credit.lookups(), 0);
  eq('no daily unit was consumed by them', await h.usageStore.generationUnits(AT_2200_UTC), 0);

  const full = Array.from({ length: MAX_DECLARED_FIELDS }, (_, i) => field(i));
  const accepted = await postGenerate(h.app, editOf(full, storeOf({})), DEVICE_A);
  eq('a list at the cap is admitted', accepted.status, 200);
  const events = await readEvents('a list at the cap', accepted);
  eq('the admitted stream carries exactly one terminal event', events.filter((e) => e.type === 'result' || e.type === 'failure').length, 1);
  eq('and the applied schema as it was sent', seen[0]?.app?.appliedSchema, storeOf({}));
  eq('the pipeline sees the full declared list', seen[0]?.app?.declaredFields?.length, MAX_DECLARED_FIELDS);
}

async function testSlotAndUnitOrder(): Promise<void> {
  section('Generate admission: drain, device exclusivity and the cap come before daily units and policy');

  // Draining wins over device exclusivity.
  {
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline });
    eq('setup: device A is generating', (await postGenerate(h.app, PROMPT, DEVICE_A)).status, 200);
    h.slots.controller.startDraining();
    await expectRefusal('draining + device busy', await postGenerate(h.app, PROMPT, DEVICE_A), 429, 'server_busy', null);
    h.inFlight.abortAll();
    check('cleanup: the held generation ended', await waitFor(() => h.slots.generations === 0));
  }

  // A busy device is refused as device_busy, not charged, even with its allowance used up; the
  // first stream is unaffected.
  {
    const classifier = new ScriptedModelClient(ROSTER, [{ role: 'rewrite', deltas: ['{"verdict":"allow"}'] }]);
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline, config: { limitGenerationsPerDeviceDay: 1 }, policy: modelPolicy(classifier) });
    const first = await postGenerate(h.app, PROMPT, DEVICE_A);
    eq('setup: the first generation is admitted', first.status, 200);
    await expectRefusal('a second concurrent generation', await postGenerate(h.app, PROMPT, DEVICE_A), 429, 'device_busy', null);
    eq('the busy device was not charged', await h.usageStore.generationUnits(AT_2200_UTC), 1);
    eq('only the first request reached the classifier', classifier.requests.length, 1);
    pipeline.releaseOne();
    const events = await readEvents('the first stream', first);
    eq('the first stream still ends in its result', events.at(-1)?.type, 'result');
  }

  // With no line (`WHIM_QUEUE_MAX=0`, the rollback lever), the global cap wins over an exhausted
  // device allowance.
  {
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline, config: { maxConcurrentGenerations: 1, limitGenerationsPerDeviceDay: 1, queueMax: 0 } });
    await h.usageStore.admit({ requestId: randomUUID(), deviceId: DEVICE_A, kind: 'generate', now: AT_2200_UTC, deviceLimit: 1 });
    eq('setup: device B holds the only generation slot', (await postGenerate(h.app, PROMPT, DEVICE_B)).status, 200);
    await expectRefusal('at the cap + daily limit exhausted', await postGenerate(h.app, PROMPT, DEVICE_A), 429, 'server_busy', null);
    h.inFlight.abortAll();
    check('cleanup: the held generation ended', await waitFor(() => h.slots.generations === 0));
  }

  // The daily unit wins over a policy refusal, and no classifier call is made.
  {
    const classifier = new ScriptedModelClient(ROSTER, []);
    const h = harness({ config: { limitGenerationsPerDeviceDay: 0 }, policy: modelPolicy(classifier) });
    await expectRefusal('daily limit + a prompt the policy would refuse', await postGenerate(h.app, PROMPT, DEVICE_A), 429, 'daily_limit', '7200');
    eq('the daily refusal made no classifier call', classifier.requests.length, 0);
    eq('the daily refusal released its slot', h.slots.generations, 0);
  }
}

// ─── Concurrency cap ─────────────────────────────────────────────────────────

async function testGenerationCap(): Promise<void> {
  section('Generate admission: the global generation cap with no line (specs/server-admission-control "Global concurrency caps", WHIM_QUEUE_MAX=0)');

  const cap = 3;
  const pipeline = new HeldPipeline();
  const h = harness({ pipeline, config: { maxConcurrentGenerations: cap, queueMax: 0 } });
  const statuses: number[] = [];
  for (let i = 0; i < cap; i++) statuses.push((await postGenerate(h.app, PROMPT, randomUUID())).status);
  check(`cap ${cap}: ${cap} generations from ${cap} devices are admitted`, statuses.every((s) => s === 200), JSON.stringify(statuses));

  const extraDevice = randomUUID();
  await expectRefusal(`cap ${cap}: one more device`, await postGenerate(h.app, PROMPT, extraDevice), 429, 'server_busy', null);
  eq(`cap ${cap}: the refused request consumed no daily unit`, await h.usageStore.generationUnits(AT_2200_UTC), cap);

  pipeline.releaseOne();
  check(`cap ${cap}: a finished generation frees capacity`, await waitFor(() => h.slots.generations === cap - 1));
  eq(`cap ${cap}: the retry is admitted past the cap`, (await postGenerate(h.app, PROMPT, extraDevice)).status, 200);

  h.inFlight.abortAll();
  check(`cap ${cap}: cleanup — every held generation ended`, await waitFor(() => h.slots.generations === 0));
}

// ─── The line (beta-1 D8) ────────────────────────────────────────────────────

const QUEUED_FIRST: GenerationEvent = { type: 'queued', position: 1 };
const PLAN_START: GenerationEvent = { type: 'stage', stage: 'plan', status: 'start' };

function typesOf(events: GenerationEvent[] | typeof TIMED_OUT): string[] | typeof TIMED_OUT {
  return events === TIMED_OUT ? events : events.map((e) => e.type);
}

function failureReasons(events: GenerationEvent[] | typeof TIMED_OUT): string[] {
  return events === TIMED_OUT ? [] : events.flatMap((e) => (e.type === 'failure' ? [e.reason] : []));
}

async function endLine(label: string, h: Harness): Promise<void> {
  h.inFlight.abortAll();
  check(`${label}: cleanup — no slot, place in line or stream is left`, await waitFor(() => h.slots.generations === 0 && h.slots.queued === 0 && h.inFlight.size === 0));
}

async function testLineSlotFreesWhileWaiting(): Promise<void> {
  section('The line: a generation that finds every slot busy waits on its stream, then runs (spec "Slot frees while waiting")');

  const pipeline = new HeldPipeline();
  const lineClock = new ManualLineClock();
  const logs = captureLogs();
  try {
    const h = harness({ pipeline, lineClock, config: { maxConcurrentGenerations: 1 } });
    const first = await postGenerate(h.app, PROMPT, DEVICE_A);
    eq('setup: device A holds the only slot', first.status, 200);

    const waiting = await postGenerate(h.app, { prompt: 'a habit tracker MARKER-LINE-7f3a' }, DEVICE_B);
    eq('with every slot busy the stream still opens', [waiting.status, waiting.headers.get('content-type')], [200, 'text/event-stream']);
    const events = new StreamEvents(waiting);
    const requestId = waiting.headers.get(REQUEST_ID_HEADER);
    eq('its first event says it is first in line', await events.next(), QUEUED_FIRST);
    eq('waiting spends no daily unit', await h.usageStore.generationUnits(AT_2200_UTC), 1);
    eq('and inserts no generate row: only its check\'s policy-check row', h.usageStore.admitted.slice(1), [`${requestId}:policy-check`]);

    const heartbeats: unknown[] = [];
    for (let second = 5; second <= 40; second += 5) {
      lineClock.advance(5000);
      heartbeats.push(await events.next());
    }
    eq('every 5 s of a 40 s wait brings another queued event', heartbeats, Array.from({ length: 8 }, () => QUEUED_FIRST));

    pipeline.releaseOne();
    eq('when the slot frees, the normal stage events follow', await events.next(), PLAN_START);
    eq('the daily unit is spent once the slot is taken', await h.usageStore.generationUnits(AT_2200_UTC), 2);
    eq('the ledger row it inserts then takes the request id', h.usageStore.admitted[2], requestId);
    pipeline.releaseOne();
    eq('... through to its one result', typesOf(await events.rest()), ['usage', 'result']);
    await readEvents('the first generation', first);
    check('every slot came back', await waitFor(() => h.slots.generations === 0 && h.slots.queued === 0));
    eq('the waiting generation settled as delivered', h.usageStore.settlesFor(requestId ?? undefined).map((r) => r.outcome), ['delivered']);

    const lines = [...withMessage(logs, 'queue join'), ...withMessage(logs, 'queue leave')].filter((r) => r.requestId === requestId);
    eq('the wait is logged under the request id: join, then leave', lines.map((r) => r.msg), ['queue join', 'queue leave']);
    eq('join names the position and the line length', [lines[0]?.position, lines[0]?.lineLength], [1, 1]);
    eq('leave names the outcome and the time waited', [lines[1]?.outcome, lines[1]?.waitedMs], ['slot', 40_000]);
    const text = JSON.stringify(lines);
    check('neither line carries the prompt or the device id', !text.includes('MARKER-LINE-7f3a') && !text.includes(DEVICE_B), text);
  } finally {
    logs.stop();
  }
}

async function testLineOrder(): Promise<void> {
  section('The line: first come, first served (spec "Order")');

  const pipeline = new HeldPipeline();
  const h = harness({ pipeline, lineClock: new ManualLineClock(), config: { maxConcurrentGenerations: 1 } });
  const first = await postGenerate(h.app, { prompt: 'first' }, DEVICE_A);
  const second = new StreamEvents(await postGenerate(h.app, { prompt: 'second' }, DEVICE_B));
  const third = new StreamEvents(await postGenerate(h.app, { prompt: 'third' }, DEVICE_C));
  eq('two waiting generations are first and second in line', [await second.next(), await third.next()], [QUEUED_FIRST, { type: 'queued', position: 2 }]);

  pipeline.releaseOne();
  eq('when the one slot frees, the one that joined first starts', await second.next(), PLAN_START);
  eq('the other hears that it moved up', await third.next(), QUEUED_FIRST);
  pipeline.releaseOne();
  eq('the next slot goes to the last one', await third.next(), PLAN_START);
  eq('the runs started in arrival order', pipeline.started, ['first', 'second', 'third']);
  pipeline.releaseOne();
  await Promise.all([readEvents('first', first), second.rest(), third.rest()]);
  await endLine('order', h);
}

async function testLineFull(): Promise<void> {
  section('The line: a full line refuses before any stream opens (spec "Line full")');

  const allow = { role: 'rewrite' as const, deltas: ['{"verdict":"allow"}'] };
  const classifier = new ScriptedModelClient(ROSTER, [allow, allow]);
  const h = harness({ pipeline: new HeldPipeline(), lineClock: new ManualLineClock(), policy: modelPolicy(classifier), config: { maxConcurrentGenerations: 1, queueMax: 1 } });
  eq('setup: A runs', (await postGenerate(h.app, { prompt: 'a first app' }, DEVICE_A)).status, 200);
  const waiting = new StreamEvents(await postGenerate(h.app, { prompt: 'a second app' }, DEVICE_B));
  eq('setup: B waits in a line of one', await waiting.next(), QUEUED_FIRST);
  await expectRefusal('a generation that finds the line full', await postGenerate(h.app, { prompt: 'a third app' }, DEVICE_C), 429, 'server_busy', null);
  eq('the refused generation took no place in line', h.slots.queued, 1);
  eq('it spent no daily unit', await h.usageStore.generationUnits(AT_2200_UTC), 1);
  eq('and reached no classifier', classifier.requests.length, 2);
  await endLine('line full', h);
}

async function testLineTimeout(): Promise<void> {
  section('The line: a generation that waits too long ends in one failure and spends nothing (spec "Waited too long")');

  const logs = captureLogs();
  try {
    const lineClock = new ManualLineClock();
    const h = harness({ pipeline: new HeldPipeline(), lineClock, config: { maxConcurrentGenerations: 1 } });
    await postGenerate(h.app, PROMPT, DEVICE_A);
    const res = await postGenerate(h.app, PROMPT, DEVICE_B);
    const events = new StreamEvents(res);
    eq('setup: B waits first in line', await events.next(), QUEUED_FIRST);
    lineClock.advance(180_000);
    const rest = await events.rest();
    eq('after the default 180 s the stream ends with one failure and nothing else', typesOf(rest), ['failure']);
    eq('its reason is the capacity refusal\'s hint', failureReasons(rest), [serverBusyRefusal().body.hint]);
    eq('no daily unit was spent', await h.usageStore.generationUnits(AT_2200_UTC), 1);
    eq('no generate row was inserted for it', h.usageStore.admitted.includes(res.headers.get(REQUEST_ID_HEADER) ?? ''), false);
    eq('it left the line and holds no slot', [h.slots.queued, h.slots.generations], [0, 1]);
    const leave = withMessage(logs, 'queue leave').filter((r) => r.requestId === res.headers.get(REQUEST_ID_HEADER));
    eq('its leave line says timeout, after 180 s', leave.map((r) => [r.outcome, r.waitedMs]), [['timeout', 180_000]]);
    const again = new StreamEvents(await postGenerate(h.app, PROMPT, DEVICE_B));
    eq('the device is free to join the line again', await again.next(), QUEUED_FIRST);
    await endLine('timeout', h);
  } finally {
    logs.stop();
  }

  const lineClock = new ManualLineClock();
  const h = harness({ pipeline: new HeldPipeline(), lineClock, config: { maxConcurrentGenerations: 1, queueMaxWaitMs: 12_000 } });
  await postGenerate(h.app, PROMPT, DEVICE_A);
  const events = new StreamEvents(await postGenerate(h.app, PROMPT, DEVICE_B));
  const seen = [await events.next()];
  lineClock.advance(5000);
  seen.push(await events.next());
  lineClock.advance(5000);
  seen.push(await events.next());
  lineClock.advance(2000);
  seen.push(await events.next(), await events.next());
  eq('a configured 12 s wait: queued on entry, at 5 s and 10 s, then the failure at 12 s', seen.map((e) => (typeof e === 'object' ? e.type : String(e))), ['queued', 'queued', 'queued', 'failure', 'undefined']);
  await endLine('configured wait', h);
}

async function testLineLeave(): Promise<void> {
  section('The line: a client that leaves, or a drain, takes the generation out and moves everyone up (spec "Client leaves the line")');

  for (const how of ['disconnect', 'cancel'] as const) {
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline, lineClock: new ManualLineClock(), config: { maxConcurrentGenerations: 1 } });
    await postGenerate(h.app, PROMPT, DEVICE_A);
    const client = new AbortController();
    const leaving = new StreamEvents(await postGenerate(h.app, PROMPT, DEVICE_B, client.signal));
    const behind = new StreamEvents(await postGenerate(h.app, PROMPT, DEVICE_C));
    eq(`${how}: setup — first and second in line`, [await leaving.next(), await behind.next()], [QUEUED_FIRST, { type: 'queued', position: 2 }]);
    if (how === 'disconnect') client.abort();
    else await leaving.cancel();
    eq(`${how}: the one behind moves up`, await behind.next(), QUEUED_FIRST);
    if (how === 'disconnect') eq(`${how}: the stream that left closes with no terminal event`, await leaving.rest(), []);
    eq(`${how}: the line holds only the one behind, and only the running one holds a slot`, [h.slots.queued, h.slots.generations], [1, 1]);
    eq(`${how}: no daily unit was spent for it`, await h.usageStore.generationUnits(AT_2200_UTC), 1);
    check(`${how}: its stream is no longer in flight`, await waitFor(() => h.inFlight.size === 2));
    pipeline.releaseOne();
    eq(`${how}: the next slot goes to the one behind`, await behind.next(), PLAN_START);
    await endLine(how, h);
  }

  const logs = captureLogs();
  try {
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline, lineClock: new ManualLineClock(), config: { maxConcurrentGenerations: 1 } });
    const first = await postGenerate(h.app, PROMPT, DEVICE_A);
    const waiting = [
      new StreamEvents(await postGenerate(h.app, PROMPT, DEVICE_B)),
      new StreamEvents(await postGenerate(h.app, PROMPT, DEVICE_C)),
    ];
    await Promise.all(waiting.map((w) => w.next()));
    h.slots.controller.startDraining();
    const rests = await Promise.all(waiting.map((w) => w.rest()));
    eq('drain: every waiting stream ends with one failure', rests.map(typesOf), [['failure'], ['failure']]);
    eq('drain: each says Whim is busy', rests.flatMap(failureReasons), [serverBusyRefusal().body.hint, serverBusyRefusal().body.hint]);
    eq('drain: the line is empty and the running generation keeps its slot', [h.slots.queued, h.slots.generations], [0, 1]);
    eq('drain: no daily unit was spent for them', await h.usageStore.generationUnits(AT_2200_UTC), 1);
    eq('drain: their leave lines say drain', withMessage(logs, 'queue leave').map((r) => r.outcome), ['drain', 'drain']);
    await expectRefusal('drain: a new generation keeps the drain refusal', await postGenerate(h.app, PROMPT, randomUUID()), 429, 'server_busy', null);
    pipeline.releaseOne();
    eq('drain: the running generation still completes', (await readEvents('the running generation', first)).at(-1)?.type, 'result');
    await endLine('drain', h);
  } finally {
    logs.stop();
  }
}

async function testLinePolicyRefusal(): Promise<void> {
  section('The line: a generation the content policy refuses, or cannot check, while every slot is busy takes no place in line');

  const pipeline = new HeldPipeline();
  // One generation a day per device, so whether a refusal spent C's unit shows on C's retry.
  const h = harness({ pipeline, lineClock: new ManualLineClock(), config: { maxConcurrentGenerations: 1, limitGenerationsPerDeviceDay: 1 } });
  const first = await postGenerate(h.app, PROMPT, DEVICE_A);
  const waiting = new StreamEvents(await postGenerate(h.app, PROMPT, DEVICE_B));
  eq('setup: B waits first in line', await waiting.next(), QUEUED_FIRST);
  const refused = await postGenerate(h.app, { prompt: '[[refuse]] this' }, DEVICE_C);
  await expectRefusal('a refused prompt while the server is busy', refused, 422, 'content_policy', null);
  const unchecked = await postGenerate(h.app, { prompt: '[[policy-down]] please' }, randomUUID());
  await expectRefusal('an unchecked prompt while the server is busy', unchecked, 503, 'policy_unavailable', null);
  eq('neither took a place: only B waits, and only A holds a slot', [h.slots.queued, h.slots.generations], [1, 1]);
  const refusedId = refused.headers.get(REQUEST_ID_HEADER) ?? '';
  const outcomes = (rowId: string): unknown[] => h.usageStore.settlesFor(rowId).map((s) => [s.outcome, s.failureReason]);
  eq('the refused prompt\'s policy-check row settled as refused for content_policy', outcomes(`${refusedId}:policy-check`), [['refused', 'content_policy']]);
  eq('and, as with a free slot, its generate row too', outcomes(refusedId), [['refused', 'content_policy']]);
  eq('the unchecked prompt inserted no generate row', h.usageStore.admitted.includes(unchecked.headers.get(REQUEST_ID_HEADER) ?? ''), false);
  eq('the refusal spent C’s generation unit and the unchecked prompt none: A’s and C’s count', await h.usageStore.generationUnits(AT_2200_UTC), 2);
  await expectRefusal('the refused device has spent its one generation of the day', await postGenerate(h.app, PROMPT, DEVICE_C), 429, 'daily_limit', '7200');
  eq(
    'the summary counts the refusal in line once, and the unchecked prompt once',
    (await h.usageStore.summary({ days: 1, now: AT_2200_UTC })).failureReasonCounts,
    { content_policy: 1, policy_unavailable: 1 },
  );
  pipeline.releaseOne();
  eq('the freed slot still goes to B', await waiting.next(), PLAN_START);
  await readEvents('the first generation', first);
  await endLine('policy refusal', h);
}

/** A classifier double answering allow to every call, counting the calls. Unwrapped on purpose: a
 *  verdict cache would serve a repeated prompt without a call, and these cases count calls. */
function countingAllowPolicy(): { policy: ContentPolicy; calls: () => number } {
  let calls = 0;
  return {
    policy: {
      async check() {
        calls++;
        return { verdict: 'allow', calls: [{}] };
      },
    },
    calls: () => calls,
  };
}

function terminalsIn(events: GenerationEvent[] | typeof TIMED_OUT): number {
  return events === TIMED_OUT ? 0 : events.filter((e) => e.type === 'result' || e.type === 'failure').length;
}

async function testLinePolicyCheckRows(): Promise<void> {
  section('The line: a policy check for a generation waiting in line is ledgered and daily-limited (#120)');

  // A device that joins the line and leaves, again and again, runs out of policy checks for the day.
  {
    const pipeline = new HeldPipeline();
    const classifier = countingAllowPolicy();
    const h = harness({ pipeline, policy: classifier.policy, lineClock: new ManualLineClock(), config: { maxConcurrentGenerations: 1, limitPolicyChecksPerDeviceDay: 3 } });
    const first = await postGenerate(h.app, PROMPT, DEVICE_A);
    for (let round = 1; round <= 3; round++) {
      const client = new AbortController();
      const leaving = new StreamEvents(await postGenerate(h.app, PROMPT, DEVICE_B, client.signal));
      eq(`join-and-abort ${round}: B waits first in line`, await leaving.next(), QUEUED_FIRST);
      client.abort();
      eq(`join-and-abort ${round}: the stream B left closes with no terminal event`, await leaving.rest(), []);
      check(`join-and-abort ${round}: B is out of the line`, await waitFor(() => h.slots.queued === 0));
    }
    eq('join-and-abort: A\'s check and B\'s three made four classifier calls', classifier.calls(), 4);
    await expectRefusal('join-and-abort: the next join that day', await postGenerate(h.app, PROMPT, DEVICE_B), 429, 'daily_limit', '7200');
    eq('join-and-abort: refused before any classifier call', classifier.calls(), 4);
    eq('join-and-abort: the generate count is unchanged, only A’s unit is spent', await h.usageStore.generationUnits(AT_2200_UTC), 1);
    pipeline.releaseOne();
    eq('join-and-abort: the running generation ends in exactly one terminal event', terminalsIn(await readEvents('A', first)), 1);
    await endLine('join-and-abort', h);
  }

  // Fresh device ids do not get around the global ceiling.
  {
    const pipeline = new HeldPipeline();
    const classifier = countingAllowPolicy();
    const h = harness({ pipeline, policy: classifier.policy, lineClock: new ManualLineClock(), config: { maxConcurrentGenerations: 1, limitPolicyChecksPerDay: 2 } });
    const first = await postGenerate(h.app, { prompt: 'first' }, randomUUID());
    const second = new StreamEvents(await postGenerate(h.app, { prompt: 'second' }, randomUUID()));
    const third = new StreamEvents(await postGenerate(h.app, { prompt: 'third' }, randomUUID()));
    eq('fresh ids: two of them wait in line', [await second.next(), await third.next()], [QUEUED_FIRST, { type: 'queued', position: 2 }]);
    await expectRefusal('fresh ids: a third id finding every slot busy', await postGenerate(h.app, { prompt: 'fourth' }, randomUUID()), 429, 'daily_limit', '7200');
    eq('fresh ids: refused before any classifier call', classifier.calls(), 3);
    pipeline.releaseOne();
    eq('fresh ids: the first in line runs', await second.next(), PLAN_START);
    eq('fresh ids: the other moves up', await third.next(), QUEUED_FIRST);
    pipeline.releaseOne();
    eq('fresh ids: then the last one runs', await third.next(), PLAN_START);
    pipeline.releaseOne();
    const ends = await Promise.all([readEvents('first', first), second.rest(), third.rest()]);
    eq('fresh ids: every opened stream ends in exactly one terminal event', ends.map(terminalsIn), [1, 1, 1]);
    await endLine('fresh ids', h);
  }

  // No verdict in line: a 503, with the classifier's tokens and cost on the policy-check row.
  {
    const usageOfCall: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
    const pipeline = new HeldPipeline();
    const classifier = new ScriptedModelClient(ROSTER, [
      { role: 'rewrite', deltas: ['{"verdict":"allow"}'], usage: usageOfCall, id: 'gen-a-check' },
      { role: 'rewrite', deltas: ['{"verdict":"maybe"}'], usage: usageOfCall, id: 'gen-b-check-1' },
      { role: 'rewrite', deltas: ['{"verdict":"maybe"}'], usage: usageOfCall, id: 'gen-b-check-2' },
    ]);
    const stats = { usage: usageOfCall, totalCostUsd: 0.125 };
    const h = harness({
      pipeline,
      policy: modelPolicy(classifier),
      lineClock: new ManualLineClock(),
      resolveTransport: statsTransport({ 'gen-a-check': stats, 'gen-b-check-1': stats, 'gen-b-check-2': stats }).transport,
      config: { maxConcurrentGenerations: 1 },
    });
    const first = await postGenerate(h.app, { prompt: 'first' }, DEVICE_A);
    const res = await postGenerate(h.app, { prompt: 'second' }, DEVICE_B);
    await expectRefusal('unavailable in line', res, 503, 'policy_unavailable', null);
    const id = res.headers.get(REQUEST_ID_HEADER) ?? '';
    const bothCalls = sumUsage(usageOfCall, usageOfCall);
    eq(
      'unavailable in line: the policy-check row settled unavailable for policy_unavailable, with the classifier\'s tokens',
      h.usageStore.settlesFor(`${id}:policy-check`).map((r) => [r.outcome, r.failureReason, r.usage]),
      [['unavailable', 'policy_unavailable', bothCalls]],
    );
    await drained('unavailable in line', h.tracker);
    eq('unavailable in line: both calls\' cost resolved onto that row', h.usageStore.costFor(`${id}:policy-check`), { requestId: `${id}:policy-check`, state: 'resolved', costUsd: 0.25 });
    eq('unavailable in line: the tokens are the device\'s', await h.usageStore.read(DEVICE_B), bothCalls);
    eq('unavailable in line: no generate row exists for the request', h.usageStore.admitted.includes(id), false);
    pipeline.releaseOne();
    eq('unavailable in line: the running generation ends in exactly one terminal event', terminalsIn(await readEvents('A', first)), 1);
    await endLine('unavailable in line', h);
  }

  // An allow in line and an allow on a free slot: each check's cost lands on exactly one row.
  {
    const checkUsage: Usage = { promptTokens: 4, completionTokens: 1, totalTokens: 5 };
    const pipeline = new HeldPipeline('gen-pipeline');
    const classifier = new ScriptedModelClient(ROSTER, [
      { role: 'rewrite', deltas: ['{"verdict":"allow"}'], usage: checkUsage, id: 'gen-a-check' },
      { role: 'rewrite', deltas: ['{"verdict":"allow"}'], usage: checkUsage, id: 'gen-b-check' },
    ]);
    const h = harness({
      pipeline,
      policy: modelPolicy(classifier),
      lineClock: new ManualLineClock(),
      resolveTransport: statsTransport({
        'gen-a-check': { usage: checkUsage, totalCostUsd: 0.125 },
        'gen-b-check': { usage: checkUsage, totalCostUsd: 0.125 },
        'gen-pipeline': { usage: RUN_USAGE, totalCostUsd: 0.5 },
      }).transport,
      config: { maxConcurrentGenerations: 1 },
    });
    const first = await postGenerate(h.app, { prompt: 'first' }, DEVICE_A);
    const firstId = first.headers.get(REQUEST_ID_HEADER) ?? '';
    const waiting = await postGenerate(h.app, { prompt: 'second' }, DEVICE_B);
    const waitingId = waiting.headers.get(REQUEST_ID_HEADER) ?? '';
    const events = new StreamEvents(waiting);
    eq('allow in line: B waits', await events.next(), QUEUED_FIRST);
    eq('allow in line: its policy-check row settled ok with the check\'s tokens', h.usageStore.settlesFor(`${waitingId}:policy-check`).map((r) => [r.outcome, r.usage]), [['ok', checkUsage]]);
    pipeline.releaseOne();
    eq('allow in line: B runs once the slot frees', await events.next(), PLAN_START);
    pipeline.releaseOne();
    eq('allow in line: B ends in exactly one terminal event', terminalsIn(await events.rest()), 1);
    eq('free slot: A ends in exactly one terminal event', terminalsIn(await readEvents('A', first)), 1);
    await drained('allow in line', h.tracker);
    eq('allow in line: the check\'s cost is on the policy-check row', h.usageStore.costFor(`${waitingId}:policy-check`)?.costUsd, 0.125);
    eq('allow in line: the generate row carries the run\'s cost only', h.usageStore.costFor(waitingId)?.costUsd, 0.5);
    eq('allow in line: the check\'s tokens are credited once', await h.usageStore.read(DEVICE_B), sumUsage(checkUsage, RUN_USAGE));
    eq('free slot: no policy-check row', h.usageStore.admitted.includes(`${firstId}:policy-check`), false);
    eq('free slot: the check\'s cost is attributed to the generate row', h.usageStore.costFor(firstId)?.costUsd, 0.625);
    const day = (await h.usageStore.summary({ days: 1, now: AT_2200_UTC })).days[0];
    eq('one policy-check row and two generate rows that day', day?.countByKind, { generate: 2, 'policy-check': 1 });
    await endLine('allow in line', h);
  }
}

async function testLineCeilingAtSlot(): Promise<void> {
  section('The line: a global ceiling reached while waiting ends the stream when the slot comes, and keeps no slot');

  const logs = captureLogs();
  try {
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline, lineClock: new ManualLineClock(), config: { maxConcurrentGenerations: 1, limitGenerationsPerDay: 2 } });
    const first = await postGenerate(h.app, PROMPT, DEVICE_A);
    const res = await postGenerate(h.app, PROMPT, DEVICE_B);
    const waiting = new StreamEvents(res);
    eq('setup: B waits with one unit of the day still free', await waiting.next(), QUEUED_FIRST);
    await h.usageStore.admit({ requestId: randomUUID(), deviceId: DEVICE_C, kind: 'generate', now: AT_2200_UTC, deviceLimit: 15, globalLimit: 2 });
    pipeline.releaseOne();
    const rest = await waiting.rest();
    eq('its stream ends with one failure', typesOf(rest), ['failure']);
    eq('whose reason is the ceiling refusal\'s hint', failureReasons(rest), [serverBusyCeilingRefusal(() => AT_2200_UTC).body.hint]);
    check('the slot it was handed is not kept', await waitFor(() => h.slots.generations === 0 && h.slots.queued === 0));
    eq('the pipeline never ran for it', pipeline.started.length, 1);
    eq('no ledger row was inserted for it', h.usageStore.admitted.includes(res.headers.get(REQUEST_ID_HEADER) ?? ''), false);
    const leave = withMessage(logs, 'queue leave').filter((r) => r.requestId === res.headers.get(REQUEST_ID_HEADER));
    eq('its leave line says ceiling', leave.map((r) => r.outcome), ['ceiling']);
    await readEvents('the first generation', first);
  } finally {
    logs.stop();
  }
}

// ─── Daily limits and the global ceiling ─────────────────────────────────────

async function testDailyLimitAndCeiling(): Promise<void> {
  section('Generate admission: daily limit, day rollover and the global ceiling');

  // The limit is enforced with a knowable retry time, and the day rolls over.
  {
    let now = AT_2200_UTC;
    const h = harness({ config: { limitGenerationsPerDeviceDay: 1, now: () => now } });
    await readEvents('the day\'s one generation', await postGenerate(h.app, PROMPT, DEVICE_A));
    await expectRefusal('a device over its daily limit at 22:00 UTC', await postGenerate(h.app, PROMPT, DEVICE_A), 429, 'daily_limit', '7200');
    now = Date.UTC(2026, 0, 16, 0, 0, 1);
    const nextDay = await postGenerate(h.app, PROMPT, DEVICE_A);
    eq('00:00:01 UTC the next day → admitted', nextDay.status, 200);
    await readEvents('the next day\'s generation', nextDay);
  }

  // The device limit wins when both it and the ceiling are exhausted.
  {
    const h = harness({ config: { limitGenerationsPerDeviceDay: 1, limitGenerationsPerDay: 1 } });
    await readEvents('the day\'s only generation', await postGenerate(h.app, PROMPT, DEVICE_A));
    await expectRefusal('device limit and ceiling both exhausted', await postGenerate(h.app, PROMPT, DEVICE_A), 429, 'daily_limit', '7200');
  }

  // Rotating device ids does not bypass the ceiling, and the ceiling closes the day for everyone —
  // the same property routes-unary.suite.ts's testUnaryGlobalCeiling tests with a ceiling of 3.
  {
    const h = harness({ config: { limitGenerationsPerDay: 3 } });
    let admitted = 0;
    let unfinished = 0;
    const refusals = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const res = await postGenerate(h.app, PROMPT, randomUUID());
      if (res.status === 200) {
        admitted++;
        if ((await within(readSseResponse(res))) === TIMED_OUT) unfinished++;
      } else {
        const body = (await res.json()) as ApiError;
        refusals.add(`${res.status} ${body.error} ${res.headers.get('retry-after')}`);
      }
    }
    eq('5 fresh device ids against a ceiling of 3 → exactly 3 admitted', admitted, 3);
    eq('every admitted stream ended', unfinished, 0);
    eq('every other request is the ceiling server_busy with Retry-After to midnight', [...refusals], ['429 server_busy 7200']);
  }
}

// ─── Content policy ──────────────────────────────────────────────────────────

async function testPolicyOutcomes(): Promise<void> {
  section('Generate admission: content policy (specs/content-policy, route-level)');

  // A refused generation opens no stream, frees its slot, and keeps its unit.
  {
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline, config: { maxConcurrentGenerations: 1 } });
    await expectRefusal('a policy-refused generation', await postGenerate(h.app, { prompt: '[[refuse]] this' }, DEVICE_A), 422, 'content_policy', null);
    eq('the pipeline was never invoked', pipeline.runs, 0);
    eq('the refusal released its slot exactly once', h.slots.releaseCalls, [1]);
    eq('the ledger row settled as refused', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.outcome), ['refused']);
    eq('the refused row names the content_policy refusal', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), ['content_policy']);
    eq('a policy refusal is not refunded', await h.usageStore.generationUnits(AT_2200_UTC), 1);
    const next = await postGenerate(h.app, PROMPT, DEVICE_A);
    eq('the device\'s next generation is not refused as device_busy', next.status, 200);
    h.inFlight.abortAll();
    check('cleanup: the held generation ended', await waitFor(() => h.slots.generations === 0));
  }

  // An unavailable check refunds the unit and frees the slot.
  {
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline, config: { limitGenerationsPerDeviceDay: 1 } });
    await expectRefusal('a generation whose policy check is down', await postGenerate(h.app, { prompt: '[[policy-down]] please' }, DEVICE_A), 503, 'policy_unavailable', null);
    eq('the pipeline was never invoked', pipeline.runs, 0);
    eq('the unavailable check released its slot', h.slots.generations, 0);
    eq('the unit was refunded', await h.usageStore.generationUnits(AT_2200_UTC), 0);
    eq('the unavailable row names the policy_unavailable refusal', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), ['policy_unavailable']);
    const retry = await postGenerate(h.app, PROMPT, DEVICE_A);
    eq('the retry after recovery is admitted, not daily_limit', retry.status, 200);
    h.inFlight.abortAll();
    check('cleanup: the held generation ended', await waitFor(() => h.slots.generations === 0));
  }

  // A 402 on the check is the operator's credit, not a check worth retrying (#321). On a free slot...
  {
    invalidateCreditCache();
    const pipeline = new HeldPipeline();
    const credit = sequencedCreditTransport([10, 0.1]);
    const classifier = new ScriptedModelClient(ROSTER, [{ role: 'rewrite', deltas: [], error: new OpenRouterCreditError('OpenRouter: payment required (402)') }]);
    const h = harness({ pipeline, policy: modelPolicy(classifier), creditTransport: credit.transport });
    await expectRefusal('a generation whose policy check is answered 402', await postGenerate(h.app, PROMPT, DEVICE_A), 503, 'budget_exhausted', null);
    eq('402 on the check: the pipeline was never invoked, and the slot is free', [pipeline.runs, h.slots.generations], [0, 0]);
    eq('402 on the check: the unit was refunded', await h.usageStore.generationUnits(AT_2200_UTC), 0);
    eq('402 on the check: the row names budget_exhausted', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => [s.outcome, s.failureReason]), [['unavailable', 'budget_exhausted']]);
    await expectRefusal('402 on the check: the next generation', await postGenerate(h.app, PROMPT, DEVICE_A), 503, 'budget_exhausted', null);
    eq('402 on the check: it was refused by a fresh credit lookup, before another classifier call', [credit.lookups(), classifier.requests.length], [2, 1]);
  }
  // ... and in line.
  {
    invalidateCreditCache();
    const pipeline = new HeldPipeline();
    const classifier = new ScriptedModelClient(ROSTER, [
      { role: 'rewrite', deltas: ['{"verdict":"allow"}'] },
      { role: 'rewrite', deltas: [], error: new OpenRouterCreditError('OpenRouter: payment required (402)') },
    ]);
    const h = harness({ pipeline, policy: modelPolicy(classifier), lineClock: new ManualLineClock(), config: { maxConcurrentGenerations: 1 } });
    await postGenerate(h.app, { prompt: 'first' }, DEVICE_A);
    const res = await postGenerate(h.app, { prompt: 'second' }, DEVICE_B);
    await expectRefusal('402 on a check in line', res, 503, 'budget_exhausted', null);
    const id = res.headers.get(REQUEST_ID_HEADER) ?? '';
    eq('402 on a check in line: the policy-check row names budget_exhausted', h.usageStore.settlesFor(`${id}:policy-check`).map((r) => [r.outcome, r.failureReason]), [['unavailable', 'budget_exhausted']]);
    h.inFlight.abortAll();
    check('cleanup: the held generation ended', await waitFor(() => h.slots.generations === 0));
  }

  // A classifier timeout is not an allow.
  {
    const classifier = new ControlledModelClient([STALL], 'gen-policy-timeout');
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline, policy: modelPolicy(classifier, 30) });
    await expectRefusal('a classifier that never answers', await postGenerate(h.app, PROMPT, DEVICE_A), 503, 'policy_unavailable', null);
    eq('the pipeline was never invoked', pipeline.runs, 0);
    eq('the device\'s daily count is unchanged', await h.usageStore.generationUnits(AT_2200_UTC), 0);
  }

  // The provider can complete and meter the classifier call before returning malformed verdict
  // text. That is retried once and still fails closed, but both calls' usage and cost are real and
  // must be retained.
  {
    const classifierUsage: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
    const classifierId = 'gen-policy-malformed';
    const retryId = 'gen-policy-malformed-retry';
    const classifier = new ScriptedModelClient(ROSTER, [
      { role: 'rewrite', deltas: ['{"verdict":"maybe"}'], usage: classifierUsage, id: classifierId },
      { role: 'rewrite', deltas: ['{"verdict":"maybe"}'], usage: classifierUsage, id: retryId },
    ]);
    const stats = { usage: classifierUsage, totalCostUsd: 0.002 };
    const h = harness({
      pipeline: new HeldPipeline(),
      policy: modelPolicy(classifier),
      resolveTransport: statsTransport({ [classifierId]: stats, [retryId]: stats }).transport,
    });
    await expectRefusal(
      'a malformed but metered classifier verdict',
      await postGenerate(h.app, PROMPT, DEVICE_A),
      503,
      'policy_unavailable',
      null,
    );
    await h.tracker.drain(2000);
    const bothCalls = sumUsage(classifierUsage, classifierUsage);
    eq('both failed-closed classifier calls are credited', await h.usageStore.read(DEVICE_A), bothCalls);
    eq('the daily unit is still refunded', await h.usageStore.generationUnits(AT_2200_UTC), 0);
    eq('the unavailable ledger row retains both calls\' usage', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.usage), [bothCalls]);
    const cost = h.usageStore.costFor(h.usageStore.admitted[0]);
    eq('the classifier cost resolves on the unavailable ledger row', cost, { requestId: h.usageStore.admitted[0], state: 'resolved', costUsd: 0.004 });
  }

  // OpenRouter exposes an id from the first chunk even if the stream then fails before usage. The
  // route still fails closed, but resolution can recover the provider's authoritative accounting.
  {
    const classifierId = 'gen-policy-failed';
    const reconciledUsage: Usage = { promptTokens: 7, completionTokens: 4, totalTokens: 11 };
    const classifier = new ScriptedModelClient(ROSTER, [
      { role: 'rewrite', deltas: [], error: new Error('classifier connection reset'), id: classifierId },
    ]);
    const h = harness({
      pipeline: new HeldPipeline(),
      policy: modelPolicy(classifier),
      resolveTransport: statsTransport({ [classifierId]: { usage: reconciledUsage, totalCostUsd: 0.008 } }).transport,
    });
    await expectRefusal(
      'a classifier failure with a provider id',
      await postGenerate(h.app, PROMPT, DEVICE_A),
      503,
      'policy_unavailable',
      null,
    );
    await h.tracker.drain(2000);
    eq('the resolver credits usage from the known classifier id', await h.usageStore.read(DEVICE_A), reconciledUsage);
    const cost = h.usageStore.costFor(h.usageStore.admitted[0]);
    eq('the resolver records cost from the known classifier id', cost, { requestId: h.usageStore.admitted[0], state: 'resolved', costUsd: 0.008 });
  }
}

// ─── The stream's single teardown path ──────────────────────────────────────

async function expectTornDown(label: string, h: Harness, outcome: RequestOutcome): Promise<void> {
  check(`${label}: the generation slot is free`, await waitFor(() => h.slots.generations === 0));
  eq(`${label}: the slot was released exactly once`, h.slots.releaseCalls, [1]);
  eq(`${label}: the ledger row settled once, as ${outcome}`, h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.outcome), [outcome]);
  eq(`${label}: the in-flight registry is empty`, h.inFlight.size, 0);
}

async function testTerminalAndCancel(): Promise<void> {
  section('Generate teardown: terminal event, stream cancel, Request.signal');

  // Terminal.
  {
    const h = harness({ config: { maxConcurrentGenerations: 1 } });
    const events = await readEvents('a delivered run', await postGenerate(h.app, PROMPT, DEVICE_A));
    eq('a delivered run ends in one result', events.filter((e) => e.type === 'result' || e.type === 'failure').length, 1);
    await expectTornDown('terminal', h, 'delivered');
    eq('terminal: a delivered row carries no failure reason', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), [undefined]);
    const next = await postGenerate(h.app, PROMPT, DEVICE_A);
    eq('terminal: the device immediately generates again', next.status, 200);
    await readEvents('the follow-up run', next);
  }

  // Client cancel of the SSE body.
  {
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline });
    const res = await postGenerate(h.app, PROMPT, DEVICE_A);
    const reader = res.body!.getReader();
    check('cancel: a first frame arrived', (await within(readUntil(reader, '\n\n'))) !== TIMED_OUT);
    await reader.cancel();
    await expectTornDown('cancel', h, 'aborted');
    eq('cancel: the device generates again', (await postGenerate(h.app, PROMPT, DEVICE_A)).status, 200);
    h.inFlight.abortAll();
  }

  // Request.signal alone, with the SSE body never cancelled.
  {
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline });
    const client = new AbortController();
    const res = await postGenerate(h.app, PROMPT, DEVICE_A, client.signal);
    const reader = res.body!.getReader();
    check('Request.signal: a first frame arrived', (await within(readUntil(reader, '\n\n'))) !== TIMED_OUT);
    client.abort();
    await expectTornDown('Request.signal', h, 'aborted');
    const rest = await within(readToEnd(reader));
    check('Request.signal: the stream closed with no terminal event', rest !== TIMED_OUT && terminalCount(rest) === 0);
  }
}

async function testAbortSuppressesEvents(): Promise<void> {
  section('Generate stream: at most one terminal event, and none after an abort');

  // A pipeline that ignores its signal still gets nothing forwarded once the request aborted.
  {
    const pipeline = new SignalIgnoringPipeline();
    const h = harness({ pipeline });
    const client = new AbortController();
    const res = await postGenerate(h.app, PROMPT, DEVICE_A, client.signal);
    const reader = res.body!.getReader();
    check('ignored abort: a first frame arrived', (await within(readUntil(reader, '\n\n'))) !== TIMED_OUT);
    client.abort();
    pipeline.release();
    const rest = await within(readToEnd(reader));
    check('ignored abort: no event is forwarded after the abort', rest !== TIMED_OUT && !rest.includes('event: '));
    await expectTornDown('ignored abort', h, 'aborted');
  }

  // A pipeline that emits two terminals gets exactly one through.
  {
    const pipeline: Pipeline = {
      async *run(): AsyncIterable<GenerationEvent> {
        yield { type: 'usage', usage: RUN_USAGE };
        yield { type: 'result', app: RESULT_APP };
        yield { type: 'failure', reason: 'a second terminal', attempts: 1, diagnostics: [] };
      },
    };
    const h = harness({ pipeline });
    const events = await readEvents('two terminals', await postGenerate(h.app, PROMPT, DEVICE_A));
    eq('two terminals from the pipeline → exactly one on the wire', events.filter((e) => e.type === 'result' || e.type === 'failure').length, 1);
    eq('the first terminal is the one delivered', events.at(-1)?.type, 'result');
    await expectTornDown('two terminals', h, 'delivered');
  }
}

async function testTerminalSettlementRecovery(persistent: boolean): Promise<void> {
  const label = persistent ? 'persistent settlement failure' : 'transient settlement failure';
  section(`Generate teardown: ${label}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-generate-settle-'));
  const dbPath = path.join(dir, 'usage.sqlite');
  const sqlite = new NodeSqliteUsageStore(dbPath);
  const usageStore = new RecordingUsageStore(sqlite);
  const settle = usageStore.settle.bind(usageStore);
  let settleCalls = 0;
  usageStore.settle = async (requestId, params) => {
    settleCalls++;
    if (persistent || settleCalls === 1) throw new Error('injected settlement failure');
    await settle(requestId, params);
  };
  const stats = statsTransport({ 'gen-settlement': { usage: RUN_USAGE, totalCostUsd: 0.125 } });
  const pipeline: Pipeline = {
    async *run(_request: GenerateRequest, _signal?: AbortSignal, trace?: RunTrace): AsyncIterable<GenerationEvent> {
      trace?.generationIds.push('gen-settlement');
      yield { type: 'usage', usage: RUN_USAGE };
      yield { type: 'result', app: RESULT_APP };
    },
  };
  const h = harness({ pipeline, usageStore, resolveTransport: stats.transport });
  try {
    const events = await readEvents(label, await postGenerate(h.app, PROMPT, DEVICE_A));
    eq(`${label}: the delivered result remains readable without an extra terminal`, events.map((e) => e.type), ['usage', 'result']);
    eq(`${label}: settlement stops after one retry`, settleCalls, 2);
    eq(`${label}: capacity is released once`, h.slots.releaseCalls, [1]);
    eq(`${label}: no generation remains active`, [h.slots.generations, h.inFlight.size], [0, 0]);
    await drained(label, h.tracker);
    eq(`${label}: provider reconciliation still runs once`, stats.fetches(), 1);
    eq(`${label}: tokens are credited once`, await sqlite.read(DEVICE_A), RUN_USAGE);
    const reader = new DatabaseSync(dbPath);
    try {
      const row = reader.prepare('SELECT ended_at, outcome, prompt_tokens, completion_tokens, cost_state, cost_usd FROM requests').get();
      eq(`${label}: cost resolves and recoverable settlement preserves its original outcome`, { ...row }, {
        ended_at: persistent ? null : AT_2200_UTC,
        outcome: persistent ? null : 'delivered',
        prompt_tokens: persistent ? 0 : RUN_USAGE.promptTokens,
        completion_tokens: persistent ? 0 : RUN_USAGE.completionTokens,
        cost_state: 'resolved',
        cost_usd: 0.125,
      });
    } finally {
      reader.close();
    }
  } finally {
    await h.tracker.drain(WAIT_MS);
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testErrorExpiryAndDrain(): Promise<void> {
  section('Generate teardown: pipeline error, wall-clock expiry, drain abort');

  // A pipeline error.
  {
    const pipeline: Pipeline = {
      async *run(): AsyncIterable<GenerationEvent> {
        yield { type: 'stage', stage: 'plan', status: 'start' };
        throw new Error('pipeline exploded');
      },
    };
    const h = harness({ pipeline });
    const res = await postGenerate(h.app, PROMPT, DEVICE_A);
    check('error: the stream errors', (await within(caught(() => readSseResponse(res).then(() => undefined)))) instanceof Error);
    await expectTornDown('error', h, 'failed');
    eq('error: a pipeline that throws before any failure terminal settles as internal_error', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), ['internal_error']);
  }

  // The run's wall-clock budget, on the real machine.
  {
    const model = new ControlledModelClient([STALL], 'gen-expiry');
    const clock = new ManualTimerClock();
    const h = harness({ pipeline: machinePipeline(model, clock, ROSTER) });
    const res = await postGenerate(h.app, PROMPT, DEVICE_A);
    check('expiry: the model call started', await waitFor(() => model.calls.length === 1));
    clock.fireAll();
    const events = await readEvents('expiry', res);
    eq('expiry: the stream ends with usage then one failure', events.slice(-2).map((e) => e.type), ['usage', 'failure']);
    eq('expiry: exactly one terminal event', events.filter((e) => e.type === 'result' || e.type === 'failure').length, 1);
    const last = events.at(-1);
    eq('expiry: the failure says it took too long', last?.type === 'failure' ? last.reason : undefined, EXPIRED_REASON);
    check('expiry: the model transport observed the abort', model.calls[0]?.aborted === true);
    await expectTornDown('expiry', h, 'expired');
    eq('expiry: the ledger row names the expired code', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), ['expired']);
  }

  // The run expires, then the request is aborted before the failure terminal is sent.
  {
    const model = new ControlledModelClient([STALL], 'gen-expiry-aborted');
    const clock = new ManualTimerClock();
    const h = harness({ pipeline: machinePipeline(model, clock, ROSTER) });
    await postGenerate(h.app, PROMPT, DEVICE_A);
    check('expiry then abort: the model call started', await waitFor(() => model.calls.length === 1));
    clock.fireAll();
    h.inFlight.abortAll();
    await expectTornDown('expiry then abort', h, 'expired');
    eq('expiry then abort: the row still names the expired code', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), ['expired']);
  }

  // A drain abort.
  {
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline });
    const res = await postGenerate(h.app, PROMPT, DEVICE_A);
    eq('drain: the generation is registered in flight', h.inFlight.size, 1);
    h.inFlight.abortAll();
    await expectTornDown('drain', h, 'aborted');
    const text = await within(readToEnd(res.body!.getReader()));
    check('drain: the aborted stream carries no terminal event', text !== TIMED_OUT && terminalCount(text) === 0);
  }
}

async function testMidRunCreditExhaustion(): Promise<void> {
  section('Generate: a mid-run 402 ends in one failure and invalidates the credit cache');

  invalidateCreditCache();
  const credit = sequencedCreditTransport([10, 0.1]);
  const model = new ScriptedModelClient(ROSTER, [
    { role: 'plan', deltas: [], error: new FakeProviderCreditError('insufficient credit') },
  ]);
  const h = harness({ pipeline: machinePipeline(model, new ManualTimerClock(), ROSTER), config: { minCreditUsd: 0.5 }, creditTransport: credit.transport });

  const events = await readEvents('402', await postGenerate(h.app, PROMPT, DEVICE_A));
  const terminals = events.filter((e) => e.type === 'result' || e.type === 'failure');
  eq('402: exactly one terminal event', terminals.length, 1);
  const last = events.at(-1);
  eq('402: it is a failure naming the budget', last?.type === 'failure' ? last.reason : undefined, CREDIT_EXHAUSTED_REASON);
  eq('402: no repair attempt followed', model.requests.length, 1);
  await expectTornDown('402', h, 'failed');
  eq('402: the ledger row names the credit_exhausted code', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), ['credit_exhausted']);

  await expectRefusal('402: the same device immediately generates again', await postGenerate(h.app, PROMPT, DEVICE_A), 503, 'budget_exhausted', null);
  eq('402: the cached credit was invalidated, so the key was looked up again', credit.lookups(), 2);
}

// ─── Cost and token reconciliation ──────────────────────────────────────────

const STATS_USAGE: Usage = { promptTokens: 7, completionTokens: 11, totalTokens: 18 };

function sumUsage(a: Usage, b: Usage): Usage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

async function drained(label: string, tracker: ResolveTracker): Promise<void> {
  await tracker.drain(WAIT_MS);
  eq(`${label}: every resolution finished`, tracker.pendingCount, 0);
}

/** A recording store whose first `failures` credits reject, as a store that gave up its retries. */
class FailingCreditStore extends RecordingUsageStore {
  constructor(private failures: number) {
    super();
  }

  override credit(deviceId: string, usage: Usage): Promise<void> {
    if (this.failures > 0) {
      this.failures--;
      return Promise.reject(new Error('usage store unavailable'));
    }
    return super.credit(deviceId, usage);
  }
}

/** The in-stream credit is awaited between the run's `usage` event and its terminal event. A store
 *  that gives up must not end the stream without that terminal, and the tokens it failed to credit
 *  go to the teardown's reconciliation. */
async function testFailedInStreamCredit(): Promise<void> {
  section('Generate: an in-stream credit that fails still ends the stream in its one terminal event');
  const pipeline: Pipeline = {
    async *run(_request: GenerateRequest, _signal?: AbortSignal, trace?: RunTrace): AsyncIterable<GenerationEvent> {
      trace?.generationIds.push('gen-1');
      yield { type: 'usage', usage: RUN_USAGE };
      yield { type: 'result', app: RESULT_APP };
    },
  };
  const stats = { 'gen-1': { usage: STATS_USAGE, totalCostUsd: 0.012 } };

  for (const [label, failures] of [['credit always failing', Number.POSITIVE_INFINITY], ['credit failing once', 1]] as const) {
    const usageStore = new FailingCreditStore(failures);
    const h = harness({ pipeline, usageStore, resolveTransport: statsTransport(stats).transport });
    const res = await postGenerate(h.app, PROMPT, DEVICE_A);
    // A stream that errors is a failed check here, not a rejection that aborts the suite.
    const read = await within(readSseResponse(res).then((r) => r.events.map((e) => e.data), (err: unknown) => err));
    check(`${label}: the stream ended without an error`, Array.isArray(read), String(read));
    const events: GenerationEvent[] = Array.isArray(read) ? read : [];
    eq(`${label}: the stream carries the usage and then the run's own result`, events.map((e) => e.type), ['usage', 'result']);
    eq(`${label}: exactly one terminal event`, terminalsIn(events), 1);
    await drained(label, h.tracker);
    eq(`${label}: the row settled delivered`, h.usageStore.settlesFor(h.usageStore.admitted[0]).map((r) => r.outcome), ['delivered']);
    eq(`${label}: the run is still costed`, h.usageStore.costFor(h.usageStore.admitted[0])?.state, 'resolved');
    if (failures === 1) {
      eq(`${label}: the uncredited tokens are reconciled from the provider, once`, await h.usageStore.read(DEVICE_A), STATS_USAGE);
    }
  }
}

async function testCostAndReconciliation(): Promise<void> {
  section('Generate: cost resolution and aborted-run reconciliation on the ledger row');

  // A delivered run's three model calls are costed; tokens are credited once, from `usage`.
  {
    const stats = statsTransport({
      'gen-1': { usage: STATS_USAGE, totalCostUsd: 0.012 },
      'gen-2': { usage: STATS_USAGE, totalCostUsd: 0.03 },
      'gen-3': { usage: STATS_USAGE, totalCostUsd: 0.004 },
    });
    const pipeline: Pipeline = {
      async *run(_request: GenerateRequest, _signal?: AbortSignal, trace?: RunTrace): AsyncIterable<GenerationEvent> {
        trace?.generationIds.push('gen-1', 'gen-2', 'gen-3');
        yield { type: 'usage', usage: RUN_USAGE };
        yield { type: 'result', app: RESULT_APP };
      },
    };
    const h = harness({ pipeline, resolveTransport: stats.transport });
    await readEvents('delivered cost', await postGenerate(h.app, PROMPT, DEVICE_A));
    await drained('delivered cost', h.tracker);
    const cost = h.usageStore.costFor(h.usageStore.admitted[0]);
    eq('delivered cost: resolved', cost?.state, 'resolved');
    check('delivered cost: 0.012 + 0.030 + 0.004 = 0.046', Math.abs((cost?.costUsd ?? 0) - 0.046) < 1e-9, JSON.stringify(cost));
    eq('delivered cost: the device was credited exactly once, from the usage event', await h.usageStore.read(DEVICE_A), RUN_USAGE);
  }

  // A run cancelled after an uncached classifier call and one model call: both are costed, the
  // classifier's tokens count once, and the run's tokens are reconciled once.
  {
    const CLASSIFIER_USAGE: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
    const classifier = new ScriptedModelClient(ROSTER, [
      { role: 'rewrite', deltas: ['{"verdict":"allow"}'], usage: CLASSIFIER_USAGE, id: 'gen-policy' },
    ]);
    const stats = statsTransport({
      'gen-policy': { usage: CLASSIFIER_USAGE, totalCostUsd: 0.001 },
      'gen-run': { usage: STATS_USAGE, totalCostUsd: 0.02 },
    });
    const pipeline = new HeldPipeline('gen-run');
    const h = harness({ pipeline, policy: modelPolicy(classifier), resolveTransport: stats.transport });
    const res = await postGenerate(h.app, PROMPT, DEVICE_A);
    const reader = res.body!.getReader();
    check('cancelled cost: a first frame arrived', (await within(readUntil(reader, '\n\n'))) !== TIMED_OUT);
    await reader.cancel();
    await expectTornDown('cancelled cost', h, 'aborted');
    await drained('cancelled cost', h.tracker);
    const cost = h.usageStore.costFor(h.usageStore.admitted[0]);
    check('cancelled cost: the classifier and the run call are both costed', cost?.state === 'resolved' && Math.abs((cost.costUsd ?? 0) - 0.021) < 1e-9, JSON.stringify(cost));
    eq('cancelled cost: classifier tokens once + reconciled run tokens once', await h.usageStore.read(DEVICE_A), sumUsage(CLASSIFIER_USAGE, STATS_USAGE));
  }

  // A stream cancelled before any model call credits nothing and asks the provider for nothing.
  {
    const stats = statsTransport({});
    const pipeline = new HeldPipeline();
    const h = harness({ pipeline, resolveTransport: stats.transport });
    const res = await postGenerate(h.app, PROMPT, DEVICE_A);
    const reader = res.body!.getReader();
    check('no model call: a first frame arrived', (await within(readUntil(reader, '\n\n'))) !== TIMED_OUT);
    await reader.cancel();
    await expectTornDown('no model call', h, 'aborted');
    await drained('no model call', h.tracker);
    eq('no model call: no generation-stats request was issued', stats.fetches(), 0);
    eq('no model call: nothing was credited', (await h.usageStore.read(DEVICE_A)).totalTokens, 0);
  }
}

/** The real machine behind the route, every stage past the model delivering `RESULT_APP`. */
function deliveringMachinePipeline(model: ModelClient): Pipeline {
  const machine = new GenerationMachine({
    model,
    roster: ROSTER,
    promptInputs: { sdkReference: 'fake sdk reference', fewShotExamples: [] },
    check: { check: () => ({ diagnostics: [], manifest: { name: RESULT_APP.name, manifest: RESULT_APP.manifest, schema: RESULT_APP.schema } }) },
    build: { build: () => ({ ok: true, result: { bundle: RESULT_APP.bundle } }) },
    run: { run: () => ({ contained: true, diagnostics: [], record: RESULT_APP }) },
    clock: new ManualTimerClock(),
  });
  return { run: (request: GenerateRequest, signal?: AbortSignal, trace?: RunTrace) => machine.run(request, signal, trace) };
}

async function testProviderDropIsResentAndMetered(): Promise<void> {
  section('Generate: a provider drop mid-turn reaches the device as one restart, and the dropped attempt is still metered (beta-1 D10)');

  const PLAN_USAGE: Usage = { promptTokens: 5, completionTokens: 3, totalTokens: 8 };
  const RESENT_USAGE: Usage = { promptTokens: 20, completionTokens: 30, totalTokens: 50 };
  const model = new ScriptedModelClient(ROSTER, [
    {
      role: 'plan',
      deltas: [JSON.stringify({ screens: [{ name: 'Home', purpose: 'the only screen' }], initial: 'Home', state: [], capabilities: [], storageKeys: [] })],
      usage: PLAN_USAGE,
      id: 'gen-plan',
    },
    { role: 'engineer', deltas: ['import '], error: new OpenRouterNetworkError('stream read failed'), id: 'gen-dropped' },
    { role: 'engineer', deltas: [RESULT_APP.source], usage: RESENT_USAGE, id: 'gen-resent' },
  ]);
  const stats = statsTransport({
    'gen-plan': { usage: PLAN_USAGE, totalCostUsd: 0.001 },
    'gen-dropped': { usage: STATS_USAGE, totalCostUsd: 0.002 },
    'gen-resent': { usage: RESENT_USAGE, totalCostUsd: 0.004 },
  });
  const h = harness({ pipeline: deliveringMachinePipeline(model), resolveTransport: stats.transport });

  const events = await readEvents('provider drop', await postGenerate(h.app, PROMPT, DEVICE_A));
  eq(
    'provider drop: the stream voids the dropped tokens with one restart, then delivers',
    events.filter((e) => ['token', 'restart', 'result'].includes(e.type)).map((e) => e.type),
    ['token', 'restart', 'token', 'result'],
  );
  await expectTornDown('provider drop', h, 'delivered');
  await drained('provider drop', h.tracker);
  eq(
    'provider drop: the device is credited the usage event once, plus the dropped attempt reconciled from the provider',
    await h.usageStore.read(DEVICE_A),
    sumUsage(sumUsage(PLAN_USAGE, RESENT_USAGE), STATS_USAGE),
  );
  const cost = h.usageStore.costFor(h.usageStore.admitted[0]);
  check('provider drop: all three calls are costed', cost?.state === 'resolved' && Math.abs((cost.costUsd ?? 0) - 0.007) < 1e-9, JSON.stringify(cost));
}

const PLAN_TEXT = JSON.stringify({ screens: [{ name: 'Home', purpose: 'the only screen' }], initial: 'Home', state: [], capabilities: [], storageKeys: [] });
/** The `OpenRouter*Error` the client raises for a provider 503, as a stream frame or HTTP status. */
const upstream503 = (): OpenRouterNetworkError => new OpenRouterNetworkError('OpenRouter: HTTP 503', undefined, 503);

/** POST /v1/generate declaring `level` as the client's protocol level. */
async function postGenerateAtLevel(app: Harness['app'], level: number): Promise<Response> {
  const res = await within(
    Promise.resolve(
      app.request('/v1/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-whim-device': DEVICE_A, [PROTOCOL_HEADER]: String(level) },
        body: JSON.stringify(PROMPT),
      }),
    ),
  );
  if (res === TIMED_OUT) throw new Error('POST /v1/generate did not answer');
  return res;
}

function failureOf(events: readonly GenerationEvent[]): Extract<GenerationEvent, { type: 'failure' }> | undefined {
  const last = events.at(-1);
  return last?.type === 'failure' ? last : undefined;
}

async function testPlanTurnIsResent(): Promise<void> {
  section('Generate: a plan turn that fails upstream is sent once more, with no restart (#57, D4)');

  const model = new ScriptedModelClient(ROSTER, [
    { role: 'plan', deltas: [], error: upstream503(), id: 'gen-plan-1' },
    { role: 'plan', deltas: [PLAN_TEXT], id: 'gen-plan-2' },
    { role: 'engineer', deltas: [RESULT_APP.source] },
  ]);
  const h = harness({ pipeline: deliveringMachinePipeline(model) });
  const capture = captureLogs();
  let events: GenerationEvent[];
  let retried: Record<string, unknown>[];
  try {
    events = await readEvents('plan resend', await postGenerate(h.app, PROMPT, DEVICE_A));
    retried = withMessage(capture, 'model turn retried');
  } finally {
    capture.stop();
  }
  eq('plan resend: the run delivers', events.at(-1)?.type, 'result');
  check('plan resend: no restart event (a plan streams no tokens)', !events.some((e) => e.type === 'restart'));
  eq('plan resend: the plan was asked for twice, then the engineer once', model.requests.map((r) => r.role), ['plan', 'plan', 'engineer']);
  eq('plan resend: one model turn retried line, for the plan', retried.map((r) => r.role), ['plan']);
  await expectTornDown('plan resend', h, 'delivered');
}

async function testProviderUnavailableTerminal(): Promise<void> {
  section('Generate: a turn that fails upstream twice ends as provider_unavailable, and nothing else does (#66, D6)');

  // An engineer turn failing upstream twice: one failure with the sentence, no repair, the code on the ledger row.
  {
    const model = new ScriptedModelClient(ROSTER, [
      { role: 'plan', deltas: [PLAN_TEXT] },
      { role: 'engineer', deltas: [], error: upstream503() },
      { role: 'engineer', deltas: [], error: upstream503() },
    ]);
    const h = harness({ pipeline: deliveringMachinePipeline(model) });
    const events = await readEvents('engineer 503 twice', await postGenerate(h.app, PROMPT, DEVICE_A));
    eq('engineer 503 twice: exactly one terminal', events.filter((e) => e.type === 'result' || e.type === 'failure').length, 1);
    eq('engineer 503 twice: the failure carries the provider sentence', failureOf(events)?.reason, REFUSAL_HINTS.provider_unavailable);
    eq('engineer 503 twice: the machine constant is that sentence', PROVIDER_UNAVAILABLE_REASON, REFUSAL_HINTS.provider_unavailable);
    check('engineer 503 twice: the sentence names no vendor', !/openrouter|deepseek|qwen|openai/i.test(PROVIDER_UNAVAILABLE_REASON));
    check('engineer 503 twice: no repair stage ran', !events.some((e) => e.type === 'stage' && e.stage === 'repair'));
    eq('engineer 503 twice: the engineer was asked twice and no more', model.requests.map((r) => r.role), ['plan', 'engineer', 'engineer']);
    await expectTornDown('engineer 503 twice', h, 'failed');
    eq('engineer 503 twice: the ledger row names provider_unavailable', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), ['provider_unavailable']);
  }

  // A plan turn failing a network error and then a 429.
  {
    const model = new ScriptedModelClient(ROSTER, [
      { role: 'plan', deltas: [], error: new OpenRouterNetworkError('fetch failed') },
      { role: 'plan', deltas: [], error: new OpenRouterRateLimitError('OpenRouter: rate limit exceeded (429)') },
    ]);
    const h = harness({ pipeline: deliveringMachinePipeline(model) });
    const events = await readEvents('plan network then 429', await postGenerate(h.app, PROMPT, DEVICE_A));
    eq('plan network then 429: the same sentence', failureOf(events)?.reason, REFUSAL_HINTS.provider_unavailable);
    eq('plan network then 429: the ledger row names provider_unavailable', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), ['provider_unavailable']);
  }

  // The discriminating pair: the resend's own failure decides, and only an upstream one is the provider's.
  {
    const model = new ScriptedModelClient(ROSTER, [
      { role: 'plan', deltas: [], error: upstream503() },
      { role: 'plan', deltas: [], error: new OpenRouterAuthError('OpenRouter: unauthorized (401)') },
    ]);
    const h = harness({ pipeline: deliveringMachinePipeline(model) });
    const events = await readEvents('503 then 401', await postGenerate(h.app, PROMPT, DEVICE_A));
    eq('503 then 401: the generic sentence', failureOf(events)?.reason, GENERIC_INTERNAL_ERROR_REASON);
    eq('503 then 401: the ledger row names internal_error', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), ['internal_error']);
  }
  {
    invalidateCreditCache();
    const model = new ScriptedModelClient(ROSTER, [
      { role: 'plan', deltas: [], error: upstream503() },
      { role: 'plan', deltas: [], error: new OpenRouterCreditError('OpenRouter: payment required (402)') },
    ]);
    const h = harness({ pipeline: deliveringMachinePipeline(model) });
    const events = await readEvents('503 then 402', await postGenerate(h.app, PROMPT, DEVICE_A));
    eq('503 then 402: the budget sentence', failureOf(events)?.reason, CREDIT_EXHAUSTED_REASON);
    eq('503 then 402: the ledger row names credit_exhausted', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), ['credit_exhausted']);
  }
}

async function testProviderUnavailableCauseIsLevelGated(): Promise<void> {
  section('Generate: only the provider_unavailable terminal carries cause, and a level-1 client never receives it (#66, D11)');

  const endings: { label: string; errors: unknown[]; reason: string; cause: 'provider_unavailable' | undefined }[] = [
    { label: 'provider_unavailable', errors: [upstream503(), upstream503()], reason: REFUSAL_HINTS.provider_unavailable, cause: 'provider_unavailable' },
    { label: 'internal_error', errors: [upstream503(), new OpenRouterAuthError('OpenRouter: unauthorized (401)')], reason: GENERIC_INTERNAL_ERROR_REASON, cause: undefined },
    { label: 'credit_exhausted', errors: [upstream503(), new OpenRouterCreditError('OpenRouter: payment required (402)')], reason: CREDIT_EXHAUSTED_REASON, cause: undefined },
  ];
  for (const ending of endings) {
    for (const level of [1, 2]) {
      invalidateCreditCache();
      const label = `${ending.label} at level ${level}`;
      const model = new ScriptedModelClient(
        ROSTER,
        ending.errors.map((error) => ({ role: 'plan' as const, deltas: [], error })),
      );
      const h = harness({ pipeline: deliveringMachinePipeline(model) });
      const failure = failureOf(await readEvents(label, await postGenerateAtLevel(h.app, level)));
      eq(`${label}: the reason is the same at every level`, failure?.reason, ending.reason);
      const expectCause = level >= 2 ? ending.cause : undefined;
      check(
        `${label}: ${expectCause ? 'carries cause provider_unavailable' : 'carries no cause key'}`,
        expectCause ? failure?.cause === expectCause : failure !== undefined && !('cause' in failure),
        JSON.stringify(failure),
      );
    }
  }
}

// ─── Server state ────────────────────────────────────────────────────────────

function fileContains(filePath: string, marker: string): boolean {
  return fs.readFileSync(filePath).includes(Buffer.from(marker, 'utf8'));
}

async function testDataDirectoryHoldsOnlyTheTwoStores(): Promise<void> {
  section('specs/generation-server "Nothing but the two stores persists"');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-datadir-'));
  const markers = {
    clarify: 'MARKER-CLARIFY-5b1f',
    rewrite: 'MARKER-REWRITE-9c2e',
    generate: 'MARKER-GENERATE-3d7a',
    report: 'MARKER-REPORT-8e4c',
  };
  try {
    const usageStore = new NodeSqliteUsageStore(path.join(dataDir, 'usage.db'));
    const reportStore = new NodeSqliteReportStore(path.join(dataDir, 'reports.db'));
    const tracker = new ResolveTracker();
    const rewriteModel = new ScriptedModelClient(ROSTER, [
      {
        role: 'rewrite',
        deltas: [JSON.stringify({ rewrittenPrompt: `a detailed ${markers.rewrite}`, plan: [{ label: 'What it is', text: markers.rewrite }] })],
      },
    ]);
    const app = createApp({
      pipeline: createStubPipeline(0),
      usageStore,
      reportStore,
      model: rewriteModel,
      roster: ROSTER,
      stub: true,
      config: { ...loadServerConfig({}), now: () => AT_2200_UTC },
      resolver: { tracker, bounds: FAST_RESOLVE_BOUNDS },
    });
    const post = (route: string, body: unknown): Promise<Response> => postJson(app, route, body, DEVICE_A);

    eq('clarify with a marker → 200', (await post('/v1/clarify', { prompt: `a tracker ${markers.clarify}` })).status, 200);
    eq('rewrite with a marker → 200', (await post('/v1/rewrite', { prompt: `a tracker ${markers.rewrite}` })).status, 200);
    const generated = await post('/v1/generate', { prompt: `a tracker ${markers.generate}` });
    eq('generate with a marker → 200', generated.status, 200);
    const events = await readEvents('generate with a marker', generated);
    eq('the marker generation delivers exactly one result', events.filter((e) => e.type === 'result' || e.type === 'failure').map((e) => e.type), ['result']);
    const report = {
      reason: 'other',
      note: `${markers.report}-note`,
      appName: `${markers.report}-app`,
      prompt: `${markers.report}-prompt`,
      source: `${markers.report}-source`,
    };
    const reported = await post('/v1/report', report);
    eq('report with markers in every content field → 202', reported.status, 202);
    const { reportId } = await reported.json() as { reportId: string };
    check('the accepted report has an id', typeof reportId === 'string' && reportId.length > 0);
    eq('the stored report preserves every supplied field', await reportStore.get(reportId), {
      reportId,
      receivedAt: AT_2200_UTC,
      deviceId: DEVICE_A,
      ...report,
    });
    await drained('data directory', tracker);
    usageStore.close();
    reportStore.close();

    const entries = fs.readdirSync(dataDir).sort((a, b) => a.localeCompare(b));
    check('the directory holds only the usage and report databases and their sidecars', entries.every((e) => /^(usage|reports)\.db(-wal|-shm)?$/.test(e)), JSON.stringify(entries));
    check('both databases exist', entries.includes('usage.db') && entries.includes('reports.db'), JSON.stringify(entries));
    const usageFiles = entries.filter((e) => e.startsWith('usage.db')).map((e) => path.join(dataDir, e));
    const reportFiles = entries.filter((e) => e.startsWith('reports.db')).map((e) => path.join(dataDir, e));
    for (const [kind, marker] of Object.entries(markers)) {
      check(`the usage database holds no ${kind} marker`, !usageFiles.some((f) => fileContains(f, marker)));
    }
    for (const field of ['note', 'appName', 'prompt', 'source'] as const) {
      check(`the report database holds the ${field} marker`, reportFiles.some((f) => fileContains(f, report[field])));
    }
    for (const kind of ['clarify', 'rewrite', 'generate'] as const) {
      check(`the report database holds no ${kind} marker`, !reportFiles.some((f) => fileContains(f, markers[kind])));
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

/** JSON, or `undefined` when the body is not JSON at all — a plain-text 500, say. */
function parseJsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  // eslint-disable-next-line no-restricted-syntax -- intentional: "not JSON" is the answer this helper exists to give
  } catch {
    return undefined;
  }
}

/**
 * The generate twin of `routes-unary.suite.ts`'s store-blip case. `admitGeneration` releases the
 * slot when anything past the acquire throws — it must also settle the ledger row it had already
 * inserted, or a store blip quietly burns one of the device's daily generations and one unit of the
 * global ceiling on a row nothing will ever close. And the client gets this server's one error
 * shape, not Hono's plain-text 500.
 */
async function testThrowingStoreSettlesTheLedgerRow(): Promise<void> {
  section('Generate: a store blip during admission settles its ledger row and answers an ApiError');

  invalidateCreditCache();
  const meteredPolicy: ContentPolicy = {
    async check() {
      return { verdict: 'allow', calls: [{ usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } }] };
    },
  };
  const h = harness({ policy: meteredPolicy });
  h.usageStore.creditFailure = new Error('usage store unavailable');

  const res = await postGenerate(h.app, PROMPT, DEVICE_A);
  eq('the store blip answers 500', res.status, 500);
  // Read defensively: without the app-level handler this body is Hono's plain TEXT 500, and a
  // red-check must fail as an assertion, not as a JSON parse error that aborts the suite.
  const raw = await res.text();
  const body = ApiError.safeParse(parseJsonOrUndefined(raw));
  check('the body is the ApiError shape', body.success, raw.slice(0, 200));
  eq('the error code is internal_error', body.success ? body.data.error : undefined, 'internal_error');
  check('the internal message never reaches the client', !raw.includes('usage store unavailable'), raw.slice(0, 200));

  eq('one daily unit was taken', h.usageStore.admitted.length, 1);
  eq(
    'and its row was settled as an error, not left pending',
    h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.outcome),
    ['error'],
  );
  eq('  ... naming internal_error', h.usageStore.settlesFor(h.usageStore.admitted[0]).map((s) => s.failureReason), ['internal_error']);
  eq('the generation slot was released', h.slots.controller.counts().generations, 0);
  eq('the unit is NOT refunded — the classifier call it paid for already happened', await h.usageStore.generationUnits(AT_2200_UTC), 1);
}

export async function runRoutesGenerateTests(): Promise<void> {
  section('Generate route');
  await testCreditComesFirst();
  await testSizeAndValidationComeFirst();
  await testDeclaredFieldsValidated();
  await testSlotAndUnitOrder();
  await testGenerationCap();
  await testLineSlotFreesWhileWaiting();
  await testLineOrder();
  await testLineFull();
  await testLineTimeout();
  await testLineLeave();
  await testLinePolicyRefusal();
  await testLinePolicyCheckRows();
  await testLineCeilingAtSlot();
  await testDailyLimitAndCeiling();
  await testPolicyOutcomes();
  await testTerminalAndCancel();
  await testAbortSuppressesEvents();
  await testTerminalSettlementRecovery(false);
  await testTerminalSettlementRecovery(true);
  await testErrorExpiryAndDrain();
  await testMidRunCreditExhaustion();
  await testCostAndReconciliation();
  await testFailedInStreamCredit();
  await testProviderDropIsResentAndMetered();
  await testPlanTurnIsResent();
  await testProviderUnavailableTerminal();
  await testProviderUnavailableCauseIsLevelGated();
  await testThrowingStoreSettlesTheLedgerRow();
  await testDataDirectoryHoldsOnlyTheTwoStores();
}
