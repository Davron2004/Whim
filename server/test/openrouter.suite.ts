/**
 * OpenRouter wrapper tests — fake transport only, no live network.
 * Tests: streaming deltas in order, usage capture, model-id passthrough, typed errors
 * (including null-body → usage rejects, never hangs), generation-id capture, and abort
 * signal pass-through (server-cancellation #10).
 */
import { check, eq, caught, section } from './harness';
import { captureLogs, withMessage } from './log-capture';
import { withFakeTime, type FakeTime } from './fake-time';
import { REFUSED, answerResponse, heldOpenResponse, refusedResponse } from './route-doubles';
import { Usage } from '@whim/contract';
import {
  OpenRouterClient,
  OpenRouterAuthError,
  OpenRouterCreditError,
  OpenRouterInFlightBudgetError,
  OpenRouterRateLimitError,
  OpenRouterNetworkError,
  OpenRouterOutputLimitError,
} from '../src/openrouter';
import { isCreditExhaustedError, isInFlightBudgetError, isOutputLimitError, isStoppedUnderPriceCap, isUpstreamModelFailure, type ReasoningSetting } from '../src/generation/model';
import type { FetchFn, ProviderSort } from '../src/openrouter';
import { loadServerConfig, providerRouting } from '../src/config';
import { modelFailureOf, type ModelFailure } from '../src/model-failure';

// ─── Fake fetch helpers ───────────────────────────────────────────────────────

interface CapturedCall {
  url: string;
  init: RequestInit | undefined;
}

/** Build a fake fetch that returns an SSE response from a list of data-frame strings. */
function makeSseFetch(
  frames: string[],
  statusCode = 200,
  captureCall?: (call: CapturedCall) => void,
): FetchFn {
  return async (input, init) => {
    if (captureCall) {
      captureCall({ url: String(input), init });
    }
    if (statusCode !== 200) {
      return new Response(null, { status: statusCode });
    }

    // Build a ReadableStream that yields the frames
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(frame));
        }
        controller.close();
      },
    });

    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}

/** Build a fake fetch that throws (transport failure). */
function makeThrowingFetch(err: unknown): FetchFn {
  return async () => {
    throw err;
  };
}

/**
 * Build a fake fetch that dribbles `frames` out one at a time (a macrotask apart)
 * over a real ReadableStream, observing `init.signal`: once aborted, it stops
 * enqueuing further frames and closes the stream — simulating a transport that
 * honors abort by ending the response body promptly.
 */
function makeAbortableSseFetch(
  frames: string[],
  captureCall?: (call: CapturedCall) => void,
): FetchFn {
  return async (input, init) => {
    if (captureCall) {
      captureCall({ url: String(input), init });
    }
    const signal = init?.signal ?? undefined;
    const encoder = new TextEncoder();
    let stopped = false;
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const onAbort = (): void => {
          stopped = true;
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        for (const frame of frames) {
          if (stopped || signal?.aborted) break;
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (stopped || signal?.aborted) break;
          controller.enqueue(encoder.encode(frame));
        }
        signal?.removeEventListener('abort', onAbort);
        controller.close();
      },
    });

    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}

/** Consume an async iterable to completion, discarding values. */
async function drain(iter: AsyncIterable<unknown>): Promise<void> {
  const iterator = iter[Symbol.asyncIterator]();
  while (!(await iterator.next()).done) { /* discard */ }
}

// ─── Recorded SSE frames (success scenario) ──────────────────────────────────
// These mirror server/test/fixtures/openrouter-success.txt but are inline here
// so the test doesn't need fs access after bundling.

const SUCCESS_FRAMES = [
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"openai/gpt-4o","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello"},"finish_reason":null}]}\n\n',
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"openai/gpt-4o","choices":[{"index":0,"delta":{"content":", "},"finish_reason":null}]}\n\n',
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"openai/gpt-4o","choices":[{"index":0,"delta":{"content":"world"},"finish_reason":null}]}\n\n',
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"openai/gpt-4o","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13}}\n\n',
  'data: [DONE]\n\n',
];

const MODEL_ID = 'openai/gpt-4o-mini';

const HTTP_ERROR_CTORS = {
  auth: OpenRouterAuthError,
  rate_limit: OpenRouterRateLimitError,
  credit: OpenRouterCreditError,
  network: OpenRouterNetworkError,
} as const;

/** §7.4a-c — pre-stream HTTP failures each map to their own typed error, and to no other one —
 *  one table instead of three near-identical blocks, now including 402 (previously only exercised
 *  mid-stream, never as the pre-stream HTTP status OpenRouter also uses for it). */
/** The raw request body of one call from a client routed as the composition root routes it for
 *  `env` (`providerRouting(loadServerConfig(env))`), or, with `env` absent, a client given no
 *  routing at all. */
async function requestBodyFor(env?: NodeJS.ProcessEnv): Promise<string> {
  let captured: CapturedCall | undefined;
  const fetchFn = makeSseFetch(SUCCESS_FRAMES, 200, (call) => { captured = call; });
  const client = env === undefined ? new OpenRouterClient(fetchFn) : new OpenRouterClient(fetchFn, providerRouting(loadServerConfig(env)));
  const { deltas } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
  await drain(deltas);
  return (captured?.init?.body as string | undefined) ?? '';
}

async function testProviderQuantizations(): Promise<void> {
  section('provider.quantizations (beta-1 D12): sent when WHIM_PROVIDER_QUANTIZATIONS is set, routing unchanged when not');

  const set = JSON.parse(await requestBodyFor({ WHIM_PROVIDER_QUANTIZATIONS: 'fp8, bf16' })) as Record<string, unknown>;
  eq('set: the provider object carries the quantizations in order and still denies data collection', set.provider, { data_collection: 'deny', quantizations: ['fp8', 'bf16'] });
  const withSort = JSON.parse(await requestBodyFor({ WHIM_PROVIDER_SORT: 'throughput', WHIM_PROVIDER_QUANTIZATIONS: 'fp8' })) as Record<string, unknown>;
  eq('set with a sort: both reach the provider object', withSort.provider, { data_collection: 'deny', sort: 'throughput', quantizations: ['fp8'] });

  // The provider bytes before D12, key order included, with and without a sort.
  for (const [what, env, provider] of [
    ['unset', {}, '"provider":{"data_collection":"deny"},'],
    ['empty', { WHIM_PROVIDER_QUANTIZATIONS: '' }, '"provider":{"data_collection":"deny"},'],
    ['unset with a sort', { WHIM_PROVIDER_SORT: 'throughput' }, '"provider":{"data_collection":"deny","sort":"throughput"},'],
  ] as const) {
    const raw = await requestBodyFor(env);
    check(`${what}: the provider object is byte-identical to the one sent before D12`, raw.includes(provider), raw);
  }
  eq('unset: the whole body equals that of a client given no routing', await requestBodyFor({ WHIM_PROVIDER_QUANTIZATIONS: ' , ' }), await requestBodyFor());
}

async function testPreStreamHttpErrors(): Promise<void> {
  const httpCases: { label: string; status: number; expected: keyof typeof HTTP_ERROR_CTORS }[] = [
    { label: '401', status: 401, expected: 'auth' },
    { label: '429', status: 429, expected: 'rate_limit' },
    { label: '402', status: 402, expected: 'credit' },
  ];
  for (const c of httpCases) {
    const client = new OpenRouterClient(makeSseFetch([], c.status));
    const { deltas, usage: usagePromise } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
    usagePromise.catch(() => undefined);
    const err = await caught(async () => { await drain(deltas); });
    check(`HTTP ${c.label}: mapped to its own typed error`, err instanceof HTTP_ERROR_CTORS[c.expected], String(err));
    for (const [kind, ctor] of Object.entries(HTTP_ERROR_CTORS)) {
      if (kind === c.expected) continue;
      check(`HTTP ${c.label}: not ${ctor.name}`, !(err instanceof ctor));
    }
  }

  // 401 also carries the "no chunk arrived" generation-id contract.
  const authClient = new OpenRouterClient(makeSseFetch([], 401));
  const { deltas, id: idPromise, usage } = authClient.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
  usage.catch(() => undefined);
  await caught(async () => { await drain(deltas); });
  eq('generation id: undefined when the stream ends without a chunk', await idPromise, undefined);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

export async function runOpenRouterTests(): Promise<void> {
  section('OpenRouter wrapper (SPEC §7) — fake transport');

  // §7.1 — streaming deltas arrive in recorded order
  {
    const client = new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES));
    const { deltas } = client.stream({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'hi' }],
    });

    const collected: string[] = [];
    for await (const delta of deltas) {
      check('deltas: content-only frames yield text-kind deltas', delta.kind === 'text');
      collected.push(delta.text);
    }

    eq('deltas: first delta', collected[0], 'Hello');
    eq('deltas: second delta', collected[1], ', ');
    eq('deltas: third delta', collected[2], 'world');
    eq('deltas: exactly 3 deltas', collected.length, 3);
  }

  // §7.1b — final SSE frame with NO trailing newline (left in buffer by the main
  // loop) still yields its content delta via the post-loop flush
  {
    const NO_TRAILING_NEWLINE_FRAMES = [
      'data: {"id":"chatcmpl-2","object":"chat.completion.chunk","model":"openai/gpt-4o","choices":[{"index":0,"delta":{"role":"assistant","content":"lead"},"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-2","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"X"}}]}',
    ];
    const client = new OpenRouterClient(makeSseFetch(NO_TRAILING_NEWLINE_FRAMES));
    const { deltas } = client.stream({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'hi' }],
    });

    const collected: string[] = [];
    for await (const delta of deltas) {
      collected.push(delta.text);
    }

    check('flush: trailing no-newline final delta is not dropped', collected.includes('X'));
  }

  // §7.2 — usage capture validates as contract Usage
  {
    const client = new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES));
    const { deltas, usage: usagePromise } = client.stream({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'hi' }],
    });

    // Must drain deltas before usage resolves
    await drain(deltas);
    const capturedUsage = await usagePromise;

    // Validate the shape is contract Usage by identity
    const parsed = Usage.safeParse(capturedUsage);
    check('usage capture: validates as contract Usage', parsed.success);
    eq('usage capture: promptTokens', capturedUsage.promptTokens, 10);
    eq('usage capture: completionTokens', capturedUsage.completionTokens, 3);
    eq('usage capture: totalTokens', capturedUsage.totalTokens, 13);
  }

  // §7.2b — generation id: captured from the top-level `id` of the first SSE chunk
  {
    const client = new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES));
    const { deltas, id: idPromise } = client.stream({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'hi' }],
    });

    await drain(deltas);
    const generationId = await idPromise;
    eq('generation id: captured from first chunk', generationId, 'chatcmpl-1');
  }

  // §7.3 — model id passthrough: caller-supplied id appears verbatim in request body
  {
    let capturedCall: CapturedCall | undefined;
    const client = new OpenRouterClient(
      makeSseFetch(SUCCESS_FRAMES, 200, (call) => { capturedCall = call; }),
    );
    const { deltas } = client.stream({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'hi' }],
    });
    await drain(deltas);

    check('model-id passthrough: request captured', capturedCall !== undefined);
    if (capturedCall) {
      const body = JSON.parse(capturedCall.init?.body as string) as Record<string, unknown>;
      eq('model-id passthrough: model appears verbatim', body.model, MODEL_ID);
    }
  }

  // §7.3b — the ONE reasoning wire mapping (design D1): each `ReasoningSetting` maps to exactly
  // one wire shape, and `default`/unset send no `reasoning` field at all (the provider's own
  // default, unopened).
  {
    const REASONING_CASES: { label: string; setting: ReasoningSetting | undefined; wire: Record<string, unknown> | undefined }[] = [
      { label: 'off', setting: 'off', wire: { enabled: false } },
      { label: 'on', setting: 'on', wire: { enabled: true } },
      { label: 'low', setting: 'low', wire: { effort: 'low' } },
      { label: 'medium', setting: 'medium', wire: { effort: 'medium' } },
      { label: 'high', setting: 'high', wire: { effort: 'high' } },
      { label: 'default', setting: 'default', wire: undefined },
      { label: 'unset', setting: undefined, wire: undefined },
    ];
    for (const c of REASONING_CASES) {
      let capturedCall: CapturedCall | undefined;
      const client = new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES, 200, (call) => { capturedCall = call; }));
      const { deltas } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }], reasoning: c.setting });
      await drain(deltas);

      check(`reasoning ${c.label}: request captured`, capturedCall !== undefined);
      const body = JSON.parse((capturedCall?.init?.body as string) ?? '{}') as Record<string, unknown>;
      if (c.wire) {
        eq(`reasoning ${c.label}: wire body`, body.reasoning, c.wire);
      } else {
        check(`reasoning ${c.label}: no reasoning field on the wire`, !('reasoning' in body));
      }
    }
  }

  // §7.3c — provider routing preference (design D3): set → every request carries `provider.sort`;
  // unset → no sort. Either way every request denies data collection.
  {
    let capturedCall: CapturedCall | undefined;
    const client = new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES, 200, (call) => { capturedCall = call; }), { sort: 'throughput' });
    const { deltas } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
    await drain(deltas);
    const body = JSON.parse((capturedCall?.init?.body as string) ?? '{}') as Record<string, unknown>;
    const sort: ProviderSort = 'throughput';
    eq('provider sort set: request carries provider.sort and denies data collection', body.provider, { data_collection: 'deny', sort });
  }
  {
    let capturedCall: CapturedCall | undefined;
    const client = new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES, 200, (call) => { capturedCall = call; }));
    const { deltas } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
    await drain(deltas);
    const body = JSON.parse((capturedCall?.init?.body as string) ?? '{}') as Record<string, unknown>;
    eq('provider sort unset: request only denies data collection', body.provider, { data_collection: 'deny' });
  }

  await testProviderQuantizations();
  await testPriceCaps();
  await testCapIsNeverWhyACallFails();
  await testSilentProvider();
  await testInFlightBudget();
  await testSpentLimits();
  await testCutOffAnswers();

  await testPreStreamHttpErrors();

  // §7.4c — transport throw → network error, distinct from every HTTP-status-mapped error.
  {
    const transportErr = new Error('ECONNREFUSED');
    const client = new OpenRouterClient(makeThrowingFetch(transportErr));
    const { deltas, usage: usagePromise } = client.stream({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'hi' }],
    });
    usagePromise.catch(() => undefined);
    const err = await caught(async () => {
      await drain(deltas);
    });
    check('network error: instanceof OpenRouterNetworkError', err instanceof OpenRouterNetworkError);
    check('network error: distinct from auth', !(err instanceof OpenRouterAuthError));
    check('network error: distinct from rate-limit', !(err instanceof OpenRouterRateLimitError));
    check('network error: distinct from credit', !(err instanceof OpenRouterCreditError));
  }

  // §7.4d — a 200 response with a null body throws a typed network error AND rejects the
  // usage promise (it must never be left pending). Locks the "every error path rejects usage,
  // never hangs" invariant across the whole error surface, not just the fetch/HTTP paths.
  {
    const client = new OpenRouterClient(async () => new Response(null, { status: 200 }));
    const { deltas, usage: usagePromise, id: idPromise } = client.stream({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const err = await caught(async () => {
      await drain(deltas);
    });
    check('null body: deltas throw OpenRouterNetworkError', err instanceof OpenRouterNetworkError);

    // Assert usage SETTLES by rejecting — race a short timer so a regression that left the
    // promise pending fails cleanly here instead of hanging the whole suite.
    const TIMEOUT = Symbol('timeout');
    let timer!: ReturnType<typeof setTimeout>;
    const timeoutP = new Promise<typeof TIMEOUT>((r) => { timer = setTimeout(() => r(TIMEOUT), 200); });
    const outcome = await Promise.race([
      usagePromise.then(() => 'resolved' as const, () => 'rejected' as const),
      timeoutP,
    ]);
    clearTimeout(timer);
    check('null body: usage promise rejects, does not hang', outcome === 'rejected');

    const generationId = await idPromise;
    eq('null body: generation id undefined', generationId, undefined);
  }

  // §7.6 — abort reaches the transport and iteration stops promptly
  {
    const controller = new AbortController();
    let capturedCall: CapturedCall | undefined;
    const client = new OpenRouterClient(
      makeAbortableSseFetch(SUCCESS_FRAMES, (call) => { capturedCall = call; }),
    );
    const { deltas } = client.stream({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'hi' }],
      signal: controller.signal,
    });

    const collected: string[] = [];
    for await (const delta of deltas) {
      collected.push(delta.text);
      controller.abort();
    }

    // Identity (`=== controller.signal`) would fail harmlessly on a client that links its own
    // timeout in via `AbortSignal.any` — what actually matters is that the abort reaches the
    // transport, i.e. the forwarded signal observes it.
    check('abort: the forwarded signal observes the abort', capturedCall?.init?.signal?.aborted === true);
    check(
      'abort: iteration stopped promptly (did not drain all recorded deltas)',
      collected.length > 0 && collected.length < 3,
      `collected ${collected.length} deltas`,
    );
  }

  // §7.7 — reasoning deltas: the roster models (DeepSeek v4 via OpenRouter) emit reasoning ahead
  // of their visible content, keyed either `reasoning` or `reasoning_content` depending on the
  // provider. Both are surfaced as `{ kind: 'reasoning' }` deltas, distinct from `{ kind: 'text' }`.
  {
    const REASONING_FRAMES = [
      'data: {"id":"chatcmpl-r1","choices":[{"index":0,"delta":{"role":"assistant","reasoning":"Let me think about this."}}]}\n\n',
      'data: {"id":"chatcmpl-r1","choices":[{"index":0,"delta":{"content":"Hello."}}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n',
      'data: [DONE]\n\n',
    ];
    const client = new OpenRouterClient(makeSseFetch(REASONING_FRAMES));
    const { deltas } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
    const collected: Array<{ kind: string; text: string }> = [];
    for await (const delta of deltas) collected.push(delta);

    eq('reasoning (delta.reasoning): exactly 2 deltas', collected.length, 2);
    eq('reasoning (delta.reasoning): first delta is reasoning-kind', collected[0]?.kind, 'reasoning');
    eq('reasoning (delta.reasoning): reasoning text is captured', collected[0]?.text, 'Let me think about this.');
    eq('reasoning (delta.reasoning): second delta is text-kind', collected[1]?.kind, 'text');
    eq('reasoning (delta.reasoning): content text is captured', collected[1]?.text, 'Hello.');
  }

  // §7.7b — the alternate provider field name, `reasoning_content`.
  {
    const REASONING_CONTENT_FRAMES = [
      'data: {"id":"chatcmpl-r2","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Considering the options."}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    const client = new OpenRouterClient(makeSseFetch(REASONING_CONTENT_FRAMES));
    const { deltas } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
    const collected: Array<{ kind: string; text: string }> = [];
    for await (const delta of deltas) collected.push(delta);

    eq('reasoning (delta.reasoning_content): exactly 1 delta', collected.length, 1);
    eq('reasoning (delta.reasoning_content): delta is reasoning-kind', collected[0]?.kind, 'reasoning');
    eq('reasoning (delta.reasoning_content): reasoning text is captured', collected[0]?.text, 'Considering the options.');
  }

  // §7.7c — a single frame carrying BOTH reasoning and content yields reasoning first, then text.
  {
    const MIXED_FRAME = [
      'data: {"id":"chatcmpl-r3","choices":[{"index":0,"delta":{"reasoning":"Weighing it up.","content":"Sure."}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    const client = new OpenRouterClient(makeSseFetch(MIXED_FRAME));
    const { deltas } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
    const collected: Array<{ kind: string; text: string }> = [];
    for await (const delta of deltas) collected.push(delta);

    eq('reasoning+content in one frame: reasoning then text, in that order', collected.map((d) => d.kind), ['reasoning', 'text']);
    eq('reasoning+content in one frame: reasoning text', collected[0]?.text, 'Weighing it up.');
    eq('reasoning+content in one frame: content text', collected[1]?.text, 'Sure.');
  }

  await testMidStreamErrorFrames();
  await testUpstreamFailureClassification();
  await testModelFailureClassification();
  await testModelCallLogLine();
}

/** beta-1 D10: the machine resends a generate/repair turn only on an upstream failure. What the
 *  adapter actually raises for each provider ending, read by the machine's own classifier. */
async function testUpstreamFailureClassification(): Promise<void> {
  section('OpenRouter wrapper — which failures read as upstream (5xx, 429, network, stream) and which do not (beta-1 D10)');

  const frames = (errorFrame: string): string[] => [
    'data: {"id":"chatcmpl-u1","choices":[{"index":0,"delta":{"content":"export "}}]}\n\n',
    errorFrame,
  ];
  const cases: { label: string; fetchFn: FetchFn; upstream: boolean }[] = [
    { label: 'HTTP 500', fetchFn: makeSseFetch([], 500), upstream: true },
    { label: 'HTTP 503', fetchFn: makeSseFetch([], 503), upstream: true },
    { label: 'HTTP 429', fetchFn: makeSseFetch([], 429), upstream: true },
    { label: 'the fetch itself throwing', fetchFn: makeThrowingFetch(new TypeError('socket hang up')), upstream: true },
    { label: 'a mid-stream 502 frame', fetchFn: makeSseFetch(frames('data: {"error":{"code":502,"message":"provider down"}}\n\n')), upstream: true },
    { label: 'a mid-stream frame with no code', fetchFn: makeSseFetch(frames('data: {"error":{"message":"upstream exploded"}}\n\n')), upstream: true },
    { label: 'HTTP 400', fetchFn: makeSseFetch([], 400), upstream: false },
    { label: 'HTTP 404', fetchFn: makeSseFetch([], 404), upstream: false },
    { label: 'HTTP 401', fetchFn: makeSseFetch([], 401), upstream: false },
    { label: 'HTTP 402', fetchFn: makeSseFetch([], 402), upstream: false },
    { label: 'a mid-stream 400 frame', fetchFn: makeSseFetch(frames('data: {"error":{"code":400,"message":"context too long"}}\n\n')), upstream: false },
  ];
  for (const c of cases) {
    const { deltas, usage } = new OpenRouterClient(c.fetchFn).stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
    usage.catch(() => undefined);
    const err = await caught(async () => { await drain(deltas); });
    check(`${c.label}: the stream fails`, err !== undefined);
    eq(`${c.label}: ${c.upstream ? 'reads as upstream' : 'does not read as upstream'}`, isUpstreamModelFailure(err), c.upstream);
  }
}

/** A fetch double whose response body's read loop REJECTS once `signal` aborts — the shape a real
 *  fetch's `ReadableStream` reader takes under an aborted signal. Distinct from
 *  `makeAbortableSseFetch` above (which ends the stream CLEANLY on abort, for "iteration stops
 *  promptly" — no throw, so it never reaches the wrapper's failure/abort log path). */
function makeRejectingOnAbortSseFetch(frames: string[]): FetchFn {
  return async (_input, init) => {
    const signal = init?.signal ?? undefined;
    const encoder = new TextEncoder();
    let stopped = false;
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const onAbort = (): void => {
          stopped = true;
          controller.error(new Error('aborted'));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        for (const frame of frames) {
          if (stopped) return;
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (stopped) return;
          controller.enqueue(encoder.encode(frame));
        }
        signal?.removeEventListener('abort', onAbort);
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

/** A fetch double whose body streams one frame and then stays open until `signal` aborts, when the
 *  read rejects: a provider that goes quiet mid-stream, which only a timeout or a caller ends. */
function makeHeldOpenSseFetch(): FetchFn {
  return async (_input, init) => {
    const signal = init?.signal ?? undefined;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(SUCCESS_FRAMES[0]!));
        signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

/** A real `AbortSignal.timeout`, plus a referenced timer that keeps the event loop alive until it
 *  fires (Node does not reference the signal's own timer, so a test awaiting only it would exit). */
function timeoutSignal(ms: number): AbortSignal {
  const signal = AbortSignal.timeout(ms);
  const hold = setTimeout(() => undefined, ms + 1000);
  signal.addEventListener('abort', () => clearTimeout(hold), { once: true });
  return signal;
}

/** Resolves once `signal` has aborted (event-driven: no fixed wait). */
function aborted(signal: AbortSignal): Promise<void> {
  return signal.aborted ? Promise.resolve() : new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
}

/**
 * generation-reliability D5 — the one classifier. Real errors from the client, read with and without
 * the signal the call ran under: a status decides when no abort did, and an abort decides first,
 * because it surfaces from the client as a status-less network error that reads as upstream.
 */
async function testModelFailureClassification(): Promise<void> {
  section('OpenRouter wrapper — modelFailureOf: every failure has one closed kind, and only server/rate_limit/network/timeout are upstream (#66)');

  const frames = (errorFrame: string): string[] => [
    'data: {"id":"chatcmpl-k1","choices":[{"index":0,"delta":{"content":"export "}}]}\n\n',
    errorFrame,
  ];
  const errorOf = async (fetchFn: FetchFn, signal?: AbortSignal): Promise<unknown> => {
    const { deltas, usage } = new OpenRouterClient(fetchFn).stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }], signal });
    usage.catch(() => undefined);
    return caught(async () => { await drain(deltas); });
  };
  const cases: { label: string; fetchFn: FetchFn; expected: ModelFailure }[] = [
    { label: 'a mid-stream 503 frame', fetchFn: makeSseFetch(frames('data: {"error":{"code":503,"message":"down"}}\n\n')), expected: { errorKind: 'server', status: 503, upstream: true } },
    { label: 'HTTP 502', fetchFn: makeSseFetch([], 502), expected: { errorKind: 'server', status: 502, upstream: true } },
    { label: 'HTTP 429', fetchFn: makeSseFetch([], 429), expected: { errorKind: 'rate_limit', status: 429, upstream: true } },
    { label: 'the fetch throwing', fetchFn: makeThrowingFetch(new TypeError('socket hang up')), expected: { errorKind: 'network', upstream: true } },
    { label: 'HTTP 401', fetchFn: makeSseFetch([], 401), expected: { errorKind: 'auth', status: 401, upstream: false } },
    { label: 'HTTP 402', fetchFn: makeSseFetch([], 402), expected: { errorKind: 'credit', status: 402, upstream: false } },
    { label: 'HTTP 400', fetchFn: makeSseFetch([], 400), expected: { errorKind: 'client', status: 400, upstream: false } },
  ];
  for (const c of cases) {
    eq(`${c.label}: classified`, modelFailureOf(await errorOf(c.fetchFn)), c.expected);
  }
  eq('a value that is not an error is other', modelFailureOf('boom'), { errorKind: 'other', upstream: false });
  eq('a plain Error is other', modelFailureOf(new Error('x')), { errorKind: 'other', upstream: false });
  for (const [kind, errorKind, upstream] of [['rate_limit', 'rate_limit', true], ['auth', 'auth', false], ['credit', 'credit', false]] as const) {
    eq(`a ${kind} error that carries no status is classified without inventing one`, modelFailureOf({ kind }), { errorKind, upstream });
  }

  // The abort cases use the status-less network error a real aborted fetch produces.
  const abortedFetchError = await errorOf(makeThrowingFetch(new DOMException('This operation was aborted', 'AbortError')));
  eq('the error an aborted fetch raises is, on its own, a network failure', modelFailureOf(abortedFetchError).errorKind, 'network');

  const timeout = timeoutSignal(1);
  await aborted(timeout);
  eq('an AbortSignal.timeout that fired is a timeout, and upstream', modelFailureOf(abortedFetchError, timeout), { errorKind: 'timeout', upstream: true });

  const caller = new AbortController();
  caller.abort();
  eq('a plain abort is cancelled, and not upstream', modelFailureOf(abortedFetchError, caller.signal), { errorKind: 'cancelled', upstream: false });

  const either = new AbortController();
  const combined = AbortSignal.any([either.signal, timeout]);
  eq('a signal combined with a fired timeout reads as the timeout', modelFailureOf(abortedFetchError, combined).errorKind, 'timeout');
  const disconnected = new AbortController();
  const combinedDisconnect = AbortSignal.any([disconnected.signal, AbortSignal.timeout(60_000)]);
  disconnected.abort();
  eq('a signal combined with a client disconnect reads as cancelled', modelFailureOf(abortedFetchError, combinedDisconnect).errorKind, 'cancelled');

  const live = new AbortController();
  eq('a signal that has not aborted does not change the verdict', modelFailureOf(await errorOf(makeSseFetch([], 503)), live.signal).errorKind, 'server');
  eq('isUpstreamModelFailure follows the classifier', isUpstreamModelFailure(await errorOf(makeSseFetch([], 429))), true);
}

/**
 * §D4 — exactly one `model call` log line per completion, whatever its outcome, with no message
 * content. Covers all three settle shapes: completed (provider/tokens/generationId present),
 * failed (a pre-stream HTTP error), and aborted (the caller's own signal fires mid-stream).
 */
async function testModelCallLogLine(): Promise<void> {
  section('OpenRouter wrapper §D4 — one "model call" log line per completion, no message content');

  const PROMPT_MARKER = 'DISTINCTIVE-OPENROUTER-LOG-PROMPT-9f2c';

  // Completed: role/model/provider/token-detail/generationId/outcome all present.
  {
    const frames = [
      'data: {"id":"gen-log-1","provider":"vendor-x","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
      'data: {"id":"gen-log-1","choices":[{"delta":{}}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7,' +
        '"completion_tokens_details":{"reasoning_tokens":3},"prompt_tokens_details":{"cached_tokens":1}}}\n\n',
      'data: [DONE]\n\n',
    ];
    const capture = captureLogs();
    let records: Record<string, unknown>[];
    try {
      const client = new OpenRouterClient(makeSseFetch(frames));
      const { deltas } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: PROMPT_MARKER }], role: 'generate' });
      await drain(deltas);
      records = withMessage(capture, 'model call');
    } finally {
      capture.stop();
    }
    eq('completed: exactly one model call log line', records.length, 1);
    const r = records[0]!;
    eq('completed: role', r.role, 'generate');
    eq('completed: model', r.model, MODEL_ID);
    eq('completed: provider', r.provider, 'vendor-x');
    eq('completed: promptTokens', r.promptTokens, 5);
    eq('completed: completionTokens', r.completionTokens, 2);
    eq('completed: reasoningTokens', r.reasoningTokens, 3);
    eq('completed: cachedTokens', r.cachedTokens, 1);
    eq('completed: generationId', r.generationId, 'gen-log-1');
    eq('completed: outcome', r.outcome, 'completed');
    check('completed: carries a numeric durationMs', typeof r.durationMs === 'number');
    check('completed: carries a numeric ttftMs', typeof r.ttftMs === 'number');
    check('the log carries no message content anywhere', capture.raw.every((line) => !line.includes(PROMPT_MARKER)));
  }

  // Failed: a pre-stream HTTP error still logs one line, outcome failed, still role-attributed.
  {
    const capture = captureLogs();
    let records: Record<string, unknown>[];
    try {
      const client = new OpenRouterClient(makeSseFetch([], 401));
      const { deltas, usage } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: PROMPT_MARKER }], role: 'rewrite' });
      usage.catch(() => undefined);
      await caught(async () => { await drain(deltas); });
      records = withMessage(capture, 'model call');
    } finally {
      capture.stop();
    }
    eq('failed: exactly one model call log line', records.length, 1);
    eq('failed: role', records[0]?.role, 'rewrite');
    eq('failed: outcome', records[0]?.outcome, 'failed');
    eq('failed: errorKind', records[0]?.errorKind, 'auth');
    eq('failed: status', records[0]?.status, 401);
    check('failed: no generationId (the stream never produced a chunk)', records[0]?.generationId === undefined);
    check('the log carries no message content anywhere', capture.raw.every((line) => !line.includes(PROMPT_MARKER)));
  }

  // Aborted: the caller's own signal fires mid-stream and the transport's read rejects.
  {
    const capture = captureLogs();
    let records: Record<string, unknown>[];
    try {
      const controller = new AbortController();
      const client = new OpenRouterClient(makeRejectingOnAbortSseFetch(SUCCESS_FRAMES));
      const { deltas, usage } = client.stream({
        model: MODEL_ID,
        messages: [{ role: 'user', content: PROMPT_MARKER }],
        role: 'plan',
        signal: controller.signal,
      });
      usage.catch(() => undefined);
      const iterator = deltas[Symbol.asyncIterator]();
      const err = await caught(async () => {
        await iterator.next(); // the first delta arrives normally
        controller.abort();
        await iterator.next(); // the next pull observes the abort and rejects
      });
      check('setup: aborting mid-stream threw', err !== undefined, String(err));
      records = withMessage(capture, 'model call');
    } finally {
      capture.stop();
    }
    eq('aborted: exactly one model call log line', records.length, 1);
    eq('aborted: role', records[0]?.role, 'plan');
    eq('aborted: outcome', records[0]?.outcome, 'aborted');
    eq('aborted: a caller abort is cancelled', records[0]?.errorKind, 'cancelled');
    check('aborted: no status', records[0]?.status === undefined);
    check('the log carries no message content anywhere', capture.raw.every((line) => !line.includes(PROMPT_MARKER)));
  }

  // Failed mid-stream: a provider error frame names its status and kind, never its message.
  {
    const PROVIDER_TEXT = 'DISTINCTIVE-PROVIDER-ERROR-BODY-41ad';
    const capture = captureLogs();
    let records: Record<string, unknown>[];
    try {
      const frames = [SUCCESS_FRAMES[0]!, `data: {"error":{"code":503,"message":"${PROVIDER_TEXT}"}}\n\n`];
      const { deltas, usage } = new OpenRouterClient(makeSseFetch(frames)).stream({ model: MODEL_ID, messages: [{ role: 'user', content: PROMPT_MARKER }], role: 'generate' });
      usage.catch(() => undefined);
      await caught(async () => { await drain(deltas); });
      records = withMessage(capture, 'model call');
    } finally {
      capture.stop();
    }
    eq('mid-stream 503: exactly one model call log line', records.length, 1);
    eq('mid-stream 503: outcome', records[0]?.outcome, 'failed');
    eq('mid-stream 503: errorKind', records[0]?.errorKind, 'server');
    eq('mid-stream 503: status', records[0]?.status, 503);
    check('mid-stream 503: the provider message is not logged', capture.raw.every((line) => !line.includes(PROVIDER_TEXT)));
  }

  // Aborted by its own timeout: the line says timeout, not a cancellation.
  {
    const capture = captureLogs();
    let records: Record<string, unknown>[];
    try {
      const signal = timeoutSignal(20);
      const { deltas, usage } = new OpenRouterClient(makeHeldOpenSseFetch()).stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }], role: 'clarify', signal });
      usage.catch(() => undefined);
      await caught(async () => { await drain(deltas); });
      records = withMessage(capture, 'model call');
    } finally {
      capture.stop();
    }
    eq('timeout: exactly one model call log line', records.length, 1);
    eq('timeout: outcome', records[0]?.outcome, 'aborted');
    eq('timeout: errorKind', records[0]?.errorKind, 'timeout');
  }

  // Completed: a successful call carries neither field.
  {
    const capture = captureLogs();
    let records: Record<string, unknown>[];
    try {
      const { deltas } = new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES)).stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
      await drain(deltas);
      records = withMessage(capture, 'model call');
    } finally {
      capture.stop();
    }
    check('completed: no errorKind and no status', records[0]?.errorKind === undefined && records[0]?.status === undefined);
  }
}

/**
 * §7.8 — a provider failure delivered INSIDE the stream. OpenRouter answers `200 OK`, streams some
 * content, then sends `data: {"error":{"code":402,...}}` when the operator's credit runs out
 * mid-generation. Such a frame must end the stream as a typed failure: dropped, it would look like
 * a short, complete reply, the caller would ship a truncated candidate, and `isCreditExhaustedError`
 * would never fire on a 402 that really happened.
 */
async function testMidStreamErrorFrames(): Promise<void> {
  section('OpenRouter wrapper §7.8 — a mid-stream error frame is a typed failure, not an empty frame');

  const midStreamFrames = (errorFrame: string): string[] => [
    'data: {"id":"chatcmpl-e1","choices":[{"index":0,"delta":{"role":"assistant","content":"export default "}}]}\n\n',
    'data: {"id":"chatcmpl-e1","choices":[{"index":0,"delta":{"content":"defineApp({"}}]}\n\n',
    errorFrame,
  ];

  const CREDIT_FRAME = 'data: {"error":{"code":402,"message":"Insufficient credits"}}\n\n';

  // A 402 arriving mid-stream is the same typed error the pre-stream HTTP 402 raises.
  {
    const client = new OpenRouterClient(makeSseFetch(midStreamFrames(CREDIT_FRAME)));
    const { deltas, usage: usagePromise, id: idPromise } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
    usagePromise.catch(() => undefined);

    const collected: string[] = [];
    const err = await caught(async () => {
      for await (const delta of deltas) collected.push(delta.text);
    });

    eq('mid-stream 402: the deltas before the error frame are still delivered', collected, ['export default ', 'defineApp({']);
    check('mid-stream 402: the iterator throws OpenRouterCreditError', err instanceof OpenRouterCreditError);
    check('mid-stream 402: the error is not swallowed as a completed stream', err !== undefined);
    check('mid-stream 402: provider-agnostic credit detection fires', isCreditExhaustedError(err));
    check('mid-stream 402: not misreported as a transport failure', !(err instanceof OpenRouterNetworkError));

    // The usage promise must settle (by rejecting) on every error path, never hang.
    const TIMEOUT = Symbol('timeout');
    let timer!: ReturnType<typeof setTimeout>;
    const timeoutP = new Promise<typeof TIMEOUT>((r) => { timer = setTimeout(() => r(TIMEOUT), 200); });
    const outcome = await Promise.race([
      usagePromise.then(() => 'resolved' as const, () => 'rejected' as const),
      timeoutP,
    ]);
    clearTimeout(timer);
    check('mid-stream 402: the usage promise rejects rather than resolving zero usage', outcome === 'rejected');
    eq('mid-stream 402: the generation id captured before the failure is kept', await idPromise, 'chatcmpl-e1');
  }

  // A non-credit mid-stream failure maps exactly as its HTTP status would.
  {
    const cases: { label: string; frame: string; is: (err: unknown) => boolean }[] = [
      { label: '429', frame: 'data: {"error":{"code":429,"message":"rate limited"}}\n\n', is: (e) => e instanceof OpenRouterRateLimitError },
      { label: '401', frame: 'data: {"error":{"code":401,"message":"bad key"}}\n\n', is: (e) => e instanceof OpenRouterAuthError },
      // A string code (some upstream providers) is read the same way as a numeric one.
      { label: '"402" as a string', frame: 'data: {"error":{"code":"402","message":"Insufficient credits"}}\n\n', is: (e) => e instanceof OpenRouterCreditError },
      // No usable code at all: a failure, but an unclassified one — never a silent success.
      { label: 'no code', frame: 'data: {"error":{"message":"upstream exploded"}}\n\n', is: (e) => e instanceof OpenRouterNetworkError },
    ];
    for (const c of cases) {
      const client = new OpenRouterClient(makeSseFetch(midStreamFrames(c.frame)));
      const { deltas, usage: usagePromise } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
      usagePromise.catch(() => undefined);
      const err = await caught(async () => { await drain(deltas); });
      check(`mid-stream error ${c.label}: mapped to the same typed error as the HTTP status`, c.is(err), String(err));
      check(`mid-stream error ${c.label}: credit detection fires only for a 402`, isCreditExhaustedError(err) === (err instanceof OpenRouterCreditError));
    }
  }

  // A frame that merely MENTIONS an error-shaped field in the delta text is not an error frame —
  // only a top-level `error` object ends the stream.
  {
    const frames = [
      'data: {"id":"chatcmpl-ok","choices":[{"index":0,"delta":{"content":"{\\"error\\":{\\"code\\":402}}"}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    const client = new OpenRouterClient(makeSseFetch(frames));
    const { deltas } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
    const collected: string[] = [];
    const err = await caught(async () => { for await (const delta of deltas) collected.push(delta.text); });
    check('error-shaped TEXT is ordinary content, not a stream failure', err === undefined);
    eq('error-shaped text reaches the caller verbatim', collected, ['{"error":{"code":402}}']);
  }
}

/** What OpenRouter answered on 2026-12-28 to a request whose `max_price` no provider met (HTTP 404). */
const NO_PROVIDER_WITHIN_PRICE =
  '{"error":{"message":"No endpoints found that satisfy the max price for this request","code":404,"metadata":{"routing_funnel":[{"step":"Initial Endpoints","endpoint_count":71},{"step":"Filter by Tier Endpoint Rows","endpoint_count":70,"reason":"Excluded tier endpoint rows the request did not opt into"}],"failed_routing_step":"Filter by Max Price"}}}';

/** Answers the first request with `status` and `body`, every later one with the success stream, and
 *  keeps each request's `provider` object. */
function refusingFirst(status: number, body: string, providers: unknown[]): FetchFn {
  const succeed = makeSseFetch(SUCCESS_FRAMES);
  return async (input, init) => {
    providers.push((JSON.parse(init?.body as string) as { provider: unknown }).provider);
    return providers.length === 1 ? new Response(body, { status }) : succeed(input, init);
  };
}

/** cost-guardrails D4: a cap goes out as `provider.max_price`, and never fails a call on its own. */
async function testPriceCaps(): Promise<void> {
  section('OpenRouter wrapper — provider price caps (cost-guardrails D4)');
  const maxPrice = { short: { prompt: 0.1, completion: 0.3 }, code: { prompt: 0.3, completion: 1 } };
  const routing = { sort: 'throughput', quantizations: ['fp8'], maxPrice } as const;
  const request = { model: MODEL_ID, messages: [{ role: 'user' as const, content: 'PROMPT-MARKER-77c1' }] };

  {
    const providers: unknown[] = [];
    const fetchFn: FetchFn = (input, init) => {
      providers.push((JSON.parse(init?.body as string) as { provider: unknown }).provider);
      return makeSseFetch(SUCCESS_FRAMES)(input, init);
    };
    const client = new OpenRouterClient(fetchFn, routing);
    for (const priceClass of ['short', 'code', undefined] as const) await drain(client.stream({ ...request, priceClass }).deltas);
    const shared = { data_collection: 'deny', sort: 'throughput', quantizations: ['fp8'] };
    eq('each class sends its own cap beside the other preferences, and a call with no class sends none', providers, [
      { ...shared, max_price: maxPrice.short }, { ...shared, max_price: maxPrice.code }, shared,
    ]);
  }

  for (const [label, status, body] of [
    ['404, as recorded', 404, NO_PROVIDER_WITHIN_PRICE],
    ['503, as documented', 503, '{"error":{"code":503,"message":"There is no available model provider that meets your routing requirements"}}'],
  ] as const) {
    const providers: unknown[] = [];
    const capture = captureLogs();
    let text = '';
    try {
      const { deltas, usage } = new OpenRouterClient(refusingFirst(status, body, providers), routing).stream({ ...request, priceClass: 'code', role: 'generate' });
      for await (const delta of deltas) text += delta.text;
      eq(`no provider under the cap (${label}): the usage still resolves`, (await usage).totalTokens, 13);
    } finally {
      capture.stop();
    }
    eq(`no provider under the cap (${label}): the call still succeeds`, text, 'Hello, world');
    eq(`no provider under the cap (${label}): it was sent once more, uncapped and cheapest first, still denying data collection`, providers, [
      { data_collection: 'deny', sort: 'throughput', quantizations: ['fp8'], max_price: maxPrice.code },
      { data_collection: 'deny', sort: 'price', quantizations: ['fp8'] },
    ]);
    eq(`no provider under the cap (${label}): one warning names the class, role and status`, withMessage(capture, 'price cap dropped').map((r) => [r.level, r.role, r.priceClass, r.status]), [[40, 'generate', 'code', status]]);
    eq(`no provider under the cap (${label}): the call has one model call line, completed`, withMessage(capture, 'model call').map((r) => r.outcome), ['completed']);
    check(`no provider under the cap (${label}): no line carries the prompt`, capture.raw.every((line) => !line.includes('PROMPT-MARKER')));
  }

  const failing = async (withRouting: ConstructorParameters<typeof OpenRouterClient>[1], status: number): Promise<{ calls: number; err: unknown }> => {
    let calls = 0;
    const { deltas, usage } = new OpenRouterClient(async () => { calls++; return new Response(null, { status }); }, withRouting).stream({ ...request, priceClass: 'short' });
    usage.catch(() => undefined);
    return { err: await caught(() => drain(deltas)), calls };
  };
  const twice = await failing(routing, 404);
  eq('a 404 with and without the cap is tried twice, then fails as the request\'s own error', [twice.calls, modelFailureOf(twice.err)], [2, { errorKind: 'client', status: 404, upstream: false }]);
  eq('with no cap configured a 404 is not sent again', (await failing({ sort: 'throughput' }, 404)).calls, 1);
}

const CAPS = { short: { prompt: 0.1, completion: 0.3 }, code: { prompt: 0.3, completion: 1 } };

type Provider = { sort?: string; max_price?: unknown };

/** A client whose every request `answer` answers, given its `provider` object and its number from 0.
 *  Waits take no time and are kept in `waits`. */
function answeringClient(answer: (provider: Provider, n: number, signal: AbortSignal | null | undefined) => Response | Promise<Response>, routing: ConstructorParameters<typeof OpenRouterClient>[1] = { sort: 'throughput', maxPrice: CAPS }) {
  const sent: Provider[] = [];
  const waits: number[] = [];
  const fetchFn: FetchFn = async (_input, init) => {
    const { provider } = JSON.parse(init?.body as string) as { provider: Provider };
    return answer(provider, sent.push(provider) - 1, init?.signal);
  };
  return { client: new OpenRouterClient(fetchFn, routing, async (ms) => { waits.push(ms); }), sent, waits };
}

async function outcomeOf(client: OpenRouterClient, options: Partial<Parameters<OpenRouterClient['stream']>[0]>): Promise<{ text: string; err: unknown; id: string | undefined; abandoned: readonly string[] }> {
  const { deltas, usage, id, abandonedIds } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }], ...options });
  usage.catch(() => undefined);
  let text = '';
  const err = await caught(async () => { for await (const delta of deltas) text += delta.text; });
  return { text, err, id: await id, abandoned: await abandonedIds };
}

const sseResponse = (...frames: string[]): Response => new Response(frames.join(''), { status: 200 });
/** The documented chunk a provider failure after the `200` arrives as (errors-and-debugging.md,
 *  "Mid-stream errors"): documented, not recorded. */
const ERROR_FRAME = 'data: {"id":"gen-abc123","object":"chat.completion.chunk","created":1234567890,"model":"openai/gpt-4o","provider":"OpenAI","error":{"code":429,"message":"Rate limit exceeded","metadata":{"error_type":"rate_limit_exceeded"}},"choices":[{"index":0,"delta":{"content":""},"finish_reason":"error"}]}\n\n';

/** cost-guardrails D4: whatever the providers under the cap answer, the call goes on without it. */
async function testCapIsNeverWhyACallFails(): Promise<void> {
  section('OpenRouter wrapper — a price cap is never why a call fails (cost-guardrails D4)');

  const underCap: [string, () => Response, string[]?][] = [
    ['every provider under the cap answers 429', () => refusedResponse(REFUSED.providersBusy)],
    ['one answers 500', () => new Response(null, { status: 500 })],
    ['one answers 502', () => new Response(null, { status: 502 })],
    ['one times out (408)', () => new Response(null, { status: 408 })],
    ['one refuses the request (400)', () => new Response(null, { status: 400 })],
    ['they fail after the 200, before any text', () => sseResponse(': OPENROUTER PROCESSING\n\n', ERROR_FRAME), ['gen-abc123']],
  ];
  for (const [label, refuse, started = []] of underCap) {
    const { client, sent } = answeringClient((provider) => (provider.max_price ? refuse() : answerResponse('Hello', 'gen-second')));
    const { text, err, id, abandoned } = await outcomeOf(client, { priceClass: 'short' });
    eq(`${label}: the call succeeds without the cap, cheapest first, under the answering stream's id`, [text, err, id, sent.map((p) => [p.sort, p.max_price !== undefined])], ['Hello', undefined, 'gen-second', [['throughput', true], ['price', false]]]);
    eq(`${label}: an attempt that had a generation id is reported, so its cost is looked up`, abandoned, started);
  }

  const failsTwice = answeringClient((provider) => sseResponse(provider.max_price ? ERROR_FRAME : ERROR_FRAME.replace('gen-abc123', 'gen-last')));
  const failed = await outcomeOf(failsTwice.client, { priceClass: 'short' });
  eq('a call that fails without the cap too: its own id is the last attempt\'s, the first is reported as given up on', [failed.err !== undefined, failed.id, failed.abandoned], [true, 'gen-last', ['gen-abc123']]);

  const sameEitherWay: [string, () => Response][] = [
    ['a bad key', () => new Response(null, { status: 401 })],
    ['an empty account', () => refusedResponse(REFUSED.credits)],
    ['a spent key limit', () => refusedResponse(REFUSED.spentKeyLimit)],
    ["OpenRouter's own rate limit", () => refusedResponse(REFUSED.accountRateLimit)],
    ['a failure after some text', () => sseResponse(SUCCESS_FRAMES[0]!, ERROR_FRAME)],
  ];
  for (const [label, refuse] of sameEitherWay) {
    const { client, sent } = answeringClient(refuse);
    const { err } = await outcomeOf(client, { priceClass: 'short' });
    eq(`${label}: is not the cap's doing, so it isn't sent again`, [sent.length, err !== undefined], [1, true]);
  }

  for (const [priceClass, sort] of [['short', 'throughput'], ['code', 'price']] as const) {
    const { client, sent } = answeringClient(() => answerResponse('Hello'));
    await outcomeOf(client, { priceClass, afterFailure: true });
    eq(`a ${priceClass} call that replaces a failed one has no cap`, sent, [{ data_collection: 'deny', sort }]);
  }
  const uncapped = answeringClient(() => answerResponse('Hello'), { sort: 'throughput' });
  await outcomeOf(uncapped.client, { priceClass: 'code', afterFailure: true });
  eq("with the caps off it keeps the operator's own sort", uncapped.sent, [{ data_collection: 'deny', sort: 'throughput' }]);

  // A call stopped by its own time limit: under the cap it says so, for the breaker.
  for (const afterFailure of [false, true]) {
    const signal = timeoutSignal(20);
    const { deltas, usage } = new OpenRouterClient(makeHeldOpenSseFetch(), { maxPrice: CAPS }).stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }], priceClass: 'short', afterFailure, signal });
    usage.catch(() => undefined);
    const err = await caught(() => drain(deltas));
    eq(`a call that times out ${afterFailure ? 'with no cap' : 'under a cap'}`, [modelFailureOf(err, signal).errorKind, isStoppedUnderPriceCap(err)], ['timeout', !afterFailure]);
  }
}

const KEEP_ALIVE = ': OPENROUTER PROCESSING\n\n';
/** The provider has begun, with nothing to show for it yet. */
const EMPTY_FRAME = 'data: {"id":"gen-silent","provider":"Mute","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n';
const THINKING_FRAME = 'data: {"id":"gen-slow","choices":[{"index":0,"delta":{"reasoning":"hmm"},"finish_reason":null}]}\n\n';
const TEXT_FRAME = 'data: {"id":"gen-slow","choices":[{"index":0,"delta":{"content":"a"},"finish_reason":null}]}\n\n';

/** #275, #331: a provider that takes a call and then says nothing. */
async function testSilentProvider(): Promise<void> {
  section('OpenRouter wrapper — a provider that goes silent is given up on (#275, #331)');
  const silence = { short: { firstOutputMs: 15_000, outputGapMs: 10_000 }, code: { firstOutputMs: 45_000, outputGapMs: 30_000 } };
  const capped = { sort: 'throughput', maxPrice: CAPS, silence } as const;
  const uncapped = { sort: 'throughput', silence } as const;

  /** Runs one call whose every request `answer` answers, and says how it ended. */
  const run = (
    time: FakeTime,
    answer: Parameters<typeof answeringClient>[0],
    options: Partial<Parameters<OpenRouterClient['stream']>[0]>,
    routing: ConstructorParameters<typeof OpenRouterClient>[1] = capped,
  ) => {
    const { client, sent } = answeringClient(answer, routing);
    const capture = captureLogs();
    const ended = outcomeOf(client, options).finally(() => capture.stop());
    return { sent, capture, ended: () => time.settled(ended) };
  };

  for (const [priceClass, sort] of [['short', 'throughput'], ['code', 'price']] as const) {
    await withFakeTime(async (time) => {
      const limit = silence[priceClass].firstOutputMs;
      let keepAlive: ((frame: string) => void) | undefined;
      const { sent, capture, ended } = run(time, (provider, _n, signal) => {
        if (!provider.max_price) return answerResponse('Hello', 'gen-second');
        return heldOpenResponse(signal, [KEEP_ALIVE, EMPTY_FRAME], (send) => { keepAlive = send; });
      }, { priceClass, role: 'generate' });
      await time.pass(limit - 1000);
      keepAlive?.(KEEP_ALIVE);
      keepAlive?.(EMPTY_FRAME);
      await time.pass(999);
      eq(`${priceClass}: a silent provider under the cap has its full ${limit / 1000} s`, sent.length, 1);
      await time.pass(1);
      const { text, err, id, abandoned } = await ended();
      eq(`${priceClass}: ... then, keep-alives or not, the call is answered without the cap`, [text, err, id], ['Hello', undefined, 'gen-second']);
      eq(`${priceClass}: ... and the silent answer's id is reported beside it, for its cost`, abandoned, ['gen-silent']);
      eq(`${priceClass}: ... sent the way a call that replaces a failed one is`, sent.map((p) => [p.sort, p.max_price !== undefined]), [['throughput', true], [sort, false]]);
      eq(`${priceClass}: ... saying the silence is why the cap was dropped`, withMessage(capture, 'price cap dropped').map((r) => [r.priceClass, r.errorKind]), [[priceClass, 'timeout']]);
      eq(`${priceClass}: ... with one completed model call line`, withMessage(capture, 'model call').map((r) => r.outcome), ['completed']);
    });
  }

  // A provider that never sends even the response headers.
  const noHeaders = (signal: AbortSignal | null | undefined): Promise<Response> =>
    new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true }); });
  for (const [label, routing, answer, requests] of [
    ['everyone is silent', capped, (signal: AbortSignal | null | undefined) => heldOpenResponse(signal), 2],
    ['nobody even accepts the call', capped, noHeaders, 2],
    ['there is no cap to drop', uncapped, noHeaders, 1],
  ] as const) {
    await withFakeTime(async (time) => {
      const { sent, capture, ended } = run(time, (_p, _n, signal) => answer(signal), { priceClass: 'short', role: 'clarify' }, routing);
      for (let i = 1; i <= requests; i++) {
        await time.until(() => sent.length === i);
        await time.pass(15_000);
      }
      const { err } = await ended();
      eq(`${label}: it is sent ${requests} time(s), and fails as the provider timing out`, [sent.length, modelFailureOf(err)], [requests, { errorKind: 'timeout', upstream: true }]);
      eq(`${label}: ... which counts towards the breaker`, isStoppedUnderPriceCap(err), false);
      eq(`${label}: ... and is what the model call line says`, withMessage(capture, 'model call').map((r) => [r.outcome, r.errorKind]), [['failed', 'timeout']]);
    });
  }

  for (const [label, frame] of [['thinking', THINKING_FRAME], ['text', TEXT_FRAME]] as const) {
    await withFakeTime(async (time) => {
      let send: ((frame: string) => void) | undefined;
      const { sent, ended } = run(time, (_p, _n, signal) => heldOpenResponse(signal, [], (feed) => { send = feed; }), { priceClass: 'code' });
      await time.pass(44_000);
      send?.(frame);
      await time.pass(29_000);
      send?.(frame);
      await time.pass(29_000);
      send?.(KEEP_ALIVE);
      await time.pass(1000);
      const { err } = await ended();
      eq(`${label} is output: a slow provider keeps going, until a 30 s gap ends it as a dropped stream, not sent again`, [sent.length, err instanceof OpenRouterNetworkError, modelFailureOf(err)], [1, true, { errorKind: 'network', upstream: true }]);
    });
  }

  // The clock is the provider's alone: a phone that reads slowly holds the stream up by itself.
  await withFakeTime(async (time) => {
    const { client } = answeringClient(() => answerResponse('Hello'), capped);
    const { deltas } = client.stream({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }], priceClass: 'code' });
    const reading = deltas[Symbol.asyncIterator]();
    const first = await time.settled(reading.next());
    await time.pass(600_000);
    eq('a consumer that holds a delta for ten minutes still gets the end of the answer', [first.value, (await time.settled(reading.next())).done], [{ kind: 'text', text: 'Hello' }, true]);
  });

  await withFakeTime(async (time) => {
    const person = new AbortController();
    const { sent, capture, ended } = run(time, (_p, _n, signal) => heldOpenResponse(signal), { priceClass: 'short', signal: person.signal });
    await time.pass(5000);
    person.abort();
    const { err } = await ended();
    await time.pass(60_000);
    eq('a person who leaves during the silence ends the call, and nothing more is sent', [sent.length, modelFailureOf(err, person.signal).errorKind, withMessage(capture, 'model call').map((r) => r.outcome)], [1, 'cancelled', ['aborted']]);
  });
}

/** The temporary 402: waited out inside a bound, and never read as an empty account. */
async function testInFlightBudget(): Promise<void> {
  section('OpenRouter wrapper — a full in-flight budget is waited out, not reported as out of credit');
  const inFlight = (retryAfter?: string): Response => refusedResponse(REFUSED.inFlight, retryAfter === undefined ? {} : { 'Retry-After': retryAfter });

  {
    const answers = [inFlight('7'), inFlight(), answerResponse('Hello')];
    const { client, sent, waits } = answeringClient((_p, n) => answers[n]!);
    const capture = captureLogs();
    const { text, err } = await outcomeOf(client, { priceClass: 'code', role: 'generate', inFlightWaitMs: 60_000 }).finally(() => capture.stop());
    eq('it waits as long as OpenRouter asks (2 s when it does not say), then the call succeeds', [text, err, waits], ['Hello', undefined, [7000, 2000]]);
    eq('  ... still under its price cap', sent.map((p) => p.max_price), [CAPS.code, CAPS.code, CAPS.code]);
    eq('  ... with a line for each wait and one completed model call line', [withMessage(capture, 'waiting for in-flight budget').map((r) => [r.role, r.waitMs]), withMessage(capture, 'model call').map((r) => r.outcome)], [[['generate', 7000], ['generate', 2000]], ['completed']]);
  }

  for (const [label, retryAfter, inFlightWaitMs, expectedWaits] of [
    ['still full once the bound is used up', '8', 20_000, [8000, 8000]],
    ['asked to wait past the bound', '30', 20_000, []],
    ['a call that may not wait', '1', undefined, []],
  ] as const) {
    const { client, waits } = answeringClient(() => inFlight(retryAfter));
    const capture = captureLogs();
    const { err } = await outcomeOf(client, { priceClass: 'short', inFlightWaitMs }).finally(() => capture.stop());
    eq(`${label}: it fails after waiting`, waits, expectedWaits);
    check(`${label}: as a full in-flight budget, neither out of credit nor upstream`, err instanceof OpenRouterInFlightBudgetError && isInFlightBudgetError(err) && !isCreditExhaustedError(err) && !isUpstreamModelFailure(err), String(err));
    eq(`${label}: the model call line names its own kind`, withMessage(capture, 'model call').map((r) => [r.errorKind, r.status]), [['in_flight_budget', 402]]);
  }

  // The real wait ends with the request.
  let requests = 0;
  const gone = new AbortController();
  const client = new OpenRouterClient(async () => { requests++; setTimeout(() => gone.abort(), 5); return inFlight('30'); });
  const startedAt = Date.now();
  const { err } = await outcomeOf(client, { inFlightWaitMs: 60_000, signal: gone.signal });
  eq('a person who leaves ends the wait, and nothing more is sent', [requests, modelFailureOf(err, gone.signal).errorKind, Date.now() - startedAt < 5000], [1, 'cancelled', true]);
  eq('a time limit that runs out while waiting is not a provider that timed out', modelFailureOf(new OpenRouterInFlightBudgetError('full', 1000), AbortSignal.abort(new DOMException('late', 'TimeoutError'))), { errorKind: 'in_flight_budget', status: 402, upstream: false });
}

/** Which refusals mean the operator can't pay. */
async function testSpentLimits(): Promise<void> {
  section('OpenRouter wrapper — a spent key limit or budget (403) is out of credit like a 402');
  for (const [name, errorKind] of [['credits', 'credit'], ['tooDear', 'credit'], ['spentKeyLimit', 'credit'], ['spentBudget', 'credit'], ['blocked', 'client']] as const) {
    const { status } = REFUSED[name];
    const http = await outcomeOf(answeringClient(() => refusedResponse(REFUSED[name]), {}).client, { inFlightWaitMs: 60_000 });
    eq(`${name} (${status})`, [modelFailureOf(http.err), isCreditExhaustedError(http.err)], [{ errorKind, status, upstream: false }, errorKind === 'credit']);
    const frame = await outcomeOf(answeringClient(() => sseResponse(`data: ${REFUSED[name].body}\n\n`), {}).client, {});
    eq(`${name} as an error frame reads the same`, modelFailureOf(frame.err), modelFailureOf(http.err));
  }
}

/** The frames a real answer cut off at `max_tokens: 5` arrived in on 2026-12-28 (`Count from one to
 *  fifty in words.`), system fingerprints left out. The usage comes after the finish reason. */
const CUT_OFF_FRAMES = [
  'data: {"id":"gen-cut","object":"chat.completion.chunk","created":1798513814,"model":"deepseek/deepseek-v4.1-flash-1214","provider":"Together","choices":[{"index":0,"delta":{"content":"one","role":"assistant"},"finish_reason":null,"native_finish_reason":null}]}\n\n',
  'data: {"id":"gen-cut","object":"chat.completion.chunk","created":1798513814,"model":"deepseek/deepseek-v4.1-flash-1214","provider":"Together","choices":[{"index":0,"delta":{"content":", two, three","role":"assistant"},"finish_reason":null,"native_finish_reason":null}]}\n\n',
  'data: {"id":"gen-cut","object":"chat.completion.chunk","created":1798513814,"model":"deepseek/deepseek-v4.1-flash-1214","provider":"Together","choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"length","native_finish_reason":"length"}]}\n\n',
  'data: {"id":"gen-cut","object":"chat.completion.chunk","created":1798513814,"model":"deepseek/deepseek-v4.1-flash-1214","provider":"Together","service_tier":null,"choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"length","native_finish_reason":"length"}],"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17,"cost":0.0000024,"is_byok":false,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}}}\n\n',
  'data: [DONE]\n\n',
];

/** cost-guardrails D3: an answer cut off at `max_tokens` is a failed call, not a short answer. */
async function testCutOffAnswers(): Promise<void> {
  section('OpenRouter wrapper — an answer cut off at max_tokens (cost-guardrails D3)');
  const request = { model: MODEL_ID, messages: [{ role: 'user' as const, content: 'hi' }], maxTokens: 5, role: 'generate' as const };

  const capture = captureLogs();
  try {
    const { deltas, usage, id } = new OpenRouterClient(makeSseFetch(CUT_OFF_FRAMES)).stream({ ...request, failOnCutOff: true });
    const usageError = caught(async () => { await usage; });
    const err = await caught(() => drain(deltas));
    check('failOnCutOff: the deltas end in an OpenRouterOutputLimitError', err instanceof OpenRouterOutputLimitError, String(err));
    check('failOnCutOff: isOutputLimitError recognises it, and it is not upstream', isOutputLimitError(err) && !isUpstreamModelFailure(err));
    check('failOnCutOff: the usage promise rejects too', (await usageError) === err);
    eq('failOnCutOff: the id is kept, for the cost', await id, 'gen-cut');
  } finally {
    capture.stop();
  }
  eq(
    'failOnCutOff: the model call line says failed on the output limit, with the tokens it spent',
    withMessage(capture, 'model call').map((r) => [r.outcome, r.errorKind, r.completionTokens]),
    [['failed', 'output_limit', 5]],
  );

  const { deltas, usage } = new OpenRouterClient(makeSseFetch(CUT_OFF_FRAMES)).stream(request);
  let text = '';
  for await (const delta of deltas) text += delta.text;
  eq('without it the partial answer completes', [text, (await usage).completionTokens], ['one, two, three', 5]);
  eq('an answer that stopped by itself passes with it', await caught(() => drain(new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES)).stream({ ...request, failOnCutOff: true }).deltas)), undefined);
}
