/**
 * server/test/route-doubles.ts — test doubles and bounded-wait helpers shared by every suite that
 * drives a route through the real app: `routes-generate.suite.ts` and `disconnect.suite.ts` both
 * used to keep their own copies (one file doubling as another's helper library). Nothing here
 * asserts anything; it only builds fixtures and waits.
 */
import {
  InMemoryUsageStore,
  type AdmitParams,
  type AdmitResult,
  type CostState,
  type CostSweepCandidate,
  type CostSweepQuery,
  type FailureReason,
  type RequestOutcome,
  type SettleParams,
  type SummaryParams,
  type UnitAvailability,
  type UnitQuery,
  type UsageStore,
  type UsageSummary,
} from '../src/usage-store';
import { GenerationMachine, type Clock, type RunTrace } from '../src/generation/machine';
import type { CreditLookupResponse } from '../src/admission/credit';
import type { Pipeline } from '../src/pipeline';
import type { ModelClient, ModelDelta, ModelRequest, ModelRoster, ModelStream } from '../src/generation/model';
import type { PromptInputs } from '../src/generation/prompts/inputs';
import { PROTOCOL_HEADER, PROTOCOL_LEVEL, type GenerateRequest, type Usage } from '@whim/contract';

const WAIT_MS = 5000;

/** What `GET https://openrouter.ai/api/v1/credits` answers with an account at `balanceUsd`: the
 *  shape recorded on 2026-12-28 with an ordinary API key, the amounts invented. */
export function creditsResponse(balanceUsd: number): CreditLookupResponse {
  return { status: 200, bodyText: JSON.stringify({ data: { total_credits: 100, total_usage: 100 - balanceUsd } }) };
}

/** A `CreditTransport.lookupCredits` for a suite that is not about the balance: well above every floor. */
export const healthyCredits = (): Promise<CreditLookupResponse> => Promise.resolve(creditsResponse(60));

/** The bodies OpenRouter refuses a call with, by what they mean. Documented, not recorded: copied on
 *  2026-12-28 from https://openrouter.ai/docs/api_reference/limits.md ("In-flight spending budget",
 *  "Handling 403 budget errors", "Rate limits") and errors-and-debugging.md. The pages print no body
 *  for `credits`, `tooDear` and `spentKeyLimit`, so those fill the documented shape with the values
 *  the text names; amounts are invented. */
export const REFUSED = {
  /** 402, temporary: the account's running requests fill its in-flight budget. */
  inFlight: {
    status: 402,
    body: '{"error":{"code":402,"message":"This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.","metadata":{"reason":"in_flight_budget_exhausted","limit_source":"openrouter_in_flight_budget","remedy_hint":"Retry after your in-flight requests settle (see the Retry-After header). Adding credits at https://openrouter.ai/settings/credits raises your in-flight budget, up to a capped ceiling."}}}',
  },
  credits: { status: 402, body: '{"error":{"code":402,"message":"Insufficient credits","metadata":{"limit_source":"openrouter_credits","remedy_hint":"Add credits."}}}' },
  /** 402 for one request dearer than the whole in-flight budget: waiting doesn't help. */
  tooDear: { status: 402, body: '{"error":{"code":402,"message":"This request costs too much","metadata":{"reason":"weight_exceeds_budget","limit_source":"openrouter_credits","remedy_hint":"Lower max_tokens."}}}' },
  spentKeyLimit: {
    status: 403,
    body: '{"error":{"code":403,"message":"Key limit exceeded (daily limit). $5.01 of $5.00 used; resets 2026-12-29T00:00:00.000Z.","metadata":{"limit_source":"openrouter_key_limit","remedy_hint":"Wait for the limit to reset.","scope":"key_limit","limit_usd":5,"spend_usd":5.01,"resets_at":"2026-12-29T00:00:00.000Z"}}}',
  },
  spentBudget: {
    status: 403,
    body: '{"error":{"code":403,"message":"Org member budget limit exceeded (weekly limit). Contact your org admin. $52.00 of $50.00 used; resets 2026-10-12T00:00:00.000Z.","metadata":{"limit_source":"openrouter_guardrail_budget","remedy_hint":"Wait for the budget window to reset (see metadata.resets_at), or ask your org admin to raise the guardrail budget.","scope":"member","limit_usd":50,"spend_usd":52,"resets_at":"2026-10-12T00:00:00.000Z"}}}',
  },
  /** 403 about the request, not about money. */
  blocked: { status: 403, body: '{"error":{"code":403,"message":"Request blocked: prompt injection patterns detected","metadata":{"patterns":["ignore all previous instructions"]}}}' },
  /** 429 from the model's providers, once every one the request may go to has refused it. */
  providersBusy: { status: 429, body: '{"error":{"code":429,"message":"Rate limit exceeded","metadata":{"error_type":"rate_limit_exceeded","provider_code":"rate_limited"}}}' },
  /** 429 from OpenRouter itself, whoever would have answered. */
  accountRateLimit: { status: 429, body: '{"error":{"code":429,"message":"Rate limit reached: new accounts are limited to 20 requests per minute","metadata":{"limit_source":"openrouter_new_account"}}}' },
} as const;

/** One of `REFUSED` as the response it arrives in. */
export function refusedResponse({ status, body }: { status: number; body: string }, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** `text` as a whole streamed OpenRouter answer. */
export function answerResponse(text: string, id = 'gen-answer'): Response {
  const frame = { id, choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } };
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** A `200` whose provider took the call and then holds the stream open: it sends `frames` and nothing
 *  more until `signal` aborts, which fails the read as a real one does. `feed` receives a function
 *  that sends one more frame. */
export function heldOpenResponse(signal: AbortSignal | null | undefined, frames: readonly string[] = [], feed?: (send: (frame: string) => void) => void): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (frame: string): void => controller.enqueue(encoder.encode(frame));
      for (const frame of frames) send(frame);
      feed?.(send);
      const drop = (): void => controller.error(signal?.reason);
      if (signal?.aborted) drop();
      else signal?.addEventListener('abort', drop, { once: true });
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** The protocol level every `/v1` request declares (beta-1 D16), as the header a suite's request
 *  carries beside its device header. Without it the request edge answers `426`. */
export const PROTOCOL_HEADERS: Readonly<Record<string, string>> = Object.freeze({ [PROTOCOL_HEADER]: String(PROTOCOL_LEVEL) });

/** `PROTOCOL_HEADERS` as a raw HTTP/1.1 header line, for the suites that write requests by hand. */
export const PROTOCOL_HEADER_LINE = `${PROTOCOL_HEADER}: ${PROTOCOL_LEVEL}`;

// ─── Bounded waits ───────────────────────────────────────────────────────────

export const TIMED_OUT = Symbol('timed out');

/** Races `promise` against a ref'd timer, so a promise that never settles ends as `TIMED_OUT`
 *  instead of letting the process exit with the suite half-run. */
export function within<T>(promise: Promise<T>, ms: number = WAIT_MS): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Polls `predicate` until it holds or `ms` elapses; returns whether it held. */
export async function waitFor(predicate: () => boolean | Promise<boolean>, ms: number = WAIT_MS): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ─── Doubles ─────────────────────────────────────────────────────────────────

export interface SettleRecord {
  requestId: string;
  outcome: RequestOutcome;
  failureReason?: FailureReason;
  usage?: Usage;
}

export interface CostRecord {
  requestId: string;
  state: CostState;
  costUsd?: number;
}

/** The in-memory store, delegating method by method (never a spread of a class instance), with
 *  every ledger write recorded so a test can read outcomes and costs the store keeps private. */
export class RecordingUsageStore implements UsageStore {
  readonly admitted: string[] = [];
  readonly settles: SettleRecord[] = [];
  readonly costs: CostRecord[] = [];
  constructor(private readonly inner: UsageStore = new InMemoryUsageStore()) {}

  /** Set by a test to make the next `credit` fail — a store blip inside admission, after the slot
   *  was taken and the daily unit consumed. */
  creditFailure: Error | undefined;

  credit(deviceId: string, usage: Usage): Promise<void> {
    if (this.creditFailure) return Promise.reject(this.creditFailure);
    return this.inner.credit(deviceId, usage);
  }

  read(deviceId: string): Promise<Usage> {
    return this.inner.read(deviceId);
  }

  async admit(params: AdmitParams): Promise<AdmitResult> {
    const result = await this.inner.admit(params);
    if (result.ok) this.admitted.push(result.requestId);
    return result;
  }

  unitAvailable(params: UnitQuery): Promise<UnitAvailability> {
    return this.inner.unitAvailable(params);
  }

  refund(requestId: string): Promise<void> {
    return this.inner.refund(requestId);
  }

  settle(requestId: string, params: SettleParams): Promise<void> {
    this.settles.push({ requestId, ...params });
    return this.inner.settle(requestId, params);
  }

  recordCost(requestId: string, params: { state: CostState; costUsd?: number }): Promise<void> {
    this.costs.push({ requestId, ...params });
    return this.inner.recordCost(requestId, params);
  }

  listUnresolvedCostRows(query: CostSweepQuery): Promise<CostSweepCandidate[]> {
    return this.inner.listUnresolvedCostRows(query);
  }

  summary(params: SummaryParams): Promise<UsageSummary> {
    return this.inner.summary(params);
  }

  purgeLedger(beforeUtcDay: string): Promise<number> {
    return this.inner.purgeLedger(beforeUtcDay);
  }

  close(): Promise<void> {
    return this.inner.close();
  }

  /** Non-refunded generation units on `now`'s UTC day, across every device. */
  async generationUnits(now: number): Promise<number> {
    const summary = await this.inner.summary({ days: 1, now });
    return summary.days[0]?.countByKind.generate ?? 0;
  }

  /** The COST VERDICT recorded for a request — the resolver's first `recordCost` call registers
   *  the generation ids while the row is still `pending` (so a sweep can retry after a crash), and
   *  that registration is not a verdict. */
  costFor(requestId: string | undefined): CostRecord | undefined {
    return this.costs.filter((c) => c.requestId === requestId && c.state !== 'pending').at(-1);
  }

  settlesFor(requestId: string | undefined): SettleRecord[] {
    return this.settles.filter((s) => s.requestId === requestId);
  }
}

export const STALL = 'stall';

export interface ModelCallRecord {
  aborted: boolean;
}

/** A stream that emits one reasoning delta and then blocks until `signal` aborts, as a live
 *  provider stream mid-generation does; `usage` and the next delta then reject. */
function stalledStream(signal: AbortSignal | undefined, call: ModelCallRecord, id: string): ModelStream {
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => {
      call.aborted = true;
      reject(new Error('model stream aborted'));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  let sentFirst = false;
  const deltas: AsyncIterable<ModelDelta> = {
    [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<ModelDelta>> => {
        if (sentFirst) return aborted;
        sentFirst = true;
        return Promise.resolve({ done: false, value: { kind: 'reasoning', text: 'thinking' } });
      },
    }),
  };
  return { deltas, usage: aborted, id: Promise.resolve(id) };
}

function replyStream(text: string, id: string): ModelStream {
  async function* deltas(): AsyncIterable<ModelDelta> {
    yield { kind: 'text', text };
  }
  return { deltas: deltas(), usage: Promise.resolve({ promptTokens: 1, completionTokens: 1, totalTokens: 2 }), id: Promise.resolve(id) };
}

/** A `ModelClient` following `plan` call by call: `STALL` blocks until aborted, any other string is
 *  replied at once. Every call's generation id (`<idPrefix>-<n>`) resolves immediately, as
 *  OpenRouter's first frame does, and every call records whether its signal aborted. */
export class ControlledModelClient implements ModelClient {
  readonly calls: ModelCallRecord[] = [];

  constructor(
    private readonly plan: readonly string[],
    private readonly idPrefix: string,
  ) {}

  stream(_req: ModelRequest, signal?: AbortSignal): ModelStream {
    const index = this.calls.length;
    const step = this.plan[index];
    if (step === undefined) throw new Error(`ControlledModelClient: call ${index + 1} was not planned`);
    const call: ModelCallRecord = { aborted: false };
    this.calls.push(call);
    const id = `${this.idPrefix}-${index + 1}`;
    return step === STALL ? stalledStream(signal, call, id) : replyStream(step, id);
  }
}

const FAKE_INPUTS: PromptInputs = { sdkReference: 'fake sdk reference', fewShotExamples: [] };

const unreachableStage = (): never => {
  throw new Error('a route test reached a pipeline stage past the model call');
};

/** The real `GenerationMachine` behind the route, with stages past the first model call made
 *  unreachable: the endings under test all happen during the plan call. */
export function machinePipeline(model: ModelClient, clock: Clock, roster: ModelRoster): Pipeline {
  const machine = new GenerationMachine({
    model,
    roster,
    promptInputs: FAKE_INPUTS,
    check: { check: unreachableStage },
    build: { build: unreachableStage },
    run: { run: unreachableStage },
    clock,
  });
  return { run: (request: GenerateRequest, signal?: AbortSignal, trace?: RunTrace) => machine.run(request, signal, trace) };
}
