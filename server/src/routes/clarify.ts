/**
 * POST /v1/clarify — the pre-stream clarify exchange (design D1, spec "Clarify endpoint").
 *
 * Unary by construction: prompt in, at most three questions out, or a `limit` instead when the
 * request's core needs something a mini-app cannot do (beta-1 D9). It is NOT a generation stage, it
 * opens no stream, and it holds no per-device state — the device carries the answers forward by
 * value inside the rewrite/generate request that follows. `GenerationEvent` is untouched.
 *
 * Zero questions is a first-class success (`200` with an empty list), never an error and never a
 * degraded mode: most prompts need nothing clarified. What is NOT dressed up as zero questions is
 * a broken model call: an honest `502`, mirroring `/v1/rewrite`, or `503 provider_unavailable`
 * when the provider failed upstream (#66, `../model-failure.ts`), or `429 server_busy` when the
 * provider account's in-flight budget stayed full for as long as the call could wait.
 *
 * Admission (design D6a/D8; specs/server-admission-control "Admission checks run in a fixed
 * order"): raw body cap, body validation, prompt byte cap, provider breaker, operator credit, drain state, the
 * global unary concurrency cap, the device's daily clarify allowance and the clarify+rewrite
 * global daily ceiling, then the content policy check — all before any model call.
 * `admitUnaryRequest` below is the ONE place that orders breaker → credit → slot → daily-unit → policy for
 * both `/v1/clarify` and `/v1/rewrite`, so the two routes cannot drift apart on ordering;
 * `routes/rewrite.ts` imports it from here rather than duplicating it (design D8 shares this exact
 * ordering across every unary route).
 */
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ClarifyRequest, ClarifyResponse, type ApiError, type ClarifyLimit, type Usage } from '@whim/contract';
import { isCreditExhaustedError, isInFlightBudgetError, type ModelClient, type ModelRoster } from '../generation/model';
import type { FailureReason, UsageStore, RequestKind, RequestOutcome } from '../usage-store';
import type { ServerConfig } from '../config';
import type { SlotController, SlotHandle } from '../admission/slots';
import { creditAllows, creditCheckOptions, invalidateCreditCache, type CreditCheckOptions, type CreditTransport } from '../admission/credit';
import type { ProviderBreaker } from '../admission/provider-breaker';
import {
  breakerRefusal,
  budgetExhaustedRefusal,
  contentPolicyRefusal,
  dailyLimitRefusal,
  payloadTooLargeRefusal,
  providerUnavailableRefusal,
  serverBusyCeilingRefusal,
  serverBusyRefusal,
  slotRefusal,
  unavailablePolicyRefusal,
  type ServiceRefusal,
} from '../admission/refusals';
import { PolicyUnavailableError, policyMetering, type ContentPolicy, type PolicyMetering, type PolicyRoute } from '../policy';
import { modelFailureOf } from '../model-failure';
import { buildClarifyPolicyInput } from '../policy/input';
import {
  resolveRequestUsage,
  type CreditOwned,
  type ResolveBounds,
  type ResolveDeps,
  type UsageAndCostTransport,
  type ResolveTracker,
} from '../usage/resolve';
import { buildClarifyMessages } from '../generation/prompts';
import { parseJsonBlock } from '../generation/json-block';
import { log as serverLog, type ServerLogger } from '../logger';
import type { V1Env } from '../request-edge';
import type { RequestDeps } from '../request-deps';
import { consentPractice } from '../consent-practices';
import { STUB_LIMIT, STUB_LIMIT_MARKER } from '../stub-markers';

/** The kinds the ONE global unary daily ceiling (`ServerConfig.limitUnaryPerDay`) is counted
 *  across. Clarify and rewrite share it rather than getting a ceiling each, so the pair's total
 *  spend is bounded by one number an operator can reason about. */
const UNARY_KINDS: readonly RequestKind[] = ['clarify', 'rewrite'];

export const NOT_CONFIGURED: ApiError = {
  error: 'clarify_not_configured',
  hint: 'The server was started without a model client for /v1/clarify — set OPENROUTER_API_KEY and the model roster, or start it with WHIM_PIPELINE=stub.',
};

export const MODEL_FAILURE: ApiError = {
  error: 'model_failure',
  hint: 'The clarify model call failed. Try again in a moment.',
};

/** The prompt marker that makes the stub answer "nothing to ask" — the deterministic twin of the
 *  stub pipeline's `[[fail]]`, so the device's skip path is reachable without a model. */
const STUB_NO_QUESTIONS_MARKER = '[[noclarify]]';

/** The stub's canned questions: fixed, prompt-independent, and deliberately generic — this exists
 *  so LAN UI work can drive the clarify screen without spending tokens, not to be a clarifier.
 *  Between them they carry every answer mode (beta-1 D18): one pick, several picks, a typed answer. */
const STUB_QUESTIONS: ClarifyResponse = {
  questions: [
    { id: 'scope', question: 'How much should it hold?', options: ['Just today', 'A few weeks', 'Everything'], select: 'one', other: false },
    { id: 'entry', question: 'How do you add things?', options: ['Type it', 'Pick from a list'], select: 'many', other: false },
    { id: 'done', question: 'What happens when something is done?', options: ['It disappears', 'It stays, ticked'], select: 'one', other: true },
  ],
};

/** What the stub clarify answers for `prompt`: the `limit` for `[[limit]]` (`stub-markers.ts`),
 *  nothing to ask for `[[noclarify]]`, else the canned questions. */
function stubClarifyResponse(prompt: string): ClarifyResponse {
  if (prompt.includes(STUB_LIMIT_MARKER)) return STUB_LIMIT;
  return prompt.includes(STUB_NO_QUESTIONS_MARKER) ? { questions: [] } : STUB_QUESTIONS;
}

/** The longest `limit.reason` or `limit.alternative` clarify returns, in characters after trimming. */
const LIMIT_FIELD_MAX_CHARS = 200;

function limitField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= LIMIT_FIELD_MAX_CHARS ? trimmed : undefined;
}

/** A limit field's length after trimming, or `null` when it is not a string. */
function limitFieldLength(value: unknown): number | null {
  return typeof value === 'string' ? value.trim().length : null;
}

/** The model's `limit` (beta-1 D9), when both fields are usable. Anything else is no limit. A limit
 *  the model did write (anything but absent or `null`) that is unusable is logged by its field
 *  lengths, never its text, so a dropped "can't build" answer is visible. */
function shapeLimit(raw: unknown, log: ServerLogger): ClarifyLimit | undefined {
  if (raw === undefined || raw === null) return undefined;
  const fields = typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const reason = limitField(fields.reason);
  const alternative = limitField(fields.alternative);
  if (reason !== undefined && alternative !== undefined) return { reason, alternative };
  log.info(
    { reasonLength: limitFieldLength(fields.reason), alternativeLength: limitFieldLength(fields.alternative) },
    'clarify limit dropped, unusable',
  );
  return undefined;
}

/** A field the model fills with a name, or `null` for none. */
function isNamed(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Whether the request keeps something once its impossible parts are out: an ask an app can do, and
 *  that does not work on the result of one it can't ("summarise my messages" without the messages).
 *  The model lists the asks reliably, but answered `limit` for nearly any impossible extra when the
 *  verdict was its own (#125), so the verdict is made here. */
function somethingCanBeDone(asks: unknown): boolean {
  if (!Array.isArray(asks)) return false;
  return asks.some((ask: unknown) => {
    if (typeof ask !== 'object' || ask === null) return false;
    const { can, feedsOn } = ask as Record<string, unknown>;
    return can === true && !isNamed(feedsOn);
  });
}

/**
 * Model output → a conforming `ClarifyResponse`, or `undefined` when it is unusable. Defensive
 * normalization only, never fabrication: a question past the third is dropped, as is one with no
 * options — both are the model exceeding a bound the contract sets, not content to invent. A
 * question the model gives no answer mode is single-select with no typed answer (`select: 'one'`,
 * `other: false`), the mode every question had before the model could choose one.
 *
 * The model writes a `limit` for any part an app can't do, so it counts only when nothing else is left
 * (`somethingCanBeDone`). Then it wins: it is returned with no questions, and questions the model sent
 * beside it are dropped and logged, since the contract refuses the pair. `limit: null` is the model
 * saying a mini-app can build the whole request, so it is no limit, and the body carries no `limit` key: the
 * contract's `limit` is optional, never null (a device reads a `null` there as absent too). A
 * malformed `limit` is logged and ignored, so the reply is read as questions exactly as it would be
 * without one. A question that `needs` something an app can't do (a reminder, sharing) is dropped, so
 * nobody is asked to choose what they can't have.
 */
function shapeClarify(text: string, log: ServerLogger): ClarifyResponse | undefined {
  const parsed = parseJsonBlock(text);
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const reply = parsed as Record<string, unknown>;
  const raw = reply.questions;
  const limit = somethingCanBeDone(reply.asks) ? undefined : shapeLimit(reply.limit, log);
  if (limit !== undefined) {
    if (Array.isArray(raw) && raw.length > 0) log.info({ droppedQuestions: raw.length }, 'clarify limit kept, questions dropped');
    return { questions: [], limit };
  }
  if (!Array.isArray(raw)) return undefined;

  const questions = raw
    .filter((q): q is Record<string, unknown> => typeof q === 'object' && q !== null)
    .filter((q) => !isNamed(q.needs))
    .map((q, index) => ({
      id: typeof q.id === 'string' && q.id.trim().length > 0 ? q.id.trim() : `q${index + 1}`,
      question: typeof q.question === 'string' ? q.question.trim() : '',
      options: Array.isArray(q.options)
        ? q.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0).map((o) => o.trim())
        : [],
      select: q.select === 'many' ? ('many' as const) : ('one' as const),
      other: q.other === true,
    }))
    .filter((q) => q.question.length > 0 && q.options.length > 0)
    .slice(0, 3);

  const result = ClarifyResponse.safeParse({ questions });
  return result.success ? result.data : undefined;
}

/** Everything `admitUnaryRequest` needs to run the shared credit → slot → daily-unit → policy
 *  order for one clarify or rewrite request. `resolveTransport`/`resolveBounds`/`resolveTracker`
 *  are the same values the route's own post-response `finish()` uses — a policy refusal still
 *  needs them to resolve the classifier call's cost onto the request's ledger row. */
export interface UnaryAdmissionDeps {
  /** The request's id (`x-whim-request-id`) — the ledger row admission inserts takes it. */
  requestId: string;
  /** The request-scoped logger, bound to `requestId`. */
  log: ServerLogger;
  deviceId: string;
  kind: Extract<RequestKind, 'clarify' | 'rewrite'>;
  deviceLimit: number;
  /** `ServerConfig.limitUnaryPerDay` — ONE ceiling counted across clarify AND rewrite together. */
  globalLimit: number;
  usageStore: UsageStore;
  clock: () => number;
  slots: SlotController;
  /** Absent ⇒ no provider breaker check (generation-reliability D8). */
  providerBreaker?: ProviderBreaker;
  /** Absent ⇒ the operator-credit check is skipped. */
  credit: CreditCheckOptions | undefined;
  policy: ContentPolicy;
  policyRoute: PolicyRoute;
  policyInput: string;
  resolveTransport: UsageAndCostTransport;
  resolveBounds: Partial<ResolveBounds> | undefined;
  resolveTracker: ResolveTracker;
  signal?: AbortSignal;
}

export type UnaryAdmissionOutcome =
  | { ok: true; requestId: string; release: () => void; policy: PolicyMetering }
  | { ok: false; refusal: ServiceRefusal };

/**
 * Resolves usage for a unary route's own post-model-call ending (`clarify.ts`'s and `rewrite.ts`'s
 * `finish()`), mirroring `routes/generate.ts`'s `resolveGenerationUsage`: cost for every recorded id
 * — the classifier call plus the route's own model call(s) — lands on the ledger row via ONE
 * `creditOwned: true` call, so the classifier's tokens (already credited the moment `policy.check`
 * returned) are never folded into a token-crediting call; only a classifier call whose usage never
 * arrived is reconciled there. Tokens are reconciled, in a SEPARATE call with no classifier id, only
 * for the route's own ids whose usage was never credited in-stream (`creditOwned` is not `true`). With no
 * classifier id at all, the caller's own ids/creditOwned pass straight through unsplit.
 */
export function resolveUnaryUsage(
  requestId: string,
  deviceId: string,
  policy: PolicyMetering,
  generationIds: readonly string[],
  creditOwned: CreditOwned,
  resolveTracker: ResolveTracker,
  deps: ResolveDeps,
): void {
  if (policy.generationIds.length === 0) {
    resolveTracker.track(resolveRequestUsage(requestId, deviceId, generationIds, creditOwned, deps));
    return;
  }
  const notReconciledHere = new Set([...policy.creditedGenerationIds, ...generationIds]);
  resolveTracker.track(resolveRequestUsage(requestId, deviceId, [...policy.generationIds, ...generationIds], notReconciledHere, deps));
  if (creditOwned !== true && generationIds.length > 0) {
    // requestId '' is the resolver's no-ledger sentinel: tokens only, the cost is recorded above.
    resolveTracker.track(resolveRequestUsage('', deviceId, generationIds, creditOwned, deps));
  }
}

/**
 * The fixed admission order shared by `/v1/clarify` and `/v1/rewrite`, AFTER the raw body cap,
 * body validation and prompt byte cap the caller already ran (specs/server-admission-control
 * "Admission checks run in a fixed order"): provider breaker → operator credit → drain/global-unary-cap (one slot
 * acquire) → the device's daily allowance and the clarify+rewrite global daily ceiling → content
 * policy. Every refusal after a resource was taken (a slot, a daily unit) releases/refunds it
 * before returning, and so does anything thrown past the acquire.
 *
 * The classifier call's own usage is credited to the device the moment it comes back — allowed or
 * refused, since the call still happened either way (spec "The policy check is metered and
 * observable without content"). On `allow`, its calls are returned as `policy` so the caller folds
 * their generation ids into the request's own before resolving cost. On a refusal
 * (the request ends here, with no further model call), the row is settled with the classifier's
 * usage and its cost is resolved immediately, the same way the route's own `finish()` would.
 */
export async function admitUnaryRequest(deps: UnaryAdmissionDeps): Promise<UnaryAdmissionOutcome> {
  const { deviceId, slots, providerBreaker, policyRoute } = deps;

  if (providerBreaker) {
    const breaker = await providerBreaker.admit();
    if (!breaker.ok) return { ok: false, refusal: breakerRefusal(breaker.retryAfterSeconds) };
  }

  if (!(await creditAllows(deps.credit, policyRoute, deps.log))) return { ok: false, refusal: budgetExhaustedRefusal() };

  const acquired = slots.acquire('unary', deviceId);
  if (!acquired.ok) return { ok: false, refusal: slotRefusal(acquired.reason) };
  // Everything past the acquire gives back BOTH resources it may have taken before its error
  // propagates: the slot, and the ledger row — a throwing usage store (or policy) must not leave
  // the slot held for the life of the process, nor an eternally `pending` row that keeps consuming
  // the device's daily allowance and the global ceiling with nothing to show for it. `release()`
  // is idempotent, so a refusal below that already released is unaffected. Mirrors
  // `routes/generate.ts`'s `admitGeneration`.
  let admittedRequestId: string | undefined;
  try {
    return await admitUnaryWithSlot(acquired.handle, deps, (requestId) => {
      admittedRequestId = requestId;
    });
  } catch (err) {
    acquired.handle.release();
    if (admittedRequestId !== undefined) {
      await settleFailedUnaryRequest(deps.usageStore, admittedRequestId, deps.clock, err, deps.log);
    }
    throw err;
  }
}

/**
 * Best-effort closure of a unary request that threw after the daily-unit insert. The unit is NOT
 * refunded: the classifier call it paid for may well have happened, and a refund on every store
 * blip is a free retry an abusive client can farm — the row is simply marked `error` so it stops
 * being an open `pending` request nothing will ever settle. A `settle` that throws in turn (the
 * same store is, after all, the usual reason we are here) is logged and swallowed: the caller is
 * already unwinding with the original error, which is the one worth surfacing. `requestLog` is
 * bound to the request id, which is also the row's id.
 */
export async function settleFailedUnaryRequest(
  usageStore: UsageStore,
  requestId: string,
  clock: () => number,
  cause: unknown,
  requestLog: ServerLogger,
  usage?: Usage,
): Promise<void> {
  try {
    await usageStore.settle(requestId, { outcome: 'error', failureReason: 'internal_error', usage, now: clock() });
  } catch (settleErr) {
    requestLog.error(
      {
        detail: settleErr instanceof Error ? settleErr.message : String(settleErr),
        cause: cause instanceof Error ? cause.message : String(cause),
      },
      'could not settle the ledger row of a failed unary request',
    );
  }
}

/** The daily unit (device limit, then the clarify+rewrite global ceiling), then the content
 *  policy — the half of `admitUnaryRequest` that runs holding a slot. `onAdmitted` reports the
 *  ledger row the moment it exists, so the caller's `catch` can settle a row this function threw
 *  past instead of leaving it open. */
async function admitUnaryWithSlot(
  handle: SlotHandle,
  deps: UnaryAdmissionDeps,
  onAdmitted: (requestId: string) => void,
): Promise<UnaryAdmissionOutcome> {
  const {
    requestId: admittingId,
    deviceId,
    kind,
    deviceLimit,
    globalLimit,
    usageStore,
    clock,
    policy,
    policyRoute,
    policyInput,
    resolveTransport,
    resolveBounds,
    resolveTracker,
    signal,
  } = deps;

  const admitted = await usageStore.admit({
    requestId: admittingId,
    deviceId,
    kind,
    now: clock(),
    deviceLimit,
    globalLimit,
    globalKinds: UNARY_KINDS,
  });
  if (!admitted.ok) {
    handle.release();
    return {
      ok: false,
      refusal: admitted.reason === 'device' ? dailyLimitRefusal(clock) : serverBusyCeilingRefusal(clock),
    };
  }
  const { requestId } = admitted;
  onAdmitted(requestId);

  try {
    const result = await policy.check(policyInput, policyRoute, signal, deps.log);
    const metering = policyMetering(result.calls);
    if (metering.usage) {
      await usageStore.credit(deviceId, metering.usage);
    }
    if (result.verdict !== 'allow') {
      await usageStore.settle(requestId, { outcome: 'refused', failureReason: 'content_policy', usage: metering.usage, now: clock() });
      handle.release();
      resolveTracker.track(
        resolveRequestUsage(requestId, deviceId, metering.generationIds, metering.creditedGenerationIds, {
          transport: resolveTransport,
          usageStore,
          bounds: resolveBounds,
        }),
      );
      return { ok: false, refusal: contentPolicyRefusal() };
    }
    return { ok: true, requestId, release: () => handle.release(), policy: metering };
  } catch (err) {
    if (err instanceof PolicyUnavailableError) {
      return settleUnavailablePolicyAdmission(deps, handle, requestId, err);
    }
    throw err;
  }
}

/** The classifier can have spent tokens before it proves unusable. Preserve that accounting while
 * keeping the existing fail-closed refusal and daily-unit refund. */
async function settleUnavailablePolicyAdmission(
  deps: UnaryAdmissionDeps,
  handle: SlotHandle,
  requestId: string,
  error: PolicyUnavailableError,
): Promise<UnaryAdmissionOutcome> {
  const { deviceId, usageStore, clock, resolveTransport, resolveBounds, resolveTracker } = deps;
  const metering = policyMetering(error.calls);
  if (metering.usage) await usageStore.credit(deviceId, metering.usage);
  const refusal = unavailablePolicyRefusal(error);
  await usageStore.settle(requestId, { outcome: 'unavailable', failureReason: refusal.body.error, usage: metering.usage, now: clock() });
  await usageStore.refund(requestId);
  handle.release();
  resolveTracker.track(
    resolveRequestUsage(requestId, deviceId, metering.generationIds, metering.creditedGenerationIds, {
      transport: resolveTransport,
      usageStore,
      bounds: resolveBounds,
    }),
  );
  return { ok: false, refusal };
}

export interface ClarifyRouteOptions {
  /** True when the server was started under the stub selector (`WHIM_PIPELINE=stub`): the route
   *  answers deterministically and makes no model call, exactly as the stub pipeline does. */
  stub?: boolean;
  config: ServerConfig;
  clock: () => number;
  slots: SlotController;
  policy: ContentPolicy;
  creditTransport: CreditTransport | undefined;
  providerBreaker?: ProviderBreaker;
  resolveTracker: ResolveTracker;
  resolveTransport: UsageAndCostTransport;
  resolveBounds: Partial<ResolveBounds> | undefined;
}

/**
 * `model`/`roster` are optional for the same reason `/v1/rewrite`'s are: a caller that only
 * exercises the pipeline need not supply one. An unconfigured, non-stub server answers `502`.
 */
export function makeClarifyRoute(
  model: ModelClient | undefined,
  roster: ModelRoster | undefined,
  usageStore: UsageStore,
  options: ClarifyRouteOptions,
): Hono<V1Env> {
  const app = new Hono<V1Env>();
  const { config, clock, slots, policy, creditTransport, providerBreaker, resolveTracker, resolveTransport, resolveBounds } = options;

  app.post(
    '/',
    consentPractice('request-material', 'required'),
    bodyLimit({
      maxSize: config.maxBodyBytesUnary,
      onError: (c) => {
        const r = payloadTooLargeRefusal();
        return c.json(r.body, r.status, r.headers);
      },
    }),
    async (c) => {
      const deviceId = c.get('deviceId');
      const body = await c.req.json().catch(() => null);
      const parsed = ClarifyRequest.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: 'invalid_request', hint: parsed.error.issues[0]?.message ?? 'Invalid request body' } satisfies ApiError,
          400,
        );
      }

      if (Buffer.byteLength(parsed.data.prompt, 'utf8') > config.maxPromptBytes) {
        const r = payloadTooLargeRefusal();
        return c.json(r.body, r.status, r.headers);
      }

      const requestLog = c.get('log');
      const admission = await admitUnaryRequest({
        requestId: c.get('requestId'),
        log: requestLog,
        deviceId,
        kind: 'clarify',
        deviceLimit: config.limitClarifyPerDeviceDay,
        globalLimit: config.limitUnaryPerDay,
        usageStore,
        clock,
        slots,
        providerBreaker,
        credit: creditCheckOptions(creditTransport, config, clock, serverLog),
        policy,
        policyRoute: 'clarify',
        policyInput: buildClarifyPolicyInput(parsed.data),
        resolveTransport,
        resolveBounds,
        resolveTracker,
        signal: c.req.raw.signal,
      });
      if (!admission.ok) {
        const r = admission.refusal;
        if (r.refusedBy) c.set('refusedBy', r.refusedBy);
        return c.json(r.body, r.status, r.headers);
      }
      const { requestId, release, policy: policyCalls } = admission;

      let settlementUsage: Usage | undefined;
      const finish = async (
        outcome: RequestOutcome,
        usage: Usage | undefined,
        generationIds: string[],
        creditOwned: CreditOwned,
        failureReason?: FailureReason,
      ): Promise<void> => {
        settlementUsage = usage;
        await usageStore.settle(requestId, { outcome, failureReason, usage, now: clock() });
        resolveUnaryUsage(requestId, deviceId, policyCalls, generationIds, creditOwned, resolveTracker, {
          transport: resolveTransport,
          usageStore,
          bounds: resolveBounds,
        });
      };

      try {
        const work = options.stub
          ? await stubClarifyWork(parsed.data, finish)
          : await runClarifyWork(model && roster && { model, roster, usageStore, deviceId, requestLog }, parsed.data, finish, { signal: c.req.raw.signal, timeoutMs: config.unaryModelTimeoutMs });
        return c.json(work.body, work.status, work.headers);
      } catch (err) {
        await settleFailedUnaryRequest(usageStore, requestId, clock, err, requestLog, settlementUsage);
        throw err;
      } finally {
        release();
      }
    },
  );

  return app;
}

type FinishFn = (
  outcome: RequestOutcome,
  usage: Usage | undefined,
  generationIds: string[],
  creditOwned: CreditOwned,
  failureReason?: FailureReason,
) => Promise<void>;

/** What the route answers with: the handler sends it through `c.json`, the one door that gates an
 *  error body by the client's declared protocol level and puts its code on the request log line. */
interface ClarifyWork {
  readonly body: ClarifyResponse | ApiError;
  readonly status: ContentfulStatusCode;
  readonly headers?: Readonly<Record<string, string>>;
}

/** What a failed clarify call is refused as, or `undefined` for the plain `502 model_failure`. */
function refusalForFailedCall(err: unknown, signal: AbortSignal): ServiceRefusal | undefined {
  if (isCreditExhaustedError(err)) return budgetExhaustedRefusal();
  if (isInFlightBudgetError(err)) return serverBusyRefusal();
  return modelFailureOf(err, signal).upstream ? providerUnavailableRefusal() : undefined;
}

/** The stub's work: a canned answer and no model call. */
async function stubClarifyWork(request: ClarifyRequest, finish: FinishFn): Promise<ClarifyWork> {
  const stubbed = stubClarifyResponse(request.prompt);
  await finish('ok', undefined, [], true);
  return { body: stubbed satisfies ClarifyResponse, status: 200 };
}

/**
 * The route's actual work, once admission has allowed it through: the unconfigured-server refusal
 * (`deps` absent), or a real bounded model call — extracted so `makeClarifyRoute`'s
 * handler only orchestrates admission, never the model-call branching too. It returns the answer
 * rather than building a `Response`, so no branch can bypass `c.json`.
 */
async function runClarifyWork(
  deps: RequestDeps | undefined,
  request: ClarifyRequest,
  finish: FinishFn,
  bounds: { signal: AbortSignal | undefined; timeoutMs: number },
): Promise<ClarifyWork> {
  if (!deps) {
    await finish('error', undefined, [], true, 'internal_error');
    return { body: NOT_CONFIGURED, status: 502 };
  }

  const { model, roster, usageStore, deviceId, requestLog } = deps;
  const timeoutSignal = AbortSignal.timeout(bounds.timeoutMs);
  const combined = bounds.signal ? AbortSignal.any([bounds.signal, timeoutSignal]) : timeoutSignal;

  // The clarify role's model — clarify asks two short questions, it does not write code.
  const stream = model.stream(
    {
      model: roster.clarify.model,
      messages: buildClarifyMessages({ request }),
      reasoning: roster.clarify.reasoning,
      temperature: roster.clarify.temperature,
      role: 'clarify',
      logger: requestLog,
    },
    combined,
  );
  // A throw from the `deltas` iterator (below) rejects `usage` too without anyone ever awaiting
  // it — observed-but-discarded here so that never surfaces as an unhandled rejection, mirroring
  // `ModelContentPolicy.check`'s identical guard (`../policy/policy.ts`).
  stream.usage.catch(() => {});

  let raw = '';
  let usage: Usage;
  let completedGenerationId: string | undefined;
  try {
    for await (const delta of stream.deltas) if (delta.kind === 'text') raw += delta.text;
    usage = await stream.usage;
    completedGenerationId = await stream.id;
  } catch (err) {
    const generationId = await stream.id.catch(() => undefined);
    const ids = [...((await stream.abandonedIds) ?? []), ...(generationId ? [generationId] : [])];
    if (isCreditExhaustedError(err)) invalidateCreditCache();
    const refusal = refusalForFailedCall(err, combined);
    await finish('error', undefined, ids, false, refusal?.body.error ?? 'model_failure');
    return refusal ?? { body: MODEL_FAILURE, status: 502 };
  }

  // Store failures must reach the app's 500 handler, not be retried as model failures.
  await usageStore.credit(deviceId, usage);
  const credited = completedGenerationId ? [completedGenerationId] : [];
  const abandoned = (await stream.abandonedIds) ?? [];
  const ids = [...abandoned, ...credited];
  const creditOwned = abandoned.length === 0 || new Set(credited);
  const shaped = shapeClarify(raw, requestLog);
  if (!shaped) {
    await finish('error', usage, ids, creditOwned, 'model_failure');
    return { body: MODEL_FAILURE, status: 502 };
  }
  await finish('ok', usage, ids, creditOwned);
  return { body: shaped satisfies ClarifyResponse, status: 200 };
}
