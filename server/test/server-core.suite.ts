/**
 * Server-core tests.
 * Driven by Hono's in-process app.request() and the test-side sse-reader.
 */
import * as vm from 'node:vm';
import { check, eq, section } from './harness';
import { readSseResponse } from './sse-reader';
import { captureLogs, withMessage } from './log-capture';
import { createApp } from '../src/app';
import { createStubPipeline, type Pipeline } from '../src/pipeline';
import { InMemoryUsageStore } from '../src/usage-store';
import { buildSseStream } from '../src/sse';
import { createSlotController } from '../src/admission/slots';
import { ScriptedModelClient } from './scripted-model';
import { PROTOCOL_HEADERS, TIMED_OUT, machinePipeline, waitFor, within } from './route-doubles';
import { defaultModelRoster, type ModelRoster } from '../src/generation/model';
import type { RunTrace } from '../src/generation/machine';
import { ResolveTracker, type UsageAndCostTransport } from '../src/usage/resolve';
import { createCheckStage } from '../src/generation/stages/check';
import { COMPAT_NOTICE_MAX_CHARS, ClarifyResponse, GenerationEvent, PROTOCOL_LEVEL, RewriteResponse, WireEnvelope } from '@whim/contract';
import type { Clarification, GenerateRequest, Usage, WireAppRecord } from '@whim/contract';

// Rewrite is now real-model-backed (task 7.2) — a scripted client stands in for OpenRouter so
// §5.5's "same input → same output" assertion stays meaningful: two freshly-scripted apps, each
// given the same rewrite turns, must surface the same (non-echoed) response.
//
// The route re-asks once when a reply has no `plan` (a prose reply parses with `rewrittenPrompt`
// set but no structured rows), so a prose-only fixture must script TWO identical turns — the
// second is the one the route actually keeps.
const REWRITE_TEST_ROSTER: ModelRoster = defaultModelRoster('vendor/rewrite-test', 'vendor/engineer-test');
function scriptedRewriteApp() {
  const model = new ScriptedModelClient(REWRITE_TEST_ROSTER, [
    { role: 'rewrite', deltas: [JSON.stringify({ rewrittenPrompt: 'Build a todo list app with add, complete, and delete actions.' })] },
    { role: 'rewrite', deltas: [JSON.stringify({ rewrittenPrompt: 'Build a todo list app with add, complete, and delete actions.' })] },
  ]);
  return createApp({
    pipeline: createStubPipeline(0),
    usageStore: new InMemoryUsageStore(),
    model,
    roster: REWRITE_TEST_ROSTER,
  });
}

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_HEADER = { 'x-whim-device': DEVICE_ID, ...PROTOCOL_HEADERS };

/** Build a test app with 0 delay and no keepalive (fast + deterministic). */
function testApp() {
  return createApp({
    pipeline: createStubPipeline(0),
    usageStore: new InMemoryUsageStore(),
  });
}

/** Post JSON to an app.request() and return the Response. */
async function post(
  app: ReturnType<typeof createApp>,
  path: string,
  body: unknown,
  headers?: Record<string, string>,
): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function testDeviceIdentity(): Promise<void> {
  section('Device-identity middleware (SPEC §3)');

  // §3.3 — /health and /healthz are exempt (no device header needed) and identify the service
  for (const path of ['/health', '/healthz']) {
    const app = testApp();
    const res = await app.request(path);
    eq(`${path} anonymous (no x-whim-device) 200`, res.status, 200);
    const body = (await res.json()) as { ok?: unknown; service?: unknown };
    eq(`${path} body ok field`, body.ok, true);
    eq(`${path} body service field`, body.service, 'whim-server');
  }


}

async function testSseFraming(): Promise<void> {
  section('SSE framing (SPEC §4)');

  // §4.1/4.2/4.4 — frame shape, monotonic ids, exactly one terminal last
  {
    const app = testApp();
    const res = await post(app, '/v1/generate', { prompt: 'hello' }, DEVICE_HEADER);
    eq('happy path generate → 200', res.status, 200);
    const ct = res.headers.get('content-type') ?? '';
    check('happy path content-type is event-stream', ct.includes('text/event-stream'));

    const { events, skippedFrames } = await readSseResponse(res);
    check('events is non-empty', events.length > 0);
    eq('happy path generate → 0 skipped frames', skippedFrames, 0);

    // §4.2 — strictly increasing ids
    let lastId = 0;
    let idsStrictlyIncreasing = true;
    for (const ev of events) {
      if (ev.id <= lastId) {
        idsStrictlyIncreasing = false;
        break;
      }
      lastId = ev.id;
    }
    check('SSE ids strictly increasing', idsStrictlyIncreasing);

    // §4.4 — exactly one terminal, always last
    const terminals = events.filter(
      (e) => e.data.type === 'result' || e.data.type === 'failure',
    );
    eq('exactly one terminal event', terminals.length, 1);
    const lastEvent = events.at(-1);
    check(
      'terminal event is last',
      lastEvent !== undefined &&
        (lastEvent.data.type === 'result' || lastEvent.data.type === 'failure'),
    );

    // §4.1 — event: field equals the data.type
    check(
      'all event: fields match their data.type',
      events.every((e) => e.event === e.data.type),
    );
  }

  // §4.3 — keepalive off → 0 keepalives
  {
    const app = createApp({
      pipeline: createStubPipeline(0),
      usageStore: new InMemoryUsageStore(),
      keepaliveMs: 0,
    });
    const res = await post(app, '/v1/generate', { prompt: 'hello' }, DEVICE_HEADER);
    const { keepaliveCount, skippedFrames } = await readSseResponse(res);
    eq('keepalive off → 0 keepalives', keepaliveCount, 0);
    eq('keepalive off → 0 skipped frames', skippedFrames, 0);
  }

  // §4.3 — keepalive on against a source that yields once and then holds → ≥1 keepalive
  {
    let releaseHold: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const holdingPipeline: Pipeline = {
      async *run(_request, signal) {
        yield { type: 'stage', stage: 'plan', status: 'start' };
        await hold;
        if (signal?.aborted) return;
        yield { type: 'usage', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
        yield { type: 'result', app: RACE_APP };
      },
    };
    const app = createApp({
      pipeline: holdingPipeline,
      usageStore: new InMemoryUsageStore(),
      keepaliveMs: 5,
    });
    const res = await post(app, '/v1/generate', { prompt: 'hello' }, DEVICE_HEADER);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const buffered = await within(readUntil(reader, decoder, (b) => b.includes(': keepalive')));
    check(
      'keepalive on → ≥1 keepalive while the source holds',
      buffered !== TIMED_OUT && buffered.includes(': keepalive'),
    );
    releaseHold();
    await reader.cancel();
  }

}

async function testStubPipelineEndpoints(): Promise<void> {
  section('Stub pipeline + endpoints (SPEC §5)');

  // §5.5 — a re-prompt's app context validates and reaches the model turn unchanged: the route
  // adds nothing and drops nothing (spec "A rewrite for an edit carries the app it is changing").
  // Two identical turns: a reply with no `plan` is asked for once more.
  {
    const model = new ScriptedModelClient(REWRITE_TEST_ROSTER, [
      { role: 'rewrite', deltas: [JSON.stringify({ rewrittenPrompt: 'Track habits and show a streak count.' })] },
      { role: 'rewrite', deltas: [JSON.stringify({ rewrittenPrompt: 'Track habits and show a streak count.' })] },
    ]);
    const app = createApp({
      pipeline: createStubPipeline(0),
      usageStore: new InMemoryUsageStore(),
      model,
      roster: REWRITE_TEST_ROSTER,
    });
    const res = await post(
      app,
      '/v1/rewrite',
      {
        prompt: 'add a streak count',
        app: { name: 'Habit Tracker', collections: [{ name: 'Completions', fields: ['Date'] }] },
      },
      DEVICE_HEADER,
    );
    eq('rewrite with an app context → 200', res.status, 200);
    const sent = model.requests[0]?.request.messages.map((m) => m.content).join('\n') ?? '';
    check('rewrite app context reaches the model turn (name)', sent.includes('Habit Tracker'));
    check('rewrite app context reaches the model turn (collection)', sent.includes('Completions'));
    check('rewrite app context reaches the model turn (field)', sent.includes('Date'));
  }

  // §5.5 — invalid rewrite body → 400
  {
    const app = scriptedRewriteApp();
    const res = await post(app, '/v1/rewrite', { notPrompt: 'oops' }, DEVICE_HEADER);
    eq('invalid rewrite body → 400', res.status, 400);
    const ct = res.headers.get('content-type') ?? '';
    check('invalid rewrite body → JSON', ct.includes('application/json'));
  }

  // §5.5 — rewrite unconfigured (no model/roster) → 502 ApiError, never a canned fallback
  {
    const app = testApp();
    const res = await post(app, '/v1/rewrite', { prompt: 'make a todo app' }, DEVICE_HEADER);
    eq('rewrite unconfigured → 502', res.status, 502);
    const body = (await res.json()) as { error: string; hint: string };
    check('rewrite unconfigured error has non-empty hint', body.hint.length > 0);
  }

}

async function testSseCancelClearsKeepalive(): Promise<void> {
  section('SSE cancel() clears keepalive interval (F1)');

  // F1 — cancel() on client disconnect must clear the keepalive interval immediately
  {
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;

    // stub state
    let intervalCb: (() => void) | null = null;
    let capturedHandle: ReturnType<typeof setInterval> | null = null;

    // Unique object so we can test identity in clearInterval
    const stubHandle = {} as ReturnType<typeof setInterval>;

    (globalThis as unknown as Record<string, unknown>).setInterval = (
      cb: () => void,
      _ms: number,
    ): ReturnType<typeof setInterval> => {
      intervalCb = cb;
      capturedHandle = stubHandle;
      return stubHandle;
    };

    (globalThis as unknown as Record<string, unknown>).clearInterval = (
      handle: ReturnType<typeof setInterval>,
    ): void => {
      if (handle === capturedHandle) intervalCb = null;
    };

    try {
      // Given: a source that never yields (simulates long-running generation).
      // Hand-rolled AsyncIterable (not a generator function) — its `next()` never resolves,
      // so there's no generator body for sonarjs's generator-without-yield rule to police.
      const neverYields: AsyncIterable<GenerationEvent> = {
        [Symbol.asyncIterator]: () => ({
          next: (): Promise<IteratorResult<GenerationEvent>> => new Promise(() => {}),
        }),
      };

      const stream = buildSseStream(neverYields, 50);

      // start() runs synchronously as part of stream construction — the interval should be
      // registered by the time getReader() returns (Node ReadableStream calls start() eagerly).
      // Allow one microtask tick for the async start() preamble to reach setInterval.
      await Promise.resolve();

      // Non-vacuity guard: interval must have been registered before we cancel
      check('non-vacuity: interval registered before cancel', intervalCb !== null);

      // When: client disconnects
      await stream.getReader().cancel();

      // Then: interval cleared within the same tick
      check('interval cleared by cancel', intervalCb === null);

    } finally {
      (globalThis as unknown as Record<string, unknown>).setInterval = realSetInterval;
      (globalThis as unknown as Record<string, unknown>).clearInterval = realClearInterval;
    }
  }
}

async function testSseOpeningFrame(): Promise<void> {
  section('SSE writes a keepalive frame as the stream opens');

  const dec = new TextDecoder();
  const heldSource = (release: Promise<void>): AsyncIterable<GenerationEvent> => ({
    async *[Symbol.asyncIterator]() {
      await release;
      yield { type: 'stage', stage: 'plan', status: 'start' };
    },
  });

  for (const keepaliveMs of [60_000, 0, undefined]) {
    let releaseHold: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const reader = buildSseStream(heldSource(hold), keepaliveMs).getReader();
    const label = `keepaliveMs=${String(keepaliveMs)}`;
    if (keepaliveMs) {
      const first = await within(reader.read());
      eq(
        `${label}: first chunk is the bare keepalive comment, before any event`,
        first === TIMED_OUT ? 'no first byte' : dec.decode(first.value),
        ': keepalive\n\n',
      );
      releaseHold();
      const second = await within(reader.read());
      check(
        `${label}: held event follows with id 1`,
        second !== TIMED_OUT && dec.decode(second.value).endsWith('id: 1\n\n'),
      );
    } else {
      releaseHold();
      const first = await within(reader.read());
      check(
        `${label}: first chunk is the event, no comment frame`,
        first !== TIMED_OUT && dec.decode(first.value).startsWith('event: stage'),
      );
    }
    await reader.cancel();
  }
}

const RACE_USAGE: Usage = { promptTokens: 10, completionTokens: 20, totalTokens: 30 };
const RACE_APP: WireAppRecord = {
  name: 'race-app',
  source: "import { Screen, Text } from 'vc-sdk'; export default defineApp({ render: () => <Screen><Text>Hi</Text></Screen> });",
  bundle: '(()=>{ /* race-app bundle */ })();',
  sourceMap: undefined,
  manifest: { capabilities: [] },
  schema: {},
};

/** A transport that resolves the fixed `usage` for exactly one generation id, `null` otherwise —
 *  matches `UsageAndCostTransport`'s "not yet resolved" contract for any other id. */
function makeFixedTransport(generationId: string, usage: Usage): UsageAndCostTransport {
  return {
    fetchStats: async (id: string) => (id === generationId ? { usage, totalCostUsd: 0 } : null),
  };
}

/** Single-attempt, no-delay reconcile bounds — deterministic and fast for tests whose transport
 *  resolves synchronously. */
const FAST_RECONCILE_BOUNDS = { maxAttempts: 1, totalBudgetMs: 2000, retryDelayMs: 0 };

/** Reads response body chunks until `predicate(buffered)` is true (or the stream ends). */
async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  predicate: (buffered: string) => boolean,
): Promise<string> {
  let buffered = '';
  while (!predicate(buffered)) {
    const { value, done } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
  }
  return buffered;
}

/**
 * server/src/routes/generate.ts — closing the completed-run double-credit race (reviewer finding:
 * `makeGenerateRoute` had zero direct coverage). A run that completes NORMALLY credits usage from
 * its `usage` event before its terminal event is ever observed. If the client
 * disconnects in the gap between those two events — a real disconnect window, not a contrived
 * one — the resolver must not re-credit the same run's tokens.
 */
async function testAbortDoubleCreditRace(): Promise<void> {
  section('Completed-run double-credit race on client disconnect (generate.ts)');

  // A run that completed normally (its `usage` event was credited) but whose client disconnects
  // before the terminal event was ever observed must credit usage exactly once, not twice.
  {
    const generationId = 'race-completed-1';
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let terminalEmitted = false;

    // Mirrors `GenerationMachine.emitCompletion`'s exact envelope: usage, then an abort check,
    // then the terminal — gated under test control so the disconnect can be placed deterministically
    // in that window instead of racing real timers.
    const pipeline: Pipeline = {
      async *run(_request: GenerateRequest, signal?: AbortSignal, trace?: RunTrace) {
        if (signal?.aborted) return;
        trace?.generationIds.push(generationId);
        yield { type: 'usage', usage: RACE_USAGE };
        await gate;
        if (signal?.aborted) return;
        terminalEmitted = true;
        yield { type: 'result', app: RACE_APP };
      },
    };

    const usageStore = new InMemoryUsageStore();
    const transport = makeFixedTransport(generationId, RACE_USAGE);
    const tracker = new ResolveTracker();
    const slots = createSlotController({ maxConcurrentGenerations: 3, maxConcurrentUnary: 3 });
    const app = createApp({
      pipeline,
      usageStore,
      slots,
      resolver: { transport, tracker, bounds: FAST_RECONCILE_BOUNDS },
    });

    const res = await post(app, '/v1/generate', { prompt: 'hello' }, DEVICE_HEADER);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const buffered = await readUntil(reader, decoder, (b) => b.includes('event: usage'));
    check('usage frame observed before disconnect', buffered.includes('event: usage'));

    // The client disconnects here: after usage was credited, before any terminal event.
    await reader.cancel();
    releaseGate();

    // The generation slot is released synchronously at the start of teardown, before the
    // resolver's tracked promise is registered — waiting for it first (as routes-generate.suite.ts
    // does) means the drain below is never racing a teardown that hasn't started yet.
    check('the generation slot frees once teardown runs', await waitFor(() => slots.counts().generations === 0));
    await tracker.drain(FAST_RECONCILE_BOUNDS.totalBudgetMs);

    check('a run that disconnects after usage never emits a terminal event', !terminalEmitted);
    const total = await usageStore.read(DEVICE_ID);
    eq(
      'a run that completed normally, disconnected before its terminal event, credits usage exactly once (not the doubled 20/40/60)',
      total,
      RACE_USAGE,
    );
  }

}

/**
 * Per-request logging — one structured record per request carrying method, path, status and
 * duration as NAMED FIELDS (obs-v1; spec "A request line carries fields"), so "arrived and
 * completed" is distinguishable from "never arrived", without a log call per SSE frame and without
 * leaking bodies/prompts/device ids.
 */
async function testRequestLogging(): Promise<void> {
  section('Per-request logging (spec "A request line carries fields")');

  const capture = captureLogs();
  try {
    // Non-streaming: a plain 200 logs exactly once, on the way out of the middleware chain.
    {
      capture.records.length = 0;
      const app = testApp();
      await app.request('/healthz');
      const matches = withMessage(capture, 'request');
      eq('healthz logs exactly one record', matches.length, 1);
      eq('healthz record scope', matches[0]!.scope, 'request');
      eq('healthz record method field', matches[0]!.method, 'GET');
      eq('healthz record path field', matches[0]!.path, '/healthz');
      eq('healthz record status field', matches[0]!.status, 200);
      check('healthz record carries a duration field', typeof matches[0]!.durationMs === 'number');
    }

    // The second health path is logged by the same middleware, under its own path.
    {
      capture.records.length = 0;
      await testApp().request('/health');
      const matches = withMessage(capture, 'request');
      eq('health logs exactly one record', matches.length, 1);
      eq('health record path field', matches[0]!.path, '/health');
      eq('health record status field', matches[0]!.status, 200);
    }

    // Non-streaming error path: a validation 400 still logs exactly once with the real status.
    {
      capture.records.length = 0;
      const app = testApp();
      await post(app, '/v1/generate', { notPrompt: 'oops' }, DEVICE_HEADER);
      const matches = withMessage(capture, 'request');
      eq('invalid generate body logs exactly one record', matches.length, 1);
      eq('invalid generate body record status', matches[0]!.status, 400);
    }

    // Streaming: the record must not fire while the SSE body is still open — only once it settles
    // — and even then exactly once (not once per frame). That is what the duration measures.
    {
      capture.records.length = 0;
      capture.raw.length = 0;
      const app = testApp();
      const res = await post(app, '/v1/generate', { prompt: 'hello' }, DEVICE_HEADER);
      eq('no request record before the SSE stream has been drained', withMessage(capture, 'request').length, 0);

      const { events } = await readSseResponse(res);
      check('sanity: the stream actually produced events', events.length > 0);

      const matches = withMessage(capture, 'request');
      eq('generate stream logs exactly one record once settled (not once per frame)', matches.length, 1);
      eq('generate stream record method', matches[0]!.method, 'POST');
      eq('generate stream record path', matches[0]!.path, '/v1/generate');
      eq('generate stream record status', matches[0]!.status, 200);
      check('generate stream record carries a duration field', typeof matches[0]!.durationMs === 'number');

      // Privacy floor: never the prompt text or the device id in an emitted record.
      check(
        'no emitted record contains the prompt text',
        !capture.raw.some((l) => l.includes('hello')),
      );
      check(
        'no emitted record contains the device id',
        !capture.raw.some((l) => l.includes(DEVICE_ID)),
      );
    }
  } finally {
    capture.stop();
  }
}

/**
 * F4 — the stub-delivered bundle must actually DEFINE the app module, not blank-screen. Drives a
 * real `/v1/generate` to completion, then executes the result's `bundle` through `node:vm` with a
 * minimal `window` global mirroring how `src/runtime/web/loader.js` wraps a delivered bundle (a
 * bare `require` resolving the closed {vc-sdk, react, react-dom} allowlist, top-level `var`
 * landing on `window`). RED at BASE: the old stub bundle was `(()=>{ /* stub bundle *\/ })();` —
 * it defines nothing, so `window.__WHIM_APP_MODULE__` stays undefined.
 */
async function testStubBundleDefinesAppModule(): Promise<void> {
  section('Stub-delivered bundle actually defines the app module (F4)');

  const app = testApp();
  const res = await post(app, '/v1/generate', { prompt: 'make a todo app' }, DEVICE_HEADER);
  const { events } = await readSseResponse(res);
  const resultEvent = events.at(-1)!.data;
  if (resultEvent.type !== 'result') {
    check('F4: terminal event is result', false);
    return;
  }

  check('F4: bundle is non-empty', typeof resultEvent.app.bundle === 'string' && resultEvent.app.bundle.length > 0);

  const fakeRequire = (name: string): unknown => {
    if (name === 'vc-sdk') return { Screen: 'Screen', Text: 'Text', defineApp: (spec: unknown) => spec };
    if (name === 'react') return { createElement: () => ({}) };
    if (name === 'react-dom') return {};
    throw new Error(`unexpected require: ${name}`);
  };

  const window: Record<string, unknown> = { require: fakeRequire };
  window.window = window;
  vm.createContext(window);
  // Intentional: executing the server's OWN just-built stub bundle inside an isolated
  // node:vm sandbox context, mirroring how the trusted loader (src/runtime/web/loader.js)
  // executes a delivered bundle — this is the test, not a runtime code-injection path.
  // eslint-disable-next-line sonarjs/code-eval
  vm.runInContext(resultEvent.app.bundle, window);

  check('F4: window.__WHIM_APP_MODULE__ is defined and truthy', Boolean(window.__WHIM_APP_MODULE__));
}

/**
 * beta-1 fix-3 — the app the stub delivers is one the real check stage passes, and its record
 * says what its source declares: the stub writes `name`/`manifest`/`schema` by hand where the real
 * pipeline takes them from the check stage (`record.ts`). RED on the old `defineApp({ render })`
 * source, which declares no name and no screens. That it also mounts and runs is `e2e.ts`'s
 * `testStubAppRuns` (a real synthetic run, which needs Chromium).
 */
async function testStubAppPassesTheCheckStage(): Promise<void> {
  section('The stub app passes the real check stage, and its record matches its source (fix-3)');

  const res = await within(post(testApp(), '/v1/generate', { prompt: 'a day checklist' }, DEVICE_HEADER));
  const terminal = res === TIMED_OUT ? undefined : (await readSseResponse(res)).events.at(-1)?.data;
  if (terminal?.type !== 'result' || terminal.app.source === undefined) {
    check('setup: the stub delivered an app with its source', false, JSON.stringify(terminal));
    return;
  }
  const { app } = terminal;
  const report = await createCheckStage().check(terminal.app.source, {});
  eq('the check stage reports nothing', report.diagnostics.map((d) => `${d.kind}: ${d.message}`), []);
  eq('the record carries the declared name', app.name, report.manifest?.name);
  eq('the record carries the declared capabilities', app.manifest.capabilities, report.manifest?.manifest.capabilities);
  eq('the record carries the declared schema', app.schema, report.manifest?.schema);
}

/**
 * F5 — `/v1/rewrite` under WHIM_PIPELINE=stub must pass a `[[fail]]`-marked prompt through raw,
 * with no model call, so the marker survives into the `/v1/generate` request that follows (the
 * plan→rewrite→generate flow otherwise loses it: the pipeline only ever sees the REWRITTEN
 * prompt, and a paraphrasing rewrite model drops the marker before the stub pipeline can see it).
 * RED at BASE: no `stub` option existed, so the scripted model was always called and the
 * marker was lost.
 */
async function testStubRewritePreservesFailMarker(): Promise<void> {
  section('Stub rewrite passes the [[fail]] marker through untouched (F5)');

  const model = new ScriptedModelClient(REWRITE_TEST_ROSTER, [
    { role: 'rewrite', deltas: [JSON.stringify({ rewrittenPrompt: 'Build a todo list app with add, complete, and delete actions.' })] },
  ]);
  const app = createApp({
    pipeline: createStubPipeline(0),
    usageStore: new InMemoryUsageStore(),
    model,
    roster: REWRITE_TEST_ROSTER,
    stub: true,
  });

  const rewriteRes = await post(app, '/v1/rewrite', { prompt: 'do something [[fail]] please' }, DEVICE_HEADER);
  eq('F5: stub rewrite status 200', rewriteRes.status, 200);
  const rewriteBody = (await rewriteRes.json()) as { rewrittenPrompt: string };
  check(
    'F5: rewrittenPrompt still contains the [[fail]] marker',
    rewriteBody.rewrittenPrompt.includes('[[fail]]'),
  );
  eq('F5: stub rewrite makes zero model calls', model.requests.length, 0);

  // The short-circuit is keyed on the marker alone: a re-prompt of an installed app carries an
  // `app` context, and that must not push it onto the model path.
  const editRes = await post(
    app,
    '/v1/rewrite',
    { prompt: 'do something [[fail]] please', app: { name: 'Habit Tracker' } },
    DEVICE_HEADER,
  );
  eq('F5: stub rewrite of an existing app status 200', editRes.status, 200);
  check(
    'F5: an app-carrying stub rewrite still passes the marker through',
    ((await editRes.json()) as { rewrittenPrompt: string }).rewrittenPrompt.includes('[[fail]]'),
  );
  eq('F5: an app-carrying stub rewrite still makes zero model calls', model.requests.length, 0);

  const generateRes = await post(app, '/v1/generate', { prompt: rewriteBody.rewrittenPrompt }, DEVICE_HEADER);
  const { events } = await readSseResponse(generateRes);
  const lastType = events.at(-1)!.data.type;
  eq('F5: terminal event for the rewritten prompt is failure', lastType, 'failure');
}

/**
 * beta-1 fix-3 — under the stub, `/v1/rewrite` answers a prompt with no pipeline marker with a
 * canned plan and no model call, so the device's plan step (editing its fourth and later rows
 * included) runs without a key. Each clarify answer reaches the rewritten prompt a build is asked for,
 * and no question becomes a plan row, as the real prompt requires (#171). The answers are made from the stub clarify's own questions. RED
 * before fix-3: a plain prompt went to the model, or to a 502 `rewrite_not_configured` without one.
 */
async function testStubRewriteCannedPlan(): Promise<void> {
  section('Stub rewrite answers a plain prompt with a canned plan (fix-3)');

  // A model that would answer, so a call to it is recorded (an exhausted script throws unrecorded).
  const modelPlan = { rewrittenPrompt: 'A packing list.', plan: [{ label: 'List', text: 'Things to pack.' }] };
  const model = new ScriptedModelClient(REWRITE_TEST_ROSTER, [{ role: 'rewrite', deltas: [JSON.stringify(modelPlan)] }]);
  const withModel = createApp({ pipeline: createStubPipeline(0), usageStore: new InMemoryUsageStore(), model, roster: REWRITE_TEST_ROSTER, stub: true });
  const withoutModel = createApp({ pipeline: createStubPipeline(0), usageStore: new InMemoryUsageStore(), stub: true });

  const rewrite = async (app: ReturnType<typeof createApp>, body: unknown): Promise<RewriteResponse | undefined> => {
    const res = await within(post(app, '/v1/rewrite', body, DEVICE_HEADER));
    if (res === TIMED_OUT || res.status !== 200) return undefined;
    const parsed = RewriteResponse.safeParse(await res.json());
    return parsed.success ? parsed.data : undefined;
  };

  for (const [what, app] of [['with a model configured', withModel], ['with no model', withoutModel]] as const) {
    const plan = await rewrite(app, { prompt: 'a packing list' });
    check(`${what}: a plain prompt gets a 200 contract RewriteResponse`, plan !== undefined);
    check(`${what}: with at least five plan rows`, (plan?.plan?.length ?? 0) >= 5, JSON.stringify(plan));
    check(`${what}: every row has a label and a text`, (plan?.plan ?? []).every((row) => row.label.trim() !== '' && row.text.trim() !== ''));
    check(`${what}: and a rewritten prompt to build`, (plan?.rewrittenPrompt.trim() ?? '') !== '');
  }
  eq('the stub rewrite makes no model call', model.requests.length, 0);

  const asked = await within(post(withoutModel, '/v1/clarify', { prompt: 'a packing list' }, DEVICE_HEADER));
  const questions = asked === TIMED_OUT ? [] : ((await asked.json()) as ClarifyResponse).questions;
  const [delegated, several, typed] = questions;
  if (delegated === undefined || several === undefined || typed === undefined) {
    check('setup: the stub clarify asks three questions to answer', false, JSON.stringify(questions));
    return;
  }
  check('setup: the second question takes several picks and the third a typed answer', several.select === 'many' && several.options.length >= 2 && typed.other);
  const ownWords = 'Keeps a crossed-out copy';
  const typedPick = typed.options[0];
  const clarifications: Clarification[] = [
    { id: delegated.id, question: delegated.question, choices: [], decide: true },
    { id: several.id, question: several.question, choices: several.options.slice(0, 2) },
    { id: typed.id, question: typed.question, choices: [typedPick], other: ownWords },
  ];
  const answered = await rewrite(withoutModel, { prompt: 'a packing list', clarifications });
  const rows = answered?.plan ?? [];
  const naming = (clarification: Clarification): unknown[] => rows.filter((row) => `${row.label} ${row.text}`.includes(clarification.question));
  eq('no row restates a delegated question, which is on the page beside the plan (#171)', naming(clarifications[0]!), []);
  eq('nor one that was answered', clarifications.slice(1).flatMap(naming), []);
  eq('the rows are the canned ones, whatever was asked', rows, (await rewrite(withoutModel, { prompt: 'a packing list' }))?.plan);
  check('the answers reach the rewritten prompt a build is asked for', [...several.options.slice(0, 2), typedPick, ownWords].every((part) => answered?.rewrittenPrompt.includes(part)), answered?.rewrittenPrompt);
  check('  ... where a delegated question stays open', answered?.rewrittenPrompt.includes(delegated.question) === false, answered?.rewrittenPrompt);
}

/** proposed-app-name: the stub proposes a name as the real plan does and its app keeps it, so a device
 *  test sees one name from the plan to the finished app. */
async function testStubNamesItsApp(): Promise<void> {
  section('Stub: a new app is made under the name its plan proposes, a change under its own');

  const app = createApp({ pipeline: createStubPipeline(0), usageStore: new InMemoryUsageStore(), stub: true });
  const rewrite = async (body: unknown): Promise<RewriteResponse> => RewriteResponse.parse(await (await post(app, '/v1/rewrite', body, DEVICE_HEADER)).json());
  const deliveredName = async (body: unknown): Promise<unknown> => {
    const terminal = (await sseData(await post(app, '/v1/generate', body, DEVICE_HEADER))).at(-1);
    return (terminal?.app as { name?: string } | undefined)?.name;
  };
  const { rewrittenPrompt: prompt, name } = await rewrite({ prompt: 'something for my day' });
  check('the rewrite proposes a name', name !== undefined);
  eq('the app is delivered under it', await deliveredName({ prompt, name }), name);
  eq('or under the one the person wrote', await deliveredName({ prompt, name: 'My Morning' }), 'My Morning');
  const declared = await deliveredName({ prompt });
  check('a request without one, as an older app sends, gets the name the stub app declares', typeof declared === 'string' && declared !== name, String(declared));
  const change = { app: { manifest: {}, schema: {} } };
  eq('a change is offered no name and is not renamed', [(await rewrite({ prompt: 'bigger text', app: { name: 'Hello' } })).name, await deliveredName({ prompt, name: 'My Morning', ...change })], [undefined, declared]);
}

/** Every `data:` payload of an SSE response, read to its end and parsed as plain JSON — unlike
 *  `readSseResponse`, it keeps frames outside `GenerationEvent`, which is the point below. */
async function sseData(response: Response): Promise<Record<string, unknown>[]> {
  const text = await response.text();
  return text
    .split(/\n\n+/)
    .flatMap((block) => block.split('\n').filter((line) => line.startsWith('data: ')))
    .map((line) => JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
}

/**
 * beta-1 decision 9 — the stub's markers for the new flow screens (`src/stub-markers.ts`): under
 * the stub, `[[limit]]` makes clarify answer with a `limit`, and `[[future:skip|fail|update]]`
 * puts one event of a type no app knows into the generate stream (surviving the stub rewrite on
 * the way). On the model-backed path the same prompts are ordinary words.
 */
async function testStubFlowMarkers(): Promise<void> {
  section('Stub markers for the beta-1 flow screens: [[limit]] and [[future:*]]');

  const stubApp = () => createApp({ pipeline: createStubPipeline(0), usageStore: new InMemoryUsageStore(), stub: true });

  {
    const res = await post(stubApp(), '/v1/clarify', { prompt: 'what should I wear today [[limit]]' }, DEVICE_HEADER);
    eq('[[limit]]: stub clarify answers 200', res.status, 200);
    const body = ClarifyResponse.safeParse(await res.json());
    check('[[limit]]: the answer is a contract ClarifyResponse', body.success);
    check('[[limit]]: it carries a limit with a reason and an alternative', body.success && body.data.limit !== undefined);
    eq('[[limit]]: and no questions', body.success ? body.data.questions.length : -1, 0);
    const plain = ClarifyResponse.safeParse(await (await post(stubApp(), '/v1/clarify', { prompt: 'a packing list' }, DEVICE_HEADER)).json());
    check('[[limit]]: a prompt without it gets the canned questions and no limit', plain.success && plain.data.limit === undefined && plain.data.questions.length > 0);
  }

  {
    const reply = { questions: [{ id: 'q', question: 'Where are you going?', options: ['Beach', 'City'] }] };
    const model = new ScriptedModelClient(REWRITE_TEST_ROSTER, [{ role: 'clarify', deltas: [JSON.stringify(reply)] }]);
    const app = createApp({ pipeline: createStubPipeline(0), usageStore: new InMemoryUsageStore(), model, roster: REWRITE_TEST_ROSTER });
    const body = (await (await post(app, '/v1/clarify', { prompt: 'what should I wear today [[limit]]' }, DEVICE_HEADER)).json()) as ClarifyResponse;
    eq('[[limit]] model-backed: the model is asked', model.requests.length, 1);
    eq('[[limit]] model-backed: its questions are the answer', body.questions.map((q) => q.id), ['q']);
    eq('[[limit]] model-backed: and the marker adds no limit', body.limit, undefined);
  }

  for (const fallback of ['skip', 'fail', 'update'] as const) {
    const marked = `a tip splitter [[future:${fallback}]]`;
    const model = new ScriptedModelClient(REWRITE_TEST_ROSTER, []);
    const app = createApp({ pipeline: createStubPipeline(0), usageStore: new InMemoryUsageStore(), model, roster: REWRITE_TEST_ROSTER, stub: true });
    const rewritten = (await (await post(app, '/v1/rewrite', { prompt: marked }, DEVICE_HEADER)).json()) as { rewrittenPrompt: string };
    eq(`[[future:${fallback}]]: the stub rewrite passes the prompt through raw`, rewritten.rewrittenPrompt, marked);
    eq(`[[future:${fallback}]]: with no model call`, model.requests.length, 0);

    const frames = await sseData(await post(app, '/v1/generate', { prompt: rewritten.rewrittenPrompt }, DEVICE_HEADER));
    const unknown = frames.filter((frame) => !GenerationEvent.safeParse(frame).success);
    eq(`[[future:${fallback}]]: the stream carries exactly one event outside the vocabulary`, unknown.length, 1);
    const envelope = WireEnvelope.safeParse(unknown[0]);
    check(`[[future:${fallback}]]: it is a readable envelope`, envelope.success);
    const compat = envelope.success ? envelope.data.compat : undefined;
    eq(`[[future:${fallback}]]: from a level above this one, with the named fallback`, [compat?.min, compat?.fallback], [PROTOCOL_LEVEL + 1, fallback]);
    const notice = compat?.notice ?? '';
    check(`[[future:${fallback}]]: a notice exactly when the fallback ends the flow`, fallback === 'skip' ? notice === '' : notice.length > 0 && notice.length <= COMPAT_NOTICE_MAX_CHARS);
    const types = frames.map((frame) => frame.type);
    check(`[[future:${fallback}]]: it comes after the plan stage`, types.indexOf(unknown[0].type) > types.indexOf('stage'));
    eq(`[[future:${fallback}]]: the stream then ends as the stub's does`, types.at(-1), 'result');
  }

  {
    const model = new ScriptedModelClient(REWRITE_TEST_ROSTER, [
      { role: 'rewrite', deltas: [JSON.stringify({ rewrittenPrompt: 'Split a bill with tip.' })] },
      { role: 'rewrite', deltas: [JSON.stringify({ rewrittenPrompt: 'Split a bill with tip.' })] },
    ]);
    const app = createApp({ pipeline: createStubPipeline(0), usageStore: new InMemoryUsageStore(), model, roster: REWRITE_TEST_ROSTER });
    const rewritten = (await (await post(app, '/v1/rewrite', { prompt: 'a tip splitter [[future:update]]' }, DEVICE_HEADER)).json()) as { rewrittenPrompt: string };
    check('[[future:*]] model-backed rewrite: the model is asked', model.requests.length > 0);
    check('[[future:*]] model-backed rewrite: the marker does not survive as is', !rewritten.rewrittenPrompt.includes('[[future:update]]'));
  }

  {
    const model = new ScriptedModelClient(REWRITE_TEST_ROSTER, [{ role: 'plan', deltas: [], error: new Error('provider down') }]);
    const app = createApp({ pipeline: machinePipeline(model, { now: () => Date.now() }, REWRITE_TEST_ROSTER), usageStore: new InMemoryUsageStore() });
    const frames = await sseData(await post(app, '/v1/generate', { prompt: 'a tip splitter [[future:update]]' }, DEVICE_HEADER));
    check('[[future:*]] model-backed generate: the stream ran', frames.length > 0);
    eq('[[future:*]] model-backed generate: every event is in the vocabulary', frames.filter((frame) => !GenerationEvent.safeParse(frame).success).length, 0);
  }
}

export async function runServerCoreTests(): Promise<void> {
  await testDeviceIdentity();
  await testSseFraming();
  await testStubPipelineEndpoints();
  await testSseCancelClearsKeepalive();
  await testSseOpeningFrame();
  await testAbortDoubleCreditRace();
  await testRequestLogging();
  await testStubBundleDefinesAppModule();
  await testStubAppPassesTheCheckStage();
  await testStubRewritePreservesFailMarker();
  await testStubRewriteCannedPlan();
  await testStubNamesItsApp();
  await testStubFlowMarkers();
}
