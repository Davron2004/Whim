/**
 * POST /v1/rewrite — validates RewriteRequest and returns a RewriteResponse produced by a real
 * call to the configured rewrite model (task 7.2, spec "Rewrite endpoint over the real rewrite
 * model"). Metered through the same `UsageStore` as generation. A model failure is a `502` with
 * an `ApiError` body, except an upstream one (`../model-failure.ts`: a server, rate-limit, network
 * or timeout failure, the route's own per-call timeout included), which is a `503` with
 * `provider_unavailable` and no `Retry-After` (#66), and a full in-flight budget the call couldn't
 * wait out, which is a `429` with `server_busy`. This route NEVER falls back to returning the
 * input prompt disguised as a rewrite (design D5: "a model failure can no longer be papered over").
 *
 * It is also the plan screen's endpoint (design D10): the request may carry the clarify exchange's
 * answers, and the response may carry the labelled `plan` rows the device renders as its approval
 * gate. Both are optional on the wire and optional here — one endpoint, one approval gate.
 *
 * A re-prompt additionally carries `app`, the display-name context of the app being changed. This
 * route neither builds nor edits it: `RewriteRequest` validates it (and strips anything else the
 * device put there), and the parsed request reaches `buildRewriteMessages` whole — the prompt
 * builder is the one place that decides how an edit is stated to the model.
 *
 * Admission runs the same ordered sequence `/v1/clarify` does — raw body cap, body validation,
 * prompt byte cap, then `admitUnaryRequest` (`./clarify`): provider breaker, operator credit, drain/global-unary-cap,
 * the device's daily rewrite allowance, content policy — all before any rewrite model call.
 */
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { RewriteRequest, RewriteResponse, type ApiError, type Clarification, type PlanRow, type Usage } from '@whim/contract';
import { isCreditExhaustedError, isInFlightBudgetError, isOutputLimitError, type ModelClient, type ModelMessage, type ModelRoster } from '../generation/model';
import type { FailureReason, UsageStore, RequestOutcome } from '../usage-store';
import type { ServerConfig } from '../config';
import type { SlotController } from '../admission/slots';
import type { ProviderBreaker } from '../admission/provider-breaker';
import { creditCheckOptions, invalidateCreditCache, type CreditTransport } from '../admission/credit';
import { budgetExhaustedRefusal, payloadTooLargeRefusal, providerUnavailableRefusal, serverBusyRefusal } from '../admission/refusals';
import { modelFailureOf } from '../model-failure';
import type { ContentPolicy } from '../policy';
import { buildRewritePolicyInput } from '../policy/input';
import { resolveRequestUsage, type ResolveBounds, type UsageAndCostTransport, type ResolveTracker } from '../usage/resolve';
import { buildRewriteMessages } from '../generation/prompts';
import { parseJsonBlock } from '../generation/json-block';
import { admitUnaryRequest, settleFailedUnaryRequest } from './clarify';
import type { RequestDeps } from '../request-deps';
import type { V1Env } from '../request-edge';
import { consentPractice } from '../consent-practices';
import { log as serverLog } from '../logger';
import { carriesStubPipelineMarker } from '../stub-markers';
import { proposedNameFrom } from '../../../src/host/launcher/proposed-name';

export const NOT_CONFIGURED: ApiError = {
  error: 'rewrite_not_configured',
  hint: 'The server was started without a model client for /v1/rewrite — set OPENROUTER_API_KEY and the model roster.',
};

export const MODEL_FAILURE: ApiError = {
  error: 'model_failure',
  hint: 'The rewrite model call failed. Try again in a moment.',
};

/** The stub's canned plan (`WHIM_PIPELINE=stub`): fixed and prompt-independent like the stub
 *  clarify's questions, and a description of the app the stub pipeline builds
 *  (`pipeline.ts#STUB_APP_SOURCE`). Five rows, so editing the fourth and later rows of a plan can
 *  be tried without spending tokens. */
const STUB_PLAN: readonly PlanRow[] = [
  { label: 'What it is', text: 'A checklist for the day: tick things off as you go.' },
  { label: 'Main screen', text: 'Sixteen starter tasks, each with a tick box, and how many are done.' },
  { label: 'Adding', text: 'Type a task and tap Add to put it at the end of the list.' },
  { label: 'Progress', text: 'A bar that fills as tasks are ticked off.' },
  { label: 'Clearing', text: 'A button at the bottom clears every ticked task.' },
];

/** The name the stub proposes for a new app. Not the name the stub app declares, so a tile that keeps it
 *  shows that it went all the way round. */
const STUB_NAME = 'Day Checklist';

/** A clarify answer as a line of the rewritten prompt: the question, then every picked choice and the
 *  user's own words. */
function stubAnswerLine(c: Clarification): string {
  const own = c.other === undefined ? [] : [`in your words: “${c.other}”`];
  return `${c.question}: ${[...c.choices, ...own].join(', ')}`;
}

/** What the stub rewrite answers, by the real prompt's rules: the canned rows alone, since every
 *  question is on the page beside the plan already, and a rewritten prompt that also honours each
 *  answered question and leaves a delegated one open. A new app gets a name, a change none. */
function stubRewriteResponse(request: RewriteRequest): RewriteResponse {
  const answered = (request.clarifications ?? []).filter((c) => c.decide !== true);
  const lines = [...STUB_PLAN.map((row) => `${row.label}: ${row.text}`), ...answered.map(stubAnswerLine)];
  return { rewrittenPrompt: lines.join('\n'), ...(request.app ? {} : { name: STUB_NAME }), plan: [...STUB_PLAN] };
}

/** A plan row as the model wrote it, or `undefined` unless both fields are non-empty strings. */
function planRow(raw: unknown): PlanRow | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { label, text } = raw as Record<string, unknown>;
  if (typeof label !== 'string' || typeof text !== 'string') return undefined;
  const row = { label: label.trim(), text: text.trim() };
  return row.label.length > 0 && row.text.length > 0 ? row : undefined;
}

/**
 * The model is asked for `{ rewrittenPrompt, name, plan: [{label, text}] }` (design D10), without the
 * `name` for a change. A model that
 * answers with plain prose instead is NOT a failure: its whole reply becomes `rewrittenPrompt` with
 * no plan, and the device renders that single row. Rows are kept only when both fields are
 * non-empty strings; an empty row list is dropped entirely, since "no rows" and "zero rows" mean
 * the same thing to the device and the contract prefers the absent form. The same goes for a name that
 * can't be used (`proposedNameFrom`): no reply is asked for again over its name.
 *
 * What the app won't do comes back as its own field, `leftOut`, and is always the last row: left to the
 * model's `plan`, that row was sometimes forgotten (#125). Alone it is no plan.
 */
function shapeRewrite(text: string): RewriteResponse {
  const parsed = parseJsonBlock(text);
  if (typeof parsed !== 'object' || parsed === null) return { rewrittenPrompt: text.trim() };
  const v = parsed as Record<string, unknown>;
  const rewrittenPrompt = typeof v.rewrittenPrompt === 'string' ? v.rewrittenPrompt.trim() : '';
  if (rewrittenPrompt.length === 0) return { rewrittenPrompt: text.trim() };

  const rows = Array.isArray(v.plan) ? v.plan.map(planRow).filter((row) => row !== undefined) : [];
  const leftOut = planRow(v.leftOut);
  if (rows.length > 0 && leftOut !== undefined) rows.push(leftOut);

  const name = proposedNameFrom(v.name);
  return { rewrittenPrompt, ...(name === undefined ? {} : { name }), ...(rows.length > 0 ? { plan: rows } : {}) };
}

/** The reply as `request` may have it: a change is asked for no name, and one the model gives anyway
 *  must not reach the device. */
function responseFor(request: RewriteRequest, shaped: RewriteResponse): RewriteResponse {
  return request.app ? { ...shaped, name: undefined } : shaped;
}

/** What a rewrite's attempts have come to so far. Every completed one is counted here, so its usage
 *  reaches settlement even when a later one fails. */
interface AttemptState {
  readonly generationIds: string[];
  /** The attempts whose tokens were credited in-stream, so a failed retry can still recover its own
   *  usage without crediting an earlier one twice. */
  readonly creditedGenerationIds: Set<string>;
  readonly usage: Usage;
  /** The best reply yet. Absent when every one so far was cut off. */
  best?: RewriteResponse;
}

type RewriteEnding =
  | { outcome: 'ok'; response: RewriteResponse }
  | { outcome: 'budget_exhausted' }
  | { outcome: 'server_busy' }
  | { outcome: 'failed'; upstream: boolean };

type RewriteOutcome = AttemptState & RewriteEnding;

/**
 * Runs the rewrite turn, re-asking once when the reply shapes to no plan. The plan step cannot
 * render without rows, so any reply with no usable `plan` — an empty stream, JSON truncated before
 * `rewrittenPrompt`/`plan` ever appear, or plain prose with no structured rows — costs one extra
 * model call BY DESIGN: that is cheaper than showing the device an empty or malformed plan screen.
 * A second such reply is still returned rather than tried a third time: retrying forever on a
 * model that keeps answering the same way just delays the response for no better outcome. A reply cut
 * off at its token limit (cost-guardrails D3) is re-asked the same once, but its text is never used:
 * with no other reply to return, the turn fails.
 *
 * Each attempt is individually bounded by `timeoutMs` (spec "Unary model calls have a bounded
 * lifetime"). A `402` from the provider on either attempt ends the retry immediately — a repair
 * spends more of an already-exhausted budget (design D6b) — rather than trying the second attempt.
 */
async function rewriteWithRetry(deps: RequestDeps, messages: ModelMessage[], signal: AbortSignal | undefined, timeoutMs: number): Promise<RewriteOutcome> {
  const state: AttemptState = { generationIds: [], creditedGenerationIds: new Set(), usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
  const ended = (ending: RewriteEnding): RewriteOutcome => ({ ...state, ...ending });

  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) return ended({ outcome: 'failed', upstream: false });

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const step = await applyRewriteAttempt(deps, messages, combined, state);
    if (step === 'done') break;
    if (step !== 'again') return ended(step);
  }
  // No `best` means every reply was cut off: any other reply sets it, and any other failure returned.
  if (!state.best) return ended({ outcome: 'failed', upstream: false });
  return ended({ outcome: 'ok', response: state.best });
}

type RewriteAttempt =
  | { ok: true; shaped: RewriteResponse; usage: Usage; generationId?: string; abandonedIds: readonly string[] }
  | { ok: false; refusedAs?: 'budget_exhausted' | 'server_busy'; upstream: boolean; cutOff: boolean; generationId?: string; abandonedIds: readonly string[] };

/**
 * Runs one attempt and folds it into `state`. Says what the retry loop does next: stop, because a usable
 * plan came back (`done`); ask `again`, if it may; or end the rewrite on a failure. Extracted so
 * `rewriteWithRetry`'s loop body carries none of this branching itself.
 */
async function applyRewriteAttempt(deps: RequestDeps, messages: ModelMessage[], signal: AbortSignal, state: AttemptState): Promise<'done' | 'again' | RewriteEnding> {
  const result = await runRewriteAttempt(deps, messages, signal);
  state.generationIds.push(...result.abandonedIds);
  if (result.generationId) state.generationIds.push(result.generationId);

  if (!result.ok) {
    if (result.cutOff) return 'again';
    return result.refusedAs ? { outcome: result.refusedAs } : { outcome: 'failed', upstream: result.upstream };
  }

  await deps.usageStore.credit(deps.deviceId, result.usage);
  if (result.generationId) state.creditedGenerationIds.add(result.generationId);
  state.usage.promptTokens += result.usage.promptTokens;
  state.usage.completionTokens += result.usage.completionTokens;
  state.usage.totalTokens += result.usage.totalTokens;
  const { shaped } = result;
  const hasPrompt = shaped.rewrittenPrompt.length > 0;
  if (!state.best || hasPrompt) state.best = shaped;
  return hasPrompt && shaped.plan ? 'done' : 'again';
}

/** One rewrite model call: streams the reply, shapes it, and reports its own generation id and
 *  usage — extracted so the retry loop above (`rewriteWithRetry`) only orchestrates attempts,
 *  never the stream-consumption branching itself. */
async function runRewriteAttempt({ model, roster, requestLog }: RequestDeps, messages: ModelMessage[], signal: AbortSignal): Promise<RewriteAttempt> {
  const stream = model.stream(
    { model: roster.rewrite.model, messages, reasoning: roster.rewrite.reasoning, role: 'rewrite', logger: requestLog },
    signal,
  );
  // See `../routes/clarify.ts`'s identical guard: a throw from `deltas` rejects `usage` too
  // without anyone awaiting it — discarded here so it never surfaces as an unhandled rejection.
  stream.usage.catch(() => {});
  try {
    let raw = '';
    for await (const delta of stream.deltas) if (delta.kind === 'text') raw += delta.text;
    const usage = await stream.usage;
    const generationId = await stream.id;
    return { ok: true, shaped: shapeRewrite(raw), usage, generationId, abandonedIds: (await stream.abandonedIds) ?? [] };
  } catch (err) {
    const generationId = await stream.id.catch(() => undefined);
    return {
      ok: false,
      ...(isCreditExhaustedError(err) ? { refusedAs: 'budget_exhausted' } : {}),
      ...(isInFlightBudgetError(err) ? { refusedAs: 'server_busy' } : {}),
      upstream: modelFailureOf(err, signal).upstream,
      cutOff: isOutputLimitError(err),
      generationId,
      abandonedIds: (await stream.abandonedIds) ?? [],
    };
  }
}

export interface RewriteRouteOptions {
  /** True when the server was started under the stub selector (`WHIM_PIPELINE=stub`): the route
   *  makes no model call, mirroring `/v1/clarify`'s stub short-circuit. A prompt carrying a marker
   *  the stub pipeline reads (`[[fail]]`, `[[future:*]]`) is passed through raw, so the marker
   *  survives into `/v1/generate`; any other prompt gets the canned plan (`stubRewriteResponse`). */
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
 * `model`/`roster` are optional so a caller that only exercises `/v1/generate` (e.g. the
 * pre-existing server-core/metering suites) need not supply one — an unconfigured server
 * responds `502` to every rewrite request rather than silently falling back to a canned rewrite.
 */
export function makeRewriteRoute(
  model: ModelClient | undefined,
  roster: ModelRoster | undefined,
  usageStore: UsageStore,
  options: RewriteRouteOptions,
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
      const parsed = RewriteRequest.safeParse(body);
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
        kind: 'rewrite',
        deviceLimit: config.limitRewritePerDeviceDay,
        globalLimit: config.limitUnaryPerDay,
        usageStore,
        clock,
        slots,
        providerBreaker,
        credit: creditCheckOptions(creditTransport, config, clock, serverLog),
        policy,
        policyRoute: 'rewrite',
        policyInput: buildRewritePolicyInput(parsed.data),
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
        generationIds: string[],
        creditedGenerationIds: Set<string>,
        usage?: Usage,
        failureReason?: FailureReason,
      ): Promise<void> => {
        settlementUsage = usage;
        await usageStore.settle(requestId, { outcome, failureReason, usage, now: clock() });
        generationIds = [...policyCalls.generationIds, ...generationIds];
        for (const id of policyCalls.creditedGenerationIds) creditedGenerationIds.add(id);
        resolveTracker.track(resolveRequestUsage(requestId, deviceId, generationIds, creditedGenerationIds, {
          transport: resolveTransport,
          usageStore,
          bounds: resolveBounds,
        }));
      };

      try {
        if (options.stub) {
          await finish('ok', [], new Set());
          const stubbed = carriesStubPipelineMarker(parsed.data.prompt) ? { rewrittenPrompt: parsed.data.prompt } : stubRewriteResponse(parsed.data);
          return c.json(stubbed satisfies RewriteResponse, 200);
        }

        if (!model || !roster) {
          await finish('error', [], new Set(), undefined, 'internal_error');
          return c.json(NOT_CONFIGURED, 502);
        }

        const messages = buildRewriteMessages({ request: parsed.data });
        const result = await rewriteWithRetry(
          { model, roster, usageStore, deviceId, requestLog },
          messages,
          c.req.raw.signal,
          config.unaryModelTimeoutMs,
        );

        if (result.outcome === 'budget_exhausted') {
          invalidateCreditCache();
          await finish('error', result.generationIds, result.creditedGenerationIds, result.usage, 'budget_exhausted');
          const r = budgetExhaustedRefusal();
          return c.json(r.body, r.status, r.headers);
        }
        if (result.outcome === 'server_busy') {
          await finish('error', result.generationIds, result.creditedGenerationIds, result.usage, 'server_busy');
          const r = serverBusyRefusal();
          return c.json(r.body, r.status, r.headers);
        }
        if (result.outcome === 'failed' && result.upstream) {
          await finish('error', result.generationIds, result.creditedGenerationIds, result.usage, 'provider_unavailable');
          const r = providerUnavailableRefusal();
          return c.json(r.body, r.status, r.headers);
        }
        if (result.outcome === 'failed') {
          await finish('error', result.generationIds, result.creditedGenerationIds, result.usage, 'model_failure');
          return c.json(MODEL_FAILURE, 502);
        }

        await finish('ok', result.generationIds, result.creditedGenerationIds, result.usage);
        return c.json(responseFor(parsed.data, result.response), 200);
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
