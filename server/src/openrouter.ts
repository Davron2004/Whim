/**
 * OpenRouter client wrapper — model-agnostic, streaming, usage capture.
 *
 * Uses OpenRouter's OpenAI-compatible chat-completions endpoint over SSE.
 * The model id is always a caller parameter (never embedded — decision #42).
 * The transport (fetch) is injectable for testing against recorded frames.
 * OPENROUTER_API_KEY is read from process.env only, and only when invoked.
 *
 * Reasoning (design D1) and provider routing (design D3) are mapped onto the wire in ONE place,
 * `requestBody`; a per-call timing line (design D4) is logged by `stream` whenever its stream
 * settles — completed, failed, or aborted — with no message content.
 */
import { Usage } from '@whim/contract';
import type { ModelCallLabel, ModelDelta, PriceClass, ReasoningSetting } from './generation/model';
import { log, type ServerLogger } from './logger';
import { modelFailureOf } from './model-failure';
export { Usage };

const routerLog = log.child({ scope: 'openrouter' });

/** `WHIM_PROVIDER_SORT` (design D3) — global, not per role; `undefined` sends no `provider.sort`. */
export type ProviderSort = 'price' | 'throughput' | 'latency';

/** One of OpenRouter's `provider.quantizations` names (`WHIM_PROVIDER_QUANTIZATIONS`, beta-1 D12). */
export type ProviderQuantization = 'int4' | 'int8' | 'fp4' | 'fp6' | 'fp8' | 'fp16' | 'bf16' | 'fp32' | 'unknown';

/** The most a provider may charge, in USD per million tokens (OpenRouter's `provider.max_price`). */
export interface MaxPrice {
  readonly prompt: number;
  readonly completion: number;
}

/** How long a provider may send no output, thinking included, before the server gives up on it. */
export interface SilenceLimits {
  /** From sending the request to its first delta. */
  readonly firstOutputMs: number;
  /** Between two deltas, and from the last one to the end of the stream. */
  readonly outputGapMs: number;
}

/** The operator's provider routing preferences. An absent field sends nothing for it, so with none
 *  set the `provider` object is exactly `{ data_collection: 'deny' }`. `sort` and `quantizations`
 *  are global; `maxPrice` is per `PriceClass` (`WHIM_MAX_PRICE_SHORT`, `WHIM_MAX_PRICE_CODE`).
 *  `silence`, per class too, never goes on the wire: it is when a silent provider is given up on. */
export interface ProviderRouting {
  readonly sort?: ProviderSort;
  readonly quantizations?: readonly ProviderQuantization[];
  readonly maxPrice?: Readonly<Partial<Record<PriceClass, MaxPrice>>>;
  readonly silence?: Readonly<Record<PriceClass, SilenceLimits>>;
}

// ─── Typed error classes ─────────────────────────────────────────────────────

/** Authentication failure (HTTP 401). */
export class OpenRouterAuthError extends Error {
  readonly kind = 'auth' as const;
  readonly status = 401 as const;
  constructor(message: string) {
    super(message);
    this.name = 'OpenRouterAuthError';
  }
}

/** Rate-limit exceeded (HTTP 429). */
export class OpenRouterRateLimitError extends Error {
  readonly kind = 'rate_limit' as const;
  readonly status = 429 as const;
  constructor(
    message: string,
    /** Which of OpenRouter's own limits it was; absent when the model's providers were the busy ones. */
    readonly limitSource?: string,
  ) {
    super(message);
    this.name = 'OpenRouterRateLimitError';
  }
}

/** The operator can't pay for the call: the account is out of credit or too low for this one request
 *  (HTTP 402), or the key's own limit or another budget set in OpenRouter is spent (HTTP 403).
 *  Provider-agnostic callers read `kind`, through `isCreditExhaustedError` (`./generation/model.ts`). */
export class OpenRouterCreditError extends Error {
  readonly kind = 'credit' as const;
  constructor(
    message: string,
    readonly status: 402 | 403 = 402,
  ) {
    super(message);
    this.name = 'OpenRouterCreditError';
  }
}

/** A temporary HTTP 402: the estimated cost of the account's running and just-finished requests fills
 *  its in-flight budget, though it has credit. No provider saw the call, and it fits once they settle. */
export class OpenRouterInFlightBudgetError extends Error {
  readonly kind = 'in_flight_budget' as const;
  readonly status = 402 as const;
  constructor(
    message: string,
    /** How long OpenRouter asks to wait before sending it again. */
    readonly retryAfterMs: number,
  ) {
    super(message);
    this.name = 'OpenRouterInFlightBudgetError';
  }
}

/** Network/transport failure (fetch threw, connection error, etc.), or an HTTP or mid-stream
 *  failure no other class covers. `status` is the provider's HTTP(-equivalent) status when it
 *  gave one: a 5xx is the provider failing, a 4xx is the request failing (`isUpstreamModelFailure`,
 *  `./generation/model.ts`). */
export class OpenRouterNetworkError extends Error {
  readonly kind = 'network' as const;
  /** Set on a call that was stopped while a price cap still limited who could answer it, so its
   *  silence says nothing about the providers over the cap (`isStoppedUnderPriceCap`). */
  underPriceCap?: true;
  constructor(
    message: string,
    public readonly cause?: unknown,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'OpenRouterNetworkError';
  }
}

/** A provider took the call and sent no output within `SilenceLimits.firstOutputMs`. */
export class OpenRouterTimeoutError extends Error {
  readonly kind = 'timeout' as const;
  constructor(message: string) {
    super(message);
    this.name = 'OpenRouterTimeoutError';
  }
}

/** The answer ran into the call's `max_tokens` and was cut off (`finish_reason: 'length'`), on a call
 *  whose caller can't use a partial answer. Not the provider's fault, so not an upstream failure. */
export class OpenRouterOutputLimitError extends Error {
  readonly kind = 'output_limit' as const;
  constructor(message: string) {
    super(message);
    this.name = 'OpenRouterOutputLimitError';
  }
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface OpenRouterMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface OpenRouterOptions {
  /** Model id — appears verbatim in the outgoing request body. */
  model: string;
  messages: OpenRouterMessage[];
  /** Max tokens to generate, reasoning included. */
  maxTokens?: number;
  /** Which of `ProviderRouting.maxPrice`'s caps the call runs under; absent, it has none. */
  priceClass?: PriceClass;
  /** This call replaces one that failed. It has no price cap, so the cap can't fail both. */
  afterFailure?: boolean;
  /** The longest the call may wait, in all, for a full in-flight budget to clear. Absent, not at all. */
  inFlightWaitMs?: number;
  /** Whether an answer cut off at the token limit ends as an `OpenRouterOutputLimitError` once its
   *  last frame is in. Absent, a cut-off answer completes like any other. */
  failOnCutOff?: boolean;
  /** Temperature (0–1). */
  temperature?: number;
  /** The wire mapping (design D1): `off`→`{enabled:false}`, `on`→`{enabled:true}`,
   *  `low`/`medium`/`high`→`{effort}`, `default` or unset → no `reasoning` field at all (today's
   *  provider-default behavior). `../generation/model.ts`'s `ModelRequest.reasoning` is the required
   *  field every pipeline call site actually decides; this one stays optional so a caller exercising
   *  the wrapper directly (most of this file's own tests) need not restate it. */
  reasoning?: ReasoningSetting;
  /** Attributes this call for the per-call `model call` log line (design D4) — never sent on the
   *  wire. Omitted from the log line when absent. */
  role?: ModelCallLabel;
  /** The request-bound logger the `model call` line is emitted through when present (spec
   *  request-envelope "One request id follows a /v1 request everywhere"), bound with `requestId`
   *  only, never a `scope` of its own (this adapter binds `scope`) — falls back to this module's own
   *  logger when absent, exactly as before this field existed. */
  logger?: ServerLogger;
  /** Optional abort signal, forwarded to the injected transport's request-init. */
  signal?: AbortSignal;
}

/** Result of a streaming completion. */
export interface StreamResult {
  /** Async iterable of deltas in arrival order — both visible text and (roster-dependent)
   *  reasoning, tagged by `ModelDelta.kind` so a consumer can tell them apart. */
  deltas: AsyncIterable<ModelDelta>;
  /** Resolves with the captured usage once the stream ends. */
  usage: Promise<Usage>;
  /**
   * Resolves with the top-level generation `id` parsed from the first SSE
   * chunk — the handle for post-abort usage reconciliation against
   * OpenRouter's generation-stats endpoint (wired in #11). Resolves to
   * `undefined` if the stream ends before any chunk arrives.
   */
  id: Promise<string | undefined>;
  /** Resolves, just before `id`, with the generation ids of the attempts this call gave up on before
   *  sending itself again. A provider that had started may bill them; `usage` covers none of them. */
  abandonedIds: Promise<readonly string[]>;
}

// ─── Client ──────────────────────────────────────────────────────────────────

/** Injectable fetch type (matches the global `fetch` signature). */
export type FetchFn = typeof globalThis.fetch;

/** A provider failure delivered INSIDE the stream (`data: {"error":{"code":402,...}}`) rather than
 *  as an HTTP status — how OpenRouter reports a mid-stream credit exhaustion or upstream fault. */
interface SseErrorPayload {
  status?: number;
  message?: string;
  limitSource?: string;
}

interface TokenDetails {
  reasoningTokens?: number;
  cachedTokens?: number;
}

interface ParsedSseFrame {
  id?: string;
  provider?: string;
  usage?: Usage;
  tokenDetails?: TokenDetails;
  content?: string;
  reasoning?: string;
  cutOff: boolean;
  error?: SseErrorPayload;
}

const ZERO_USAGE: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

/** The ONE wire mapping for `ReasoningSetting` (design D1) — every request states its reasoning
 *  mode explicitly rather than relying on the provider's default by omission. */
function reasoningField(setting: ReasoningSetting | undefined): Record<string, unknown> {
  switch (setting) {
    case 'off':
      return { reasoning: { enabled: false } };
    case 'on':
      return { reasoning: { enabled: true } };
    case 'low':
    case 'medium':
    case 'high':
      return { reasoning: { effort: setting } };
    case 'default':
    case undefined:
      return {};
  }
}

/** `error.metadata.limit_source` of the temporary 402
 *  (https://openrouter.ai/docs/api_reference/limits.md, "In-flight spending budget"). */
const IN_FLIGHT_LIMIT = 'openrouter_in_flight_budget';

/** `error.metadata.limit_source` of a 403 that means a spending limit is used up (the same page,
 *  "Budget limits"). Any other 403 is about the request. */
const SPENT_LIMITS: ReadonlySet<string> = new Set(['openrouter_key_limit', 'openrouter_guardrail_budget', 'openrouter_workspace_budget']);

/** The wait before a refused call goes out again when OpenRouter names none, and the shortest one. */
const DEFAULT_RETRY_AFTER_MS = 2000;
const MIN_RETRY_AFTER_MS = 500;

/** Whether the price cap may be why a call failed before any answer: a provider, its silence, or the
 *  lack of one failed it. A refusal by OpenRouter itself (the key, the money, one of its own rate limits) would
 *  be the same without the cap. */
function capMayBeWhy(err: TypedOpenRouterError): boolean {
  return err instanceof OpenRouterNetworkError || err instanceof OpenRouterTimeoutError || (err instanceof OpenRouterRateLimitError && err.limitSource === undefined);
}

/** The same routing with no price cap, cheapest provider first: how a call is sent again when the cap
 *  may be why it failed, so it pays as little over the cap as it can. */
function withoutPriceCap(routing: ProviderRouting): ProviderRouting {
  return { ...routing, sort: 'price', maxPrice: undefined };
}

/** How a call that replaces a failed one is routed. A short one keeps the operator's own order: it may
 *  have failed by being slow, and its few tokens cost next to nothing at any price. */
function routingAfterFailure(routing: ProviderRouting, priceClass: PriceClass | undefined): ProviderRouting {
  return priceClass === 'short' ? { ...routing, maxPrice: undefined } : withoutPriceCap(routing);
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function waitFor(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal?.aborted) done();
    else signal?.addEventListener('abort', done, { once: true });
  });
}

/** Aborts a request whose provider sends no output for too long. The clock runs only while the caller
 *  waits for the provider: it stands still while a delta is being consumed, so a phone that reads
 *  slowly never makes a healthy provider look silent. */
class SilenceWatch {
  /** Aborts with the caller's own signal, or when a wait runs out. */
  readonly signal: AbortSignal;
  expired = false;
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly limits: SilenceLimits | undefined,
    caller: AbortSignal | undefined,
  ) {
    this.signal = limits && caller ? AbortSignal.any([caller, this.controller.signal]) : (caller ?? this.controller.signal);
  }

  waitForOutput(limit: keyof SilenceLimits): void {
    if (!this.limits) return;
    this.timer = setTimeout(() => {
      this.expired = true;
      this.controller.abort();
    }, this.limits[limit]);
  }

  stop(): void {
    clearTimeout(this.timer);
  }
}

function requestBody(options: OpenRouterOptions, routing: ProviderRouting): string {
  const maxPrice = options.priceClass === undefined ? undefined : routing.maxPrice?.[options.priceClass];
  return JSON.stringify({
    model: options.model,
    messages: options.messages,
    stream: true,
    ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...reasoningField(options.reasoning),
    // `data_collection: 'deny'` keeps prompts away from providers that train on or keep them.
    // Measured 2026-09-23: 25 of 26 providers for the engineer model still qualify (only DeepSeek's
    // own API drops out), and the routed pick and price didn't change.
    provider: {
      data_collection: 'deny',
      ...(routing.sort ? { sort: routing.sort } : {}),
      ...(routing.quantizations ? { quantizations: routing.quantizations } : {}),
      ...(maxPrice ? { max_price: maxPrice } : {}),
    },
    stream_options: { include_usage: true },
  });
}

type TypedOpenRouterError =
  | OpenRouterAuthError
  | OpenRouterCreditError
  | OpenRouterInFlightBudgetError
  | OpenRouterRateLimitError
  | OpenRouterNetworkError
  | OpenRouterTimeoutError
  | OpenRouterOutputLimitError;

function isTypedOpenRouterError(err: unknown): err is TypedOpenRouterError {
  return (
    err instanceof OpenRouterAuthError ||
    err instanceof OpenRouterCreditError ||
    err instanceof OpenRouterInFlightBudgetError ||
    err instanceof OpenRouterRateLimitError ||
    err instanceof OpenRouterNetworkError ||
    err instanceof OpenRouterTimeoutError ||
    err instanceof OpenRouterOutputLimitError
  );
}

/** The ONE status→error mapping. Shared by the pre-stream HTTP check and the mid-stream error
 *  frame, so a provider `402` is the same `OpenRouterCreditError` (and so
 *  `isCreditExhaustedError` fires) whichever way it arrives. `limitSource` is the error's
 *  `metadata.limit_source`: a 402 without one counts as out of credit. */
function statusError(status: number | undefined, message: string, limitSource?: string, retryAfterMs = DEFAULT_RETRY_AFTER_MS): TypedOpenRouterError {
  if (status === 401) return new OpenRouterAuthError(message);
  if (status === 402 && limitSource === IN_FLIGHT_LIMIT) return new OpenRouterInFlightBudgetError(message, retryAfterMs);
  if (status === 402) return new OpenRouterCreditError(message);
  if (status === 403 && limitSource !== undefined && SPENT_LIMITS.has(limitSource)) return new OpenRouterCreditError(message, 403);
  if (status === 429) return new OpenRouterRateLimitError(message, limitSource);
  return new OpenRouterNetworkError(message, undefined, status);
}

/** The `Retry-After` header, which OpenRouter sends as a number of seconds. */
function retryAfterMsOf(response: Response): number {
  const seconds = Number(response.headers.get('retry-after') ?? Number.NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.max(MIN_RETRY_AFTER_MS, seconds * 1000) : DEFAULT_RETRY_AFTER_MS;
}

/** A refusal's `error` object, or `undefined` when its body has none. */
async function refusalPayload(response: Response): Promise<SseErrorPayload | undefined> {
  try {
    const parsed: unknown = JSON.parse(await response.text());
    return typeof parsed === 'object' && parsed !== null ? errorFrom(parsed as Record<string, unknown>) : undefined;
  // eslint-disable-next-line no-restricted-syntax -- intentional: a body that can't be read or parsed says nothing beyond its status, which decides alone
  } catch {
    return undefined;
  }
}

/** The typed error a response that is no stream stands for. Its message never quotes the body. */
async function responseError(response: Response): Promise<TypedOpenRouterError | null> {
  const { status } = response;
  if (response.ok) return response.body ? null : new OpenRouterNetworkError('OpenRouter: response body is null');
  const refusal = await refusalPayload(response);
  const meaning = { 401: 'unauthorized', 402: 'payment required', 429: 'rate limit exceeded' }[status];
  return statusError(status, meaning ? `OpenRouter: ${meaning} (${status})` : `OpenRouter: HTTP ${status}`, refusal?.limitSource, retryAfterMsOf(response));
}

function usageFrom(parsed: Record<string, unknown>): Usage | undefined {
  if (!parsed.usage || typeof parsed.usage !== 'object') return undefined;
  const u = parsed.usage as Record<string, unknown>;
  return {
    promptTokens: Number(u.prompt_tokens ?? 0),
    completionTokens: Number(u.completion_tokens ?? 0),
    totalTokens: Number(u.total_tokens ?? 0),
  };
}

/** A nested numeric field two levels down (`usage.completion_tokens_details.reasoning_tokens`,
 *  `usage.prompt_tokens_details.cached_tokens`) — absent unless the provider reports it. */
function nestedNumber(container: Record<string, unknown>, outer: string, inner: string): number | undefined {
  const details = container[outer];
  if (!details || typeof details !== 'object') return undefined;
  const value = (details as Record<string, unknown>)[inner];
  return typeof value === 'number' ? value : undefined;
}

/** The final usage chunk's reasoning/cached token counts (design D4), when the provider reports
 *  them — carried alongside `usage` rather than inside it, since `Usage` is the wire contract type
 *  and does not grow new fields for this. */
function tokenDetailsFrom(parsed: Record<string, unknown>): TokenDetails | undefined {
  if (!parsed.usage || typeof parsed.usage !== 'object') return undefined;
  const u = parsed.usage as Record<string, unknown>;
  const reasoningTokens = nestedNumber(u, 'completion_tokens_details', 'reasoning_tokens');
  const cachedTokens = nestedNumber(u, 'prompt_tokens_details', 'cached_tokens');
  if (reasoningTokens === undefined && cachedTokens === undefined) return undefined;
  return { reasoningTokens, cachedTokens };
}

function idFrom(parsed: Record<string, unknown>): string | undefined {
  return typeof parsed.id === 'string' ? parsed.id : undefined;
}

/** OpenRouter carries the routed provider's name as a top-level string on each SSE chunk. */
function providerFrom(parsed: Record<string, unknown>): string | undefined {
  return typeof parsed.provider === 'string' ? parsed.provider : undefined;
}

function choiceOf(parsed: Record<string, unknown>): Record<string, unknown> | undefined {
  const choices = parsed.choices;
  return Array.isArray(choices) && choices.length > 0 ? (choices[0] as Record<string, unknown>) : undefined;
}

function deltaOf(parsed: Record<string, unknown>): Record<string, unknown> | undefined {
  const delta = choiceOf(parsed)?.delta;
  return delta && typeof delta === 'object' ? (delta as Record<string, unknown>) : undefined;
}

function contentFrom(parsed: Record<string, unknown>): string | undefined {
  const content = deltaOf(parsed)?.content;
  return typeof content === 'string' && content.length > 0 ? content : undefined;
}

/** The roster models (DeepSeek v4 via OpenRouter) emit reasoning ahead of their visible content —
 *  some providers key it `reasoning`, others `reasoning_content`. Both are read here, since which
 *  one a given provider uses is not itself part of this contract. */
function reasoningFrom(parsed: Record<string, unknown>): string | undefined {
  const delta = deltaOf(parsed);
  const reasoning = delta?.reasoning ?? delta?.reasoning_content;
  return typeof reasoning === 'string' && reasoning.length > 0 ? reasoning : undefined;
}

/** OpenRouter carries the HTTP-equivalent status of a mid-stream failure as `error.code`, which
 *  arrives as a number or as its string form depending on the upstream provider. Anything else
 *  (absent, non-numeric) leaves the status unknown, which `statusError` maps to the generic
 *  transport error rather than guessing. */
function errorFrom(parsed: Record<string, unknown>): SseErrorPayload | undefined {
  const raw = parsed.error;
  if (!raw || typeof raw !== 'object') return undefined;
  const e = raw as Record<string, unknown>;
  const code = typeof e.code === 'string' ? Number(e.code) : e.code;
  const limitSource = (e.metadata as { limit_source?: unknown } | null | undefined)?.limit_source;
  return {
    status: typeof code === 'number' && Number.isFinite(code) ? code : undefined,
    message: typeof e.message === 'string' ? e.message : undefined,
    limitSource: typeof limitSource === 'string' ? limitSource : undefined,
  };
}

/** The typed error a mid-stream `error` frame stands for. */
function streamFrameError(error: SseErrorPayload): TypedOpenRouterError {
  const status = error.status === undefined ? 'no status' : String(error.status);
  const detail = error.message === undefined ? '' : `: ${error.message}`;
  return statusError(error.status, `OpenRouter: stream error (${status})${detail}`, error.limitSource);
}

function parseSseLine(line: string): ParsedSseFrame | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) return null;
  const payload = trimmed.slice('data:'.length).trim();
  if (payload === '[DONE]') return null;
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    return {
      id: idFrom(parsed),
      provider: providerFrom(parsed),
      usage: usageFrom(parsed),
      tokenDetails: tokenDetailsFrom(parsed),
      content: contentFrom(parsed),
      reasoning: reasoningFrom(parsed),
      cutOff: choiceOf(parsed)?.finish_reason === 'length',
      error: errorFrom(parsed),
    };
  // eslint-disable-next-line no-restricted-syntax -- intentional: a malformed SSE data line is just not a usable frame — returns null
  } catch {
    return null;
  }
}

function decodeChunk(decoder: TextDecoder, chunk: Uint8Array | ArrayBufferLike): string {
  return decoder.decode(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBuffer), { stream: true });
}

export class OpenRouterClient {
  private readonly fetchFn: FetchFn;
  private readonly routing: ProviderRouting;
  private readonly wait: typeof waitFor;

  /** `wait` is how a call waits for the in-flight budget; a test passes one that takes no time. */
  constructor(fetchFn: FetchFn = globalThis.fetch, routing: ProviderRouting = {}, wait: typeof waitFor = waitFor) {
    this.fetchFn = fetchFn;
    this.routing = routing;
    this.wait = wait;
  }

  /**
   * Start a streaming chat completion. Returns deltas (AsyncIterable<ModelDelta> — text and,
   * roster-dependent, reasoning), a Promise<Usage> that resolves when the stream ends, and a
   * Promise<id>
   * that resolves with the generation id parsed from the first SSE chunk
   * (or `undefined` if the stream ends before any chunk arrives).
   *
   * `options.signal`, when provided, is forwarded to the injected transport's
   * request-init so a caller can abort a live completion mid-stream.
   *
   * Throws (from the delta iterator, always also rejecting `usage`):
   *   OpenRouterAuthError     on HTTP 401
   *   OpenRouterCreditError   on HTTP 402, or a 403 that names a spent spending limit
   *   OpenRouterInFlightBudgetError on the temporary 402, once `inFlightWaitMs` can't cover its wait
   *   OpenRouterRateLimitError on HTTP 429
   *   OpenRouterNetworkError  on fetch throw or other transport failures, and when a provider goes
   *                           silent after its first delta (`SilenceLimits.outputGapMs`)
   *   OpenRouterTimeoutError  when no provider sent a first delta (`SilenceLimits.firstOutputMs`)
   *   OpenRouterOutputLimitError when the answer was cut off and `failOnCutOff` is set
   * A failure the provider delivers mid-stream (`data: {"error":{"code":...}}`) raises the SAME
   * typed error its HTTP status would, so a credit exhaustion is never mistaken for a short reply.
   *
   * Before any answer has arrived, a failed call may go out again on its own, and still has one
   * `model call` line:
   *  - a temporary 402 waits as long as OpenRouter asks, up to `inFlightWaitMs` in all, and logs
   *    `waiting for in-flight budget`;
   *  - a call under a price cap (`ProviderRouting.maxPrice` for its `priceClass`) that no provider
   *    would take, or that one took and left unanswered, is sent once more without the cap, and logs
   *    `price cap dropped`: a cap never fails a call. It goes to the cheapest provider first, except a
   *    short call left unanswered (`routingAfterFailure`). OpenRouter reports a refusal as a status, or
   *    as an error frame in a `200` when a provider had already accepted the call.
   *
   * Whenever the stream settles — completed, failed, or aborted — logs exactly one `model call`
   * info line (design D4): `role`/`model`, `provider` and token-detail fields when present,
   * `ttftMs`/`durationMs`, prompt/completion tokens, `generationId`, `outcome`, and on a failed or aborted call
   * `errorKind` (plus `status` when the error carried one). No message content.
   */
  stream(options: OpenRouterOptions): StreamResult {
    const { fetchFn, routing, wait } = this;
    const apiKey = process.env.OPENROUTER_API_KEY ?? '';
    // `options.logger`, when present, already carries `requestId` — rebinding `scope` on it keeps
    // this call's `model call` line identical to the module-logger shape in every other field.
    const callLog = options.logger ? options.logger.child({ scope: 'openrouter' }) : routerLog;
    const startedAt = Date.now();
    let firstDeltaAt: number | undefined;
    let capturedProvider: string | undefined;
    let capturedTokenDetails: TokenDetails | undefined;
    let capturedGenerationId: string | undefined;
    let capturedUsage: Usage | undefined;
    /** The generation id of the stream being read. The call takes it as its own at the first delta or
     *  the end, so one that is sent again carries the id of the stream that answered. */
    let streamId: string | undefined;
    let cutOff = false;

    let resolveUsage!: (usage: Usage) => void;
    let rejectUsage!: (err: unknown) => void;
    const usagePromise = new Promise<Usage>((res, rej) => {
      resolveUsage = res;
      rejectUsage = rej;
    });

    let resolveId!: (id: string | undefined) => void;
    const idPromise = new Promise<string | undefined>((res) => {
      resolveId = res;
    });
    const abandoned: string[] = [];
    let resolveAbandoned!: (ids: readonly string[]) => void;
    const abandonedPromise = new Promise<readonly string[]>((res) => {
      resolveAbandoned = res;
    });
    let idCaptured = false;
    /** Resolves `idPromise` with the FIRST value it is called with; later calls are no-ops. No attempt
     *  is given up on after that, so the abandoned ids are complete too. */
    function captureId(id: string | undefined): void {
      if (idCaptured) return;
      idCaptured = true;
      capturedGenerationId = id;
      resolveAbandoned(abandoned);
      resolveId(id);
    }

    /** The ONE `model call` log emission point (design D4) — called from every settle path below,
     *  never from inside the delta-emission loop itself. `outcomeFor` distinguishes a failure the
     *  caller's own signal already asked for (`'aborted'`) from any other failure (`'failed'`). */
    function outcomeFor(): 'failed' | 'aborted' {
      return options.signal?.aborted === true ? 'aborted' : 'failed';
    }
    function logSettle(outcome: 'completed' | 'failed' | 'aborted', usage: Usage | undefined, failure?: unknown): void {
      // A failed or aborted line names why, by closed kind and status only (`modelFailureOf`): never
      // the error's message, which can quote the provider's body.
      const why = outcome === 'completed' ? undefined : modelFailureOf(failure, options.signal);
      callLog.info(
        {
          ...(options.role !== undefined ? { role: options.role } : {}),
          model: options.model,
          ...(capturedProvider !== undefined ? { provider: capturedProvider } : {}),
          ...(firstDeltaAt !== undefined ? { ttftMs: firstDeltaAt - startedAt } : {}),
          durationMs: Date.now() - startedAt,
          promptTokens: usage?.promptTokens ?? 0,
          completionTokens: usage?.completionTokens ?? 0,
          ...(capturedTokenDetails?.reasoningTokens !== undefined ? { reasoningTokens: capturedTokenDetails.reasoningTokens } : {}),
          ...(capturedTokenDetails?.cachedTokens !== undefined ? { cachedTokens: capturedTokenDetails.cachedTokens } : {}),
          ...(capturedGenerationId !== undefined ? { generationId: capturedGenerationId } : {}),
          outcome,
          ...(why !== undefined ? { errorKind: why.errorKind } : {}),
          ...(why?.status !== undefined ? { status: why.status } : {}),
        },
        'model call',
      );
    }

    const send = (withRouting: ProviderRouting, signal: AbortSignal): Promise<Response> =>
      fetchFn('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: requestBody(options, withRouting),
        signal,
      });

    const aboutCall = { ...(options.role !== undefined ? { role: options.role } : {}), model: options.model };
    const hasCap = options.priceClass !== undefined && routing.maxPrice?.[options.priceClass] !== undefined;
    let capped = hasCap && !options.afterFailure;
    let nextRouting = hasCap && options.afterFailure ? routingAfterFailure(routing, options.priceClass) : routing;
    let waitLeftMs = options.inFlightWaitMs ?? 0;

    /** What a call that failed before any answer does about it: gets ready to go out again and
     *  resolves `true`, or resolves `false` when the failure stands. */
    async function readyToResend(err: TypedOpenRouterError): Promise<boolean> {
      if (options.signal?.aborted) return false;
      if (err instanceof OpenRouterInFlightBudgetError && err.retryAfterMs <= waitLeftMs) {
        callLog.info({ ...aboutCall, waitMs: err.retryAfterMs }, 'waiting for in-flight budget');
        waitLeftMs -= err.retryAfterMs;
        await wait(err.retryAfterMs, options.signal);
        return options.signal?.aborted !== true;
      }
      if (!capped || !capMayBeWhy(err)) return false;
      const { errorKind, status } = modelFailureOf(err);
      callLog.warn({ ...aboutCall, priceClass: options.priceClass, errorKind, ...(status !== undefined ? { status } : {}) }, 'price cap dropped');
      capped = false;
      nextRouting = err instanceof OpenRouterTimeoutError ? routingAfterFailure(routing, options.priceClass) : withoutPriceCap(routing);
      return true;
    }

    const silence = options.priceClass === undefined ? undefined : routing.silence?.[options.priceClass];

    /** One attempt under `SilenceLimits`. Silence before any output is a timeout; after some, the
     *  stream has dropped, like any other that breaks off. */
    async function* attempt(): AsyncGenerator<ModelDelta> {
      const watch = new SilenceWatch(silence, options.signal);
      let started = false;
      watch.waitForOutput('firstOutputMs');
      try {
        for await (const delta of answer(watch.signal)) {
          watch.stop();
          started = true;
          yield delta;
          watch.waitForOutput('outputGapMs');
        }
      } catch (error_) {
        if (!watch.expired || isTypedOpenRouterError(error_)) throw error_;
        throw started
          ? new OpenRouterNetworkError('OpenRouter: the provider went silent partway through its answer', error_)
          : new OpenRouterTimeoutError('OpenRouter: the provider sent no output in time');
      } finally {
        watch.stop();
      }
    }

    /** Sends the call once and streams its answer, leaving the stream's facts in the captures above. */
    async function* answer(signal: AbortSignal): AsyncGenerator<ModelDelta> {
      const response = await send(nextRouting, signal);
      const refusal = await responseError(response);
      if (refusal) throw refusal;
      const decoder = new TextDecoder();
      let buffer = '';

      // Apply one parsed SSE frame: note the generation id and provider, remember usage and
      // token details, emit any reasoning delta then any content delta (reasoning precedes the
      // content it led to within one frame). Shared by the per-line loop and the trailing-buffer
      // flush so the two paths cannot drift — a new field (tool calls) is handled once.
      function* emitFrame(rawLine: string): Generator<ModelDelta> {
        const frame = parseSseLine(rawLine);
        if (frame?.id) streamId ??= frame.id;
        if (frame?.provider) capturedProvider = frame.provider;
        if (frame?.usage) capturedUsage = frame.usage;
        if (frame?.tokenDetails) capturedTokenDetails = frame.tokenDetails;
        if (frame?.cutOff) cutOff = true;
        // A mid-stream failure frame ends the stream as a failure rather than as a short, complete
        // reply: dropping it would hand the caller a truncated candidate and hide a `402` from
        // `isCreditExhaustedError`.
        if (frame?.error) throw streamFrameError(frame.error);
        if (frame?.reasoning) yield { kind: 'reasoning', text: frame.reasoning };
        if (frame?.content) yield { kind: 'text', text: frame.content };
      }

      // `responseError` has already refused a null body.
      for await (const chunk of response.body ?? []) {
        buffer += decodeChunk(decoder, chunk);
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) yield* emitFrame(line);
      }

      // Flush the trailing buffer (a final frame with no terminating newline)
      yield* emitFrame(buffer);

      // Only now: the usage frame follows the one that carries the finish reason.
      if (cutOff && options.failOnCutOff) {
        throw new OpenRouterOutputLimitError(`OpenRouter: the answer was cut off at max_tokens (${options.maxTokens ?? 'unset'})`);
      }
    }

    /** Settles the call as failed and returns the error for its consumer. */
    function settleFailure(err: TypedOpenRouterError): TypedOpenRouterError {
      if (capped && options.signal?.aborted && err instanceof OpenRouterNetworkError) err.underPriceCap = true;
      captureId(streamId);
      logSettle(outcomeFor(), capturedUsage, err);
      rejectUsage(err);
      return err;
    }

    async function* makeDeltas(): AsyncIterable<ModelDelta> {
      for (;;) {
        if (streamId !== undefined) abandoned.push(streamId); // the attempt before this one had started
        streamId = capturedProvider = capturedUsage = capturedTokenDetails = undefined;
        cutOff = false;
        try {
          for await (const delta of attempt()) {
            firstDeltaAt ??= Date.now();
            captureId(streamId);
            yield delta;
          }
          break;
        } catch (error_) {
          // A refusal or a failure frame keeps its own class and status; anything else (the fetch or
          // a read failing) is wrapped as a transport error, which no cap can have caused.
          const err = isTypedOpenRouterError(error_) ? error_ : new OpenRouterNetworkError('OpenRouter: transport failed', error_);
          if (err === error_ && firstDeltaAt === undefined && (await readyToResend(err))) continue;
          throw settleFailure(err);
        }
      }
      captureId(streamId);
      const finalUsage = capturedUsage ?? ZERO_USAGE;
      logSettle('completed', finalUsage);
      resolveUsage(finalUsage);
    }

    return { deltas: makeDeltas(), usage: usagePromise, id: idPromise, abandonedIds: abandonedPromise };
  }
}
