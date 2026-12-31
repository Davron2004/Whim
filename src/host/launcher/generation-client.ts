/**
 * generation-client — a small, injectable client for the two device→server endpoints
 * (prompt-flow-ux D2): `POST /v1/rewrite` (canned JSON) and `POST /v1/generate` (SSE over a
 * POST `fetch` response body — no `EventSource`, since POST+body isn't representable in it,
 * per `contract/src/index.ts`'s transport notes).
 *
 * `generateApp` parses the same `event:`/`data:`/`id:`/blank-line SSE framing the server writes
 * (`server/src/sse.ts`) directly off the `Response.body` reader, incrementally — frames are
 * yielded as they arrive, not buffered to stream completion. Every frame, and every unary body, is
 * decoded in two phases (beta-1 D16, `wire-compat.ts`): its envelope first, then — only for a type
 * this build knows at its protocol level — its full shape (hand-rolled structural guards below,
 * mirroring `@whim/contract`'s zod schemas field-for-field — see the guards' doc comment for why).
 * A frame whose fallback is `skip` is dropped; one whose fallback is `fail` or `update` raises
 * `GenerationClientError{kind:'fallback'}`. A frame that fails to parse as JSON, is no envelope, or
 * is a known event failing its shape raises `GenerationClientError{kind:'stream_parse'}` rather
 * than silently passing bad data to the UI.
 * Keepalive comment lines (`: ...`) are recognized and skipped, never treated as malformed
 * frames and never surfaced: a keepalive is liveness, not progress (beta-2-spec-fixes D2). Its
 * bytes have already done their one job by the time it is parsed — disarming the connect window
 * like any first chunk — and it must never reset the Making page's progress clock.
 *
 * `fetchImpl` defaults to global `fetch` and is injectable so `launcher:test` can supply canned
 * `Response` objects with no real HTTP server. `POST /v1/generate`'s stream additionally has its
 * own `streamTransport` injection point (see `ClientOptions` in `transport-shared.ts`) — a
 * module-level runtime capability determination picks the `fetch`-based path or the XHR-based one
 * (`xhr-transport.ts`) by default, since not every `fetch` implementation streams a response
 * body (design "fix-generate-stream-transport" D1).
 */

import type {
  Clarification,
  ClarifyQuestion,
  ClarifyRequest,
  ClarifyResponse,
  Diagnostic,
  FailureCause,
  GenerateRequest,
  GenerationEvent,
  PlanRow,
  ReportRequest,
  ReportResponse,
  RewriteRequest,
  RewriteResponse,
  RunSummary,
  SummaryKind,
  SummaryMark,
  Usage,
  WireAppRecord,
} from '@whim/contract';

import { log } from '../logging';
import { CHANNELS } from '../logging/channels';
import { messageOf } from '../logging/message-of';
import { openXhrGenerateStream } from './xhr-transport';
import {
  CONNECT_TIMEOUT_HINT,
  GenerationClientError,
  connectTimeoutOf,
  consentedClientOptions,
  fallbackError,
  httpErrorFrom,
  isNonEmptyString,
  isRecord,
  logMappedError,
  requestHeaders,
  requestIdOf,
} from './transport-shared';
import { gateMessage } from './wire-compat';
import type { ClientOptions, ConsentedClientOptions } from './transport-shared';

/** Re-exported for callers that historically imported these from this module (`LauncherRoot.tsx`,
 *  the acceptance suites) — the canonical definitions now live in `transport-shared.ts`, shared
 *  with `xhr-transport.ts` without either transport module importing the other. */
export { GenerationClientError, consentedClientOptions };
export type { ClientOptions, ConsentedClientOptions };

/** A unary call's parsed response plus the `x-whim-request-id` it came with (request-envelope D6).
 *  The key is present only when the response carried the header. */
export type WithRequestId<T> = T & { readonly requestId?: string };

function withRequestId<T extends object>(body: T, response: Response): WithRequestId<T> {
  const requestId = requestIdOf(response.headers);
  return requestId === undefined ? body : { ...body, requestId };
}

/**
 * Hand-rolled structural guards standing in for `@whim/contract`'s zod schemas
 * (`DeviceIdError`/`RewriteResponse`/`GenerationEvent`.`safeParse`). `@whim/contract` is a
 * TYPE-ONLY import at the top of this file — importing the zod schema VALUES here would pull
 * zod into the Metro bundle graph, and zod's dist uses `export * from` namespace syntax that RN's
 * babel config doesn't transform (`guard:metro`). These guards mirror each schema's shape
 * field-for-field; keep them in sync by hand if `contract/src/index.ts` changes. Two deliberate
 * differences: they judge a message after `withoutNullOptionals`, so `null` on an optional field
 * passes as absent where the zod schema would refuse it; and a result's `summary` and a rewrite's
 * `plan` and `name` are judged apart (`withoutMalformedOptional`), so a malformed one is dropped where the zod
 * schema would refuse the whole message.
 */
function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalNumber(value: unknown): boolean {
  return value === undefined || typeof value === 'number';
}

/** The keys a message of type `T` may leave out. */
type OptionalKey<T> = { [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? K : never }[keyof T];

/** A message's optional fields, as a set: exactly the contract's optional keys, so a field the
 *  contract makes optional fails the typecheck until it is listed, and a required one can't be. */
type OptionalFields<T> = { readonly [K in OptionalKey<T>]: true };

/**
 * `null` on an OPTIONAL field reads as the field left out (beta-1 D16 layer 1): this build is the
 * oldest reader every later server must serve, and "none" written as `null` is a likely shape for
 * one. `value` without each field in `optional` that holds `null`; a non-record is returned as it
 * is. Runs before the guards, so a REQUIRED field holding `null` is still there for its guard to
 * refuse. Unknown fields are kept, as the tolerant reader keeps them.
 */
function withoutNullOptionals<T>(value: T, optional: Readonly<Record<string, true>>): T {
  if (!isRecord(value) || !Object.keys(optional).some((key) => value[key] === null)) return value;
  const isOptional = (key: string): boolean => Object.hasOwn(optional, key);
  return Object.fromEntries(Object.entries(value).filter(([key, field]) => field !== null || !isOptional(key))) as T;
}

const DIAGNOSTIC_OPTIONAL: OptionalFields<Diagnostic> = { severity: true, message: true, symbol: true, line: true };
const APP_RECORD_OPTIONAL: OptionalFields<WireAppRecord> = { sourceMap: true };
const REWRITE_OPTIONAL: OptionalFields<RewriteResponse> = { name: true, plan: true, compat: true };
const REPORT_OPTIONAL: OptionalFields<ReportResponse> = { compat: true };
const CLARIFY_OPTIONAL: OptionalFields<ClarifyResponse> = { limit: true, compat: true };
const QUESTION_OPTIONAL: OptionalFields<WireClarifyQuestion> = { select: true, other: true };

/** Each event arm's optional fields. A mapped type over the contract's `type` union, like
 *  `EVENT_GUARDS`: an arm added to the contract fails the typecheck until it is listed here. */
const EVENT_OPTIONAL: { readonly [K in GenerationEvent['type']]: OptionalFields<Extract<GenerationEvent, { type: K }>> } = {
  stage: { attempt: true, compat: true },
  token: { compat: true },
  thinking: { compat: true },
  diagnostic: { compat: true },
  usage: { compat: true },
  queued: { compat: true },
  restart: { compat: true },
  result: { summary: true, compat: true },
  failure: { cause: true, compat: true },
};

/** A clarify body with `null` read as absent on its optional fields and on its questions'. */
function clarifyWithoutNullOptionals(value: unknown): unknown {
  const body = withoutNullOptionals(value, CLARIFY_OPTIONAL);
  if (!isRecord(body) || !Array.isArray(body.questions)) return body;
  return { ...body, questions: body.questions.map((question: unknown) => withoutNullOptionals(question, QUESTION_OPTIONAL)) };
}

/** A frame of a known type with `null` read as absent on its optional fields and on those of the
 *  records it carries: a `Diagnostic` (one, or a failure's list) and a result's `WireAppRecord`. */
function eventWithoutNullOptionals(type: GenerationEvent['type'], frame: Record<string, unknown>): Record<string, unknown> {
  const event = withoutNullOptionals(frame, EVENT_OPTIONAL[type]);
  switch (type) {
    case 'diagnostic':
      return { ...event, diagnostic: withoutNullOptionals(event.diagnostic, DIAGNOSTIC_OPTIONAL) };
    case 'failure':
      return Array.isArray(event.diagnostics)
        ? { ...event, diagnostics: event.diagnostics.map((diagnostic: unknown) => withoutNullOptionals(diagnostic, DIAGNOSTIC_OPTIONAL)) }
        : event;
    case 'result':
      return { ...event, app: withoutNullOptionals(event.app, APP_RECORD_OPTIONAL) };
    default:
      return event;
  }
}

/**
 * `message` without its optional `field` when that field holds a value `isReadable` refuses: a
 * result's `summary` and a rewrite's `plan` and `name` are extras on the message they ride on, so a malformed
 * one reads as left out (beta-1 D16 layer 1) rather than failing the message or reaching a screen.
 * The drop is recorded at warn on the generation channel by route and field name only, never the
 * value. Runs after the message's own guard, so only a message that is otherwise used records one.
 */
function withoutMalformedOptional<T extends Record<string, unknown>>(
  message: T,
  field: string,
  isReadable: (value: unknown) => boolean,
  route: string,
): T {
  if (message[field] === undefined || isReadable(message[field])) return message;
  log.warn(CHANNELS.gen, 'malformed optional field dropped', { route, field });
  return Object.fromEntries(Object.entries(message).filter(([key]) => key !== field)) as T;
}

/** The contract's `FailureCause` values, as a set: a cause added there fails the typecheck until it
 *  is listed here. A `failure` carrying any other value is read as one with no cause. */
const FAILURE_CAUSES: Readonly<Record<FailureCause, true>> = { provider_unavailable: true };

function isFailureCause(value: unknown): value is FailureCause {
  return typeof value === 'string' && Object.hasOwn(FAILURE_CAUSES, value);
}

/** The contract's `SummaryKind` values, as a set: a kind added there fails the typecheck until it
 *  is listed here. */
const SUMMARY_KINDS: Readonly<Record<SummaryKind, true>> = { Start: true, Added: true, Changed: true, Removed: true, Look: true, Fixed: true };

function isSummaryMark(value: unknown): value is SummaryMark {
  return isRecord(value) && (value.cls === 'chg' || value.cls === 'hedge') && Number.isInteger(value.start) && Number.isInteger(value.end);
}

/** The contract's `RunSummary`, field for field. */
function isRunSummary(value: unknown): value is RunSummary {
  return (
    isRecord(value) &&
    typeof value.text === 'string' &&
    typeof value.kind === 'string' &&
    Object.hasOwn(SUMMARY_KINDS, value.kind) &&
    Array.isArray(value.touched) &&
    value.touched.every((area) => typeof area === 'string') &&
    Array.isArray(value.marks) &&
    value.marks.every(isSummaryMark)
  );
}

/** The contract's `RewriteResponse.plan`: a list of `PlanRow`s. A row's `leftOut` is not judged here: anything but
 *  `true` marks nothing (`prompt-flow.ts#planRowsFrom`), and must not cost the plan. */
function isPlan(value: unknown): value is PlanRow[] {
  return Array.isArray(value) && value.every((row) => isRecord(row) && typeof row.label === 'string' && typeof row.text === 'string');
}

/** Its `plan` and `name` are judged apart: a malformed one is dropped, never the reply. */
function isRewriteResponse(value: unknown): value is RewriteResponse {
  return isRecord(value) && typeof value.rewrittenPrompt === 'string';
}

function isReportResponse(value: unknown): value is ReportResponse {
  return isRecord(value) && isNonEmptyString(value.reportId);
}

/** A clarify question as it may arrive: a server from before answer modes (beta-1 D18) sends no
 *  `select` and no `other`. */
type WireClarifyQuestion = Omit<ClarifyQuestion, 'select' | 'other'> & Partial<Pick<ClarifyQuestion, 'select' | 'other'>>;
type WireClarifyResponse = Omit<ClarifyResponse, 'questions'> & { questions: WireClarifyQuestion[] };

/** A missing `select` or `other` is read as the server's own default (tolerant reader, beta-1 D16
 *  layer 1), so an older server's questions still work; a `null` one is missing by the time this
 *  runs (`withoutNullOptionals`), and a present value of the wrong kind still fails the guard. */
function isClarifyQuestion(value: unknown): value is WireClarifyQuestion {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.question === 'string' &&
    Array.isArray(value.options) &&
    value.options.every((option) => typeof option === 'string') &&
    (value.select === undefined || value.select === 'one' || value.select === 'many') &&
    (value.other === undefined || typeof value.other === 'boolean')
  );
}

/** The question with the server's defaults for an answer mode it didn't send: one pick, no typed
 *  answer (`server/src/generation/plan-replies.ts#readClarifyReply`). */
function withAnswerModeDefaults(question: WireClarifyQuestion): ClarifyQuestion {
  return { ...question, select: question.select ?? 'one', other: question.other ?? false };
}

function isClarifyLimit(value: unknown): boolean {
  return isRecord(value) && isNonEmptyString(value.reason) && isNonEmptyString(value.alternative);
}

/** A `limit` answers with no questions, so a response carrying both is malformed. */
function isClarifyResponse(value: unknown): value is WireClarifyResponse {
  return (
    isRecord(value) &&
    Array.isArray(value.questions) &&
    value.questions.every(isClarifyQuestion) &&
    (value.limit === undefined || (isClarifyLimit(value.limit) && value.questions.length === 0))
  );
}

function isDiagnostic(value: unknown): value is Diagnostic {
  return (
    isRecord(value) &&
    typeof value.kind === 'string' &&
    (value.severity === undefined || value.severity === 'error' || value.severity === 'warning') &&
    isOptionalString(value.message) &&
    isOptionalString(value.symbol) &&
    isOptionalNumber(value.line) &&
    isNonEmptyString(value.hint)
  );
}

function isUsage(value: unknown): value is Usage {
  return (
    isRecord(value) &&
    Number.isInteger(value.promptTokens) &&
    Number.isInteger(value.completionTokens) &&
    Number.isInteger(value.totalTokens)
  );
}

// This is a contract assertion, not a re-parse — `__WHIM_APP_MODULE__` is the loader's runtime
// binding contract.
function isRunnableBundle(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.includes('__WHIM_APP_MODULE__');
}

function isWireAppRecord(value: unknown): value is WireAppRecord {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.source === 'string' &&
    isRunnableBundle(value.bundle) &&
    isOptionalString(value.sourceMap) &&
    isRecord(value.manifest) &&
    isRecord(value.schema)
  );
}

/** One structural guard per `GenerationEvent` arm, matching `contract/src/index.ts`'s zod union
 *  field-for-field. A mapped type over the contract's `type` union: an arm added to the contract
 *  without a guard here fails the typecheck. Its keys are the event types this build knows. */
const EVENT_GUARDS: { readonly [K in GenerationEvent['type']]: (value: Record<string, unknown>) => boolean } = {
  stage: (value) =>
    (value.stage === 'plan' ||
      value.stage === 'generate' ||
      value.stage === 'check' ||
      value.stage === 'run' ||
      value.stage === 'repair') &&
    (value.status === 'start' || value.status === 'done') &&
    isOptionalNumber(value.attempt),
  token: (value) => typeof value.text === 'string',
  thinking: (value) => typeof value.chars === 'number' && Number.isInteger(value.chars) && value.chars > 0,
  diagnostic: (value) => isDiagnostic(value.diagnostic),
  usage: (value) => isUsage(value.usage),
  queued: (value) => typeof value.position === 'number' && Number.isInteger(value.position) && value.position >= 1,
  restart: () => true,
  // Its `summary` is judged apart: a malformed one is dropped, never the result.
  result: (value) => isWireAppRecord(value.app),
  failure: (value) =>
    typeof value.reason === 'string' &&
    typeof value.attempts === 'number' &&
    Array.isArray(value.diagnostics) &&
    value.diagnostics.every(isDiagnostic),
};

function isKnownEventType(type: string): type is GenerationEvent['type'] {
  return Object.hasOwn(EVENT_GUARDS, type);
}

/** A frame of a known type as this build reads it (`null` on an optional field read as absent, a
 *  result's malformed `summary` and a failure's unknown `cause` dropped), or `undefined` when it fails its arm's guard. */
function knownEventOf(type: GenerationEvent['type'], frame: Record<string, unknown>): GenerationEvent | undefined {
  const event = eventWithoutNullOptionals(type, frame);
  if (!EVENT_GUARDS[type](event)) return undefined;
  if (type === 'result') return withoutMalformedOptional(event, 'summary', isRunSummary, '/v1/generate') as GenerationEvent;
  if (type === 'failure') return withoutMalformedOptional(event, 'cause', isFailureCause, '/v1/generate') as GenerationEvent;
  return event as GenerationEvent;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/** Phase one for a unary success body (beta-1 D16): the route's body is always a known message,
 *  so only a `compat.min` above this build's level applies a fallback. `skip` still reads the body
 *  with this build's own guard; `fail` and `update` end the call here with
 *  `GenerationClientError{kind:'fallback'}`. */
function gateUnaryBody(bodyJson: unknown, response: Response, path: string, baseUrl: string): void {
  if (!isRecord(bodyJson)) return;
  const gate = gateMessage(bodyJson, true);
  if (gate.kind === 'decode' || gate.fallback.kind === 'skip') return;
  const requestId = requestIdOf(response.headers);
  logMappedError(path, baseUrl, 'fallback', { status: response.status, message: gate.fallback.kind, requestId });
  throw fallbackError(gate.fallback, { status: response.status, requestId });
}

/**
 * `POST /v1/clarify` — the pre-stream exchange, fast and unary, plain JSON, never SSE. Zero
 * questions is a SUCCESS meaning "nothing needs clarifying" (the common case), so callers get an
 * empty list rather than an error. A `502` (`clarify_not_configured`/`model_failure`) surfaces as
 * `GenerationClientError{kind:'http', status:502}`, which the flow treats as "skip to the plan
 * step" rather than a dead end (`prompt-flow.ts#isClarifySkip`).
 *
 * `app` is the SAME display-name context `rewritePrompt` carries (`generation-request.ts
 * #buildRewriteAppContext`, shared by `RewriteRequest.app` and `ClarifyRequest.app`): its presence
 * tells the clarifier this exchange is about a CHANGE to an app the user already has, so it can
 * ask about the change instead of re-deriving what the app already is. Omitted entirely when
 * absent — no `app` key is what tells the server this is a new app. */
export async function clarifyPrompt(
  opts: ConsentedClientOptions,
  prompt: string,
  app?: ClarifyRequest['app'],
  signal?: AbortSignal,
): Promise<WithRequestId<ClarifyResponse>> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const headers = requestHeaders(opts, '/v1/clarify');
  let response: Response;
  try {
    response = await fetchImpl(`${opts.baseUrl}/v1/clarify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt, ...(app ? { app } : {}) } satisfies ClarifyRequest),
      signal,
    });
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    logMappedError('/v1/clarify', opts.baseUrl, 'network', { message: messageOf(err) });
    throw new GenerationClientError('network', { hint: messageOf(err) });
  }

  if (!response.ok) {
    throw await httpErrorFrom(response, '/v1/clarify', opts.baseUrl);
  }

  const bodyJson: unknown = await response.json().catch(() => null);
  gateUnaryBody(bodyJson, response, '/v1/clarify', opts.baseUrl);
  const reply = clarifyWithoutNullOptionals(bodyJson);
  if (!isClarifyResponse(reply)) {
    throw new GenerationClientError('http', { status: response.status, hint: 'Unexpected clarify response shape' });
  }
  return withRequestId({ ...reply, questions: reply.questions.map(withAnswerModeDefaults) }, response);
}

/** `POST /v1/rewrite` — fast and unary, plain JSON, no stream. `clarifications` carries the
 *  clarify exchange's answers so the rewrite (and the plan rows it returns) reflect them; an empty
 *  list is sent as no field at all, since absent and empty mean the same thing on the wire.
 *
 *  `app` is the display-name context of the app a re-prompt is CHANGING, built by
 *  `generation-request.ts#buildRewriteAppContext` — this client only carries it. Omitted entirely
 *  when absent: no `app` key is what tells the server this is a new app. */
export async function rewritePrompt(
  opts: ConsentedClientOptions,
  prompt: string,
  clarifications: readonly Clarification[] = [],
  app?: RewriteRequest['app'],
  signal?: AbortSignal,
): Promise<WithRequestId<RewriteResponse>> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const headers = requestHeaders(opts, '/v1/rewrite');
  let response: Response;
  try {
    response = await fetchImpl(`${opts.baseUrl}/v1/rewrite`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt,
        ...(clarifications.length > 0 ? { clarifications: [...clarifications] } : {}),
        ...(app ? { app } : {}),
      } satisfies RewriteRequest),
      signal,
    });
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    logMappedError('/v1/rewrite', opts.baseUrl, 'network', { message: messageOf(err) });
    throw new GenerationClientError('network', { hint: messageOf(err) });
  }

  if (!response.ok) {
    throw await httpErrorFrom(response, '/v1/rewrite', opts.baseUrl);
  }

  const bodyJson: unknown = await response.json().catch(() => null);
  gateUnaryBody(bodyJson, response, '/v1/rewrite', opts.baseUrl);
  const reply = withoutNullOptionals(bodyJson, REWRITE_OPTIONAL);
  if (!isRewriteResponse(reply)) {
    throw new GenerationClientError('http', { status: response.status, hint: 'Unexpected rewrite response shape' });
  }
  const planned = withoutMalformedOptional(reply, 'plan', isPlan, '/v1/rewrite');
  return withRequestId(withoutMalformedOptional(planned, 'name', isOptionalString, '/v1/rewrite'), response);
}

/** `POST /v1/report` (design D14) — the ONE call that does NOT require AI-data consent (design
 *  D3, spec ai-data-consent "A report is the only exception"): it takes plain `ClientOptions`,
 *  not `ConsentedClientOptions`. Resolves the server's `reportId` on `202`; a non-2xx response
 *  throws through the shared `httpErrorFrom`, so a `payload_too_large` (or any other) refusal
 *  carries the same `code`/`retryAfterSeconds` fields every other request's errors do; a thrown
 *  fetch failure raises `GenerationClientError{kind:'network'}`, matching `clarifyPrompt`. */
export async function sendReport(
  opts: ClientOptions,
  body: ReportRequest,
  signal?: AbortSignal,
): Promise<WithRequestId<ReportResponse>> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const headers = requestHeaders(opts, '/v1/report');
  let response: Response;
  try {
    response = await fetchImpl(`${opts.baseUrl}/v1/report`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    logMappedError('/v1/report', opts.baseUrl, 'network', { message: messageOf(err) });
    throw new GenerationClientError('network', { hint: messageOf(err) });
  }

  if (!response.ok) {
    throw await httpErrorFrom(response, '/v1/report', opts.baseUrl);
  }

  const bodyJson: unknown = await response.json().catch(() => null);
  gateUnaryBody(bodyJson, response, '/v1/report', opts.baseUrl);
  const reply = withoutNullOptionals(bodyJson, REPORT_OPTIONAL);
  if (!isReportResponse(reply)) {
    throw new GenerationClientError('http', { status: response.status, hint: 'Unexpected report response shape' });
  }
  return withRequestId(reply, response);
}

/** One parsed SSE block: a validated event, the server's keepalive comment (`: keepalive\n\n`,
 *  liveness, never a `GenerationEvent`), a truly empty block (an incidental extra blank line), or
 *  `skipped`: a frame this build cannot use whose fallback is `skip`. */
type SseBlockResult = { kind: 'event'; event: GenerationEvent } | { kind: 'keepalive' } | { kind: 'empty' } | { kind: 'skipped' };

/** Parse one SSE block (the text between blank-line separators, `\n\n`-delimited) in the two
 *  phases of beta-1 D16: the envelope (`type` plus `compat`), then — for a type this build knows at
 *  its level — the event's full shape. Raises `GenerationClientError{kind:'fallback'}` for a frame
 *  whose fallback ends the flow, and `GenerationClientError{kind:'stream_parse'}` for anything that
 *  looks like a real frame but fails to parse. */
function parseSseBlock(block: string): SseBlockResult {
  const lines = block.split('\n').filter((l) => l.length > 0);
  if (lines.length === 0) {
    return { kind: 'empty' };
  }
  if (lines.every((l) => l.startsWith(':'))) {
    return { kind: 'keepalive' };
  }

  const dataLine = lines.find((l) => l.startsWith('data: '));
  if (dataLine === undefined) {
    throw new GenerationClientError('stream_parse', { hint: 'SSE frame missing a data: field' });
  }

  let dataJson: unknown;
  try {
    dataJson = JSON.parse(dataLine.slice('data: '.length));
  } catch {
    throw new GenerationClientError('stream_parse', { hint: 'SSE frame data is not valid JSON' });
  }

  if (!isRecord(dataJson) || typeof dataJson.type !== 'string') {
    throw new GenerationClientError('stream_parse', { hint: 'SSE frame data is not an event envelope' });
  }
  const { type } = dataJson;
  const gate = gateMessage(dataJson, isKnownEventType(type));
  if (gate.kind === 'fallback') {
    if (gate.fallback.kind === 'skip') return { kind: 'skipped' };
    throw fallbackError(gate.fallback);
  }
  // Phase two. `gateMessage` only lets a known type through, so the type test never fails here;
  // it narrows `type` for the guard lookup.
  const event = isKnownEventType(type) ? knownEventOf(type, dataJson) : undefined;
  if (event === undefined) {
    throw new GenerationClientError('stream_parse', { hint: 'SSE frame did not match GenerationEvent' });
  }
  return { kind: 'event', event };
}

function connectTimeoutError(opts: ClientOptions): GenerationClientError {
  logMappedError('/v1/generate', opts.baseUrl, 'network', { message: CONNECT_TIMEOUT_HINT });
  return new GenerationClientError('network', { hint: CONNECT_TIMEOUT_HINT });
}

/**
 * Open the `POST /v1/generate` SSE stream over `fetch` and return its body reader, or
 * `'aborted'` if `signal` fired before/during the request. Every other failure throws
 * `GenerationClientError`. Only reachable when the runtime capability determination below has
 * decided this runtime's `fetch` actually streams (or a caller injects it directly via
 * `ClientOptions.streamTransport`).
 *
 * Bounded by the connect / first-event window (design "flow-wait-hygiene" D2): a timer armed
 * before the request aborts it through the SAME `AbortController` that relays the caller's
 * `signal`, so one abort path serves both — but a timer-triggered abort sets `timedOut` first and
 * is therefore classified `GenerationClientError{kind:'network'}` rather than silently ending the
 * iteration the way a user cancel does. The window covers request start → the first `read()`
 * outcome only; the returned reader disarms it there, so a long generation that has begun
 * emitting is NEVER timed out. The timer is cleared on every exit path (abort, HTTP error,
 * transport error, first chunk, stream end) — a live `setTimeout` outliving its request is a
 * leak class.
 */
async function openFetchGenerateStream(
  opts: ClientOptions,
  request: GenerateRequest,
  signal: AbortSignal | undefined,
): Promise<ResponseBodyReader | 'aborted'> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  // Built before the window is armed: a request that cannot be built leaves no timer behind.
  const headers = requestHeaders(opts, '/v1/generate');
  const controller = new AbortController();
  let timedOut = false;

  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    timer = undefined;
    timedOut = true;
    controller.abort();
  }, connectTimeoutOf(opts));

  function disarm(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }
  const onCallerAbort = (): void => {
    disarm();
    controller.abort();
  };
  function cleanup(): void {
    disarm();
    signal?.removeEventListener('abort', onCallerAbort);
  }

  if (signal?.aborted) {
    cleanup();
    return 'aborted';
  }
  signal?.addEventListener('abort', onCallerAbort, { once: true });

  let response: Response;
  try {
    response = await fetchImpl(`${opts.baseUrl}/v1/generate`, {
      method: 'POST',
      headers,
      body: JSON.stringify(request satisfies GenerateRequest),
      signal: controller.signal,
    });
  } catch (err) {
    cleanup();
    if (timedOut) {
      throw connectTimeoutError(opts);
    }
    if (isAbortError(err)) {
      return 'aborted';
    }
    logMappedError('/v1/generate', opts.baseUrl, 'network', { message: messageOf(err) });
    throw new GenerationClientError('network', { hint: messageOf(err) });
  }

  if (!response.ok) {
    cleanup();
    throw await httpErrorFrom(response, '/v1/generate', opts.baseUrl);
  }
  if (!response.body) {
    cleanup();
    throw new GenerationClientError('network', { hint: 'Response has no body' });
  }

  const inner = response.body.getReader();
  return {
    requestId: requestIdOf(response.headers),
    cancel() {
      cleanup();
      controller.abort();
    },
    async read() {
      try {
        const chunk = await inner.read();
        disarm(); // first byte observed — no further timeout applies for the stream's lifetime
        if (chunk.done) {
          cleanup();
        }
        return chunk;
      } catch (err) {
        cleanup();
        if (timedOut) {
          throw connectTimeoutError(opts);
        }
        throw err;
      }
    },
  };
}

/**
 * Runtime capability determination (design D1): does this runtime's `fetch` actually produce a
 * `Response` that streams its body? Evaluated exactly ONCE, at module load, as a static
 * feature-detection on `Response.prototype` — never by inspecting a `Response` INSTANCE after a
 * request has been issued. A post-hoc check (`await fetch(...)`; retry over XHR if
 * `response.body` is missing) is unviable, not merely inelegant: RN's `whatwg-fetch` polyfill
 * settles its promise only in `xhr.onload`, by which point the server has already run the full
 * generation pipeline to completion, so that fallback would issue a SECOND `POST /v1/generate`
 * on every single generation, doubling LLM spend/latency and double-counting against
 * `usage-store` (design D1).
 *
 * `whatwg-fetch`'s `Body` mixin (applied to `Response.prototype`, see `transport-shared.ts`'s
 * `declare global` augmentation of `Body`) never defines a `body` accessor; a standards-compliant
 * native `fetch` (Node's, in particular) does. This is a fixed property of the runtime's `fetch`
 * implementation — not of any particular request or any particular OS — so it is knowable
 * before any request is issued, correctly lands Node (`launcher:test`, real streaming `fetch`)
 * and React Native (non-streaming `fetch`) on their respective default paths, and needs no
 * `Platform.OS` branch (design D1: no such branch, or `.native.ts`/`.android.ts` suffix file,
 * exists anywhere in `src/host`).
 *
 * Guarded against a `Response` whose `.prototype` is itself `undefined` (e.g. a runtime that
 * defines `Response` as a plain factory function rather than a constructor) — not reachable in
 * either real target runtime today, but this determination runs at module load, the worst
 * possible place for a throw.
 */
const fetchCanStream = typeof Response !== 'undefined' && Response.prototype !== undefined && 'body' in Response.prototype;

/** Open the `POST /v1/generate` stream via the caller-injected `streamTransport` when present,
 *  otherwise via the runtime capability determination's chosen default: the `fetch`-based path
 *  when this runtime's `fetch` can stream, the XHR transport (`xhr-transport.ts`) otherwise.
 *  `readNext`/`generateApp`/`parseSseBlock` below consume whichever `ResponseBodyReader` comes
 *  back identically — they never know which transport produced it. */
export async function openGenerateStream(
  opts: ClientOptions,
  request: GenerateRequest,
  signal: AbortSignal | undefined,
  canStream: boolean = fetchCanStream,
): Promise<ResponseBodyReader | 'aborted'> {
  const builtIn = canStream ? openFetchGenerateStream : openXhrGenerateStream;
  const transport = opts.streamTransport ?? builtIn;
  // Once per stream open: on RN `fetch` is whatwg-fetch over XHR, so the server cannot tell the two
  // paths apart and a silent switch to `fetch` (a newer RN's `Response.prototype` gaining `body`)
  // would otherwise be invisible. `info` is emitted in a release build: the seam's default
  // threshold is `debug` and it mirrors to the console, which is logcat's `ReactNativeJS`.
  let chosen = canStream ? 'fetch' : 'xhr';
  if (opts.streamTransport) {
    chosen = 'injected';
  }
  log.info(CHANNELS.gen, 'generate stream transport', { transport: chosen, fetchCanStream: canStream });
  return transport(opts, request, signal);
}

type ReadOutcome = { done: boolean; value?: Uint8Array } | 'aborted';

/** One `reader.read()`, translating an abort into `'aborted'` and any other failure into
 *  `GenerationClientError{kind:'network'}` — except one the transport ALREADY classified, which
 *  passes through untouched: re-wrapping it would keep the kind but bury its hint (the post-open
 *  connect timeout's `CONNECT_TIMEOUT_HINT`) inside a nested message. */
async function readNext(reader: ResponseBodyReader): Promise<ReadOutcome> {
  try {
    return await reader.read();
  } catch (err) {
    if (isAbortError(err)) {
      return 'aborted';
    }
    if (err instanceof GenerationClientError) {
      throw err;
    }
    throw new GenerationClientError('network', { hint: messageOf(err) });
  }
}

/** The events in a run of complete blocks. A keepalive, an empty block and a skipped frame yield
 *  nothing: only a `GenerationEvent` is progress (beta-2-spec-fixes D2), and no client-local event
 *  type is ever added to the union. Every block handed here is one the caller has already decided
 *  is COMPLETE, so each is parsed exactly once over the life of the stream. */
function* framesIn(blocks: string[]): Generator<GenerationEvent> {
  for (const block of blocks) {
    const result = parseSseBlock(block);
    if (result.kind === 'event') {
      yield result.event;
    }
  }
}

/** `\n`. An SSE block separator is two of these, and — UTF-8 being self-synchronizing — this byte
 *  can never occur INSIDE a multi-byte sequence, which is what makes "decode everything up to a
 *  separator" safe to do with a non-streaming decoder. */
const LF = 0x0a;

/** The two bytes of the `\n\n` block separator. */
const SEPARATOR_LENGTH = 2;

/** The index of the LAST `\n\n` in `bytes` at or after `from`, or `-1` when there is none.
 *
 *  Searching BACKWARDS from the end is what makes the common case cheap: a read that completed at
 *  least one frame stops on its first comparison. `from` bounds the other case — it is set by the
 *  caller to just before the bytes this read added, so a read that completed no frame scans only
 *  its own new bytes and never the whole buffer again. */
function lastBlockSeparator(bytes: Uint8Array, from: number): number {
  for (let i = bytes.length - SEPARATOR_LENGTH; i >= from; i--) {
    if (bytes[i] === LF && bytes[i + 1] === LF) {
      return i;
    }
  }
  return -1;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * `POST /v1/generate` — streams `GenerationEvent`s off the SSE response body as they arrive.
 *
 * An aborted stream (via `signal`) ends the iteration silently — no terminal event, no throw.
 * Any other stream failure (network error mid-read) raises `GenerationClientError{kind:'network'}`.
 * Whatever ends the stream on the client's side also aborts its request (`streamEvents`).
 *
 * Hermes ships a TextDecoder polyfill whose streaming-decode option is unverified (this
 * project's own ambient TextDecoder type — `src/host/version-store/env.d.ts` — declares only the
 * single-argument, non-streaming `decode(input)` form). To stay correct across multi-byte UTF-8
 * characters split at a chunk boundary, this buffers RAW BYTES across reads and decodes with the
 * single-argument form only.
 *
 * EACH BYTE IS DECODED, SPLIT AND PARSED EXACTLY ONCE, and that is a performance CONTRACT, not an
 * incidental property. The buffer holds only the tail after the last completed block; a read
 * decodes just the blocks that read completed. Re-decoding the whole accumulated body on every
 * read instead costs O(reads x body) — with a reasoning model's `thinking` deltas that is
 * thousands of reads over a body of hundreds of KB, and the device's TextDecoder is the pure-JS
 * `text-encoding-polyfill` (Hermes ships none), so the JS thread stops answering for minutes:
 * the clock freezes, the steps stop advancing, taps do nothing. Regression-pinned by
 * `xhr-transport.suite.ts` ("a thinking-heavy stream is consumed in linear time").
 *
 * Decoding only up to a separator is what keeps the non-streaming decode correct: `\n` never
 * appears inside a multi-byte UTF-8 sequence, so a block boundary is always a character boundary,
 * and any partial character stays in the byte buffer until the block it belongs to is complete.
 *
 * The returned stream also carries the response's `x-whim-request-id` (request-envelope D6) once
 * it has opened — see `GenerationStream`. A refused open carries it on the thrown error instead.
 */
export function generateApp(
  opts: ConsentedClientOptions,
  request: GenerateRequest,
  signal?: AbortSignal,
): GenerationStream {
  const opened: { requestId?: string } = {};
  const stream = streamEvents(opts, request, signal, opened);
  Object.defineProperty(stream, 'requestId', { get: () => opened.requestId, enumerable: true });
  return stream as GenerationStream;
}

/** What `generateApp` returns: its events, plus the `x-whim-request-id` the stream's response
 *  carried — set once the stream has opened (by the time the first `next()` settles), absent
 *  before that and when the response had none. */
export type GenerationStream = AsyncGenerator<GenerationEvent, void, undefined> & { readonly requestId?: string };

/** `generateApp`'s event loop; records the opened stream's request id on `opened`.
 *
 *  A stream the client ends — a fallback that ends the flow, a frame that fails to parse, a read
 *  that fails, or a consumer that stops iterating — is cancelled here, on every one of those paths,
 *  so the transport aborts the request. Otherwise the server would build on for nobody: holding the
 *  slot, spending, recording a delivery, and refusing the device's retry `device_busy`. A stream
 *  the server ended, or the caller's signal aborted, has nothing left to cancel. */
async function* streamEvents(
  opts: ConsentedClientOptions,
  request: GenerateRequest,
  signal: AbortSignal | undefined,
  opened: { requestId?: string },
): AsyncGenerator<GenerationEvent, void, undefined> {
  const reader = await openGenerateStream(opts, request, signal);
  if (reader === 'aborted') {
    return;
  }
  opened.requestId = reader.requestId;

  let ended = false;
  try {
    yield* eventsOn(reader);
    ended = true;
  } finally {
    if (!ended) reader.cancel();
  }
}

/** The events on an opened stream's SSE body, until the body ends or the caller's signal aborts
 *  it (see `generateApp` for why each byte is decoded exactly once). */
async function* eventsOn(reader: ResponseBodyReader): AsyncGenerator<GenerationEvent, void, undefined> {
  const decoder = new TextDecoder();
  // The bytes that have arrived and are NOT yet part of a completed block: at most one partial
  // frame, never the accumulated body.
  let pending: Uint8Array = new Uint8Array(0);
  // How far into `pending` the separator search has already looked. It trails the buffer's end by
  // one byte rather than sitting on it, because a `\n\n` whose two bytes arrive in different
  // reads must still be found.
  let searchedThrough = 0;

  while (true) {
    const chunk = await readNext(reader);
    if (chunk === 'aborted') {
      return;
    }
    if (chunk.value) {
      pending = concatBytes([pending, chunk.value]);
    }

    if (chunk.done) {
      // Nothing follows, so the trailing block (if any) is final too — the one case where a block
      // with no separator after it is still complete.
      if (pending.length > 0) {
        yield* framesIn(decoder.decode(pending).split('\n\n'));
      }
      break;
    }

    const separator = lastBlockSeparator(pending, searchedThrough);
    if (separator >= 0) {
      const completed = decoder.decode(pending.subarray(0, separator));
      // COPIED out, not a view: a `subarray` would keep the whole consumed buffer alive behind the
      // few bytes of the next partial frame.
      pending = concatBytes([pending.subarray(separator + SEPARATOR_LENGTH)]);
      searchedThrough = Math.max(0, pending.length - SEPARATOR_LENGTH + 1);
      yield* framesIn(completed.split('\n\n'));
    } else {
      searchedThrough = Math.max(0, pending.length - SEPARATOR_LENGTH + 1);
    }
  }
}
