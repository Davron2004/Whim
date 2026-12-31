/**
 * The spending guards as a person meets them (cost-guardrails; specs/server-admission-control,
 * content-policy, generation-pipeline): the real app, content policy, provider breaker and OpenRouter
 * client, wired as the composition root wires them, over a fake transport. Each guard's own rules are
 * in the suites beside this one; here, a guard that should refuse does, and one that shouldn't have
 * fired never costs anyone a request.
 */
import { ApiError, type GenerationEvent } from '@whim/contract';
import { invalidateCreditCache, type CreditTransport } from '../src/admission/credit';
import { guardModel } from '../src/admission/provider-breaker';
import { REFUSAL_HINTS } from '../src/admission/refusals';
import { createApp } from '../src/app';
import { loadServerConfig, providerRouting } from '../src/config';
import { defaultModelRoster, openRouterModelClient } from '../src/generation/model';
import { log } from '../src/logger';
import { OpenRouterClient } from '../src/openrouter';
import { ModelContentPolicy, cachedPolicy } from '../src/policy';
import { CLASSIFIER_SYSTEM_MARKER } from '../src/policy/policy';
import { InMemoryUsageStore } from '../src/usage-store';
import { check, eq, section } from './harness';
import { withFakeTime } from './fake-time';
import { captureLogs, withMessage } from './log-capture';
import { PROTOCOL_HEADERS, REFUSED, answerResponse, creditsResponse, heldOpenResponse, machinePipeline, refusedResponse } from './route-doubles';
import { readSseResponse } from './sse-reader';

/** One model for every role, as production runs (decision #94), so every call feeds the breaker. */
const ROSTER = defaultModelRoster('vendor/one-model', 'vendor/one-model');
const DEVICE = 'd0d0d0d0-d0d0-40d0-80d0-d0d0d0d0d0d0';
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const ROUTES = ['clarify', 'rewrite', 'generate'] as const;

type Kind = 'policy' | 'other' | 'probe';
interface Sent {
  kind: Kind;
  capped: boolean;
}

/** The app over an OpenRouter that answers each call with `answer`. `remainingUsd` is what the key's
 *  limit has left, `balanceUsd` what the account holds, `breakerFailures` how many failed calls open
 *  the breaker. Waits take no time and are added to `waits`. */
function rig(answer: (call: Sent, signal: AbortSignal | null | undefined) => Response, { remainingUsd = 40, balanceUsd = 60, breakerFailures = 4 } = {}) {
  invalidateCreditCache();
  let now = NOW;
  const config = { ...loadServerConfig({}), providerBreakerFailures: breakerFailures, now: () => now };
  const sent: Sent[] = [];
  const waits: number[] = [];
  const openRouter = new OpenRouterClient(
    async (_input, init) => {
      const body = JSON.parse(init?.body as string) as { max_tokens: number; messages: { content: string }[]; provider: { max_price?: unknown } };
      let kind: Kind = body.max_tokens === 1 ? 'probe' : 'other';
      if (body.messages[0]?.content.includes(CLASSIFIER_SYSTEM_MARKER)) kind = 'policy';
      const call = { kind, capped: body.provider.max_price !== undefined };
      sent.push(call);
      return answer(call, init?.signal);
    },
    providerRouting(config),
    async (ms) => { waits.push(ms); },
  );
  const { model, breaker } = guardModel({ client: openRouterModelClient(openRouter), roster: ROSTER }, config, log);
  let lookups = 0;
  const creditTransport: CreditTransport = {
    lookupKey: async () => ({ status: 200, bodyText: JSON.stringify({ data: { limit: 50, limit_remaining: remainingUsd } }) }),
    lookupCredits: async () => {
      lookups++;
      return creditsResponse(balanceUsd);
    },
  };
  const usageStore = new InMemoryUsageStore();
  const app = createApp({
    pipeline: machinePipeline(model.client, { now: () => Date.now() }, ROSTER),
    usageStore,
    model: model.client,
    roster: ROSTER,
    config,
    policy: cachedPolicy(new ModelContentPolicy({ modelClient: model.client, rewriteModelId: ROSTER.rewrite.model, categories: '- test', timeoutMs: config.policyTimeoutMs, attemptTimeoutMs: config.policyAttemptTimeoutMs })),
    creditTransport,
    providerBreaker: breaker,
  });
  return {
    sent,
    waits,
    breaker,
    lookups: () => lookups,
    advance: (ms: number) => { now += ms; },
    ledger: async () => (await usageStore.deviceRecords(DEVICE)).ledger.map((row) => [row.outcome, row.failureReason]),
    /** Units of today's allowance still spent. */
    units: async (route: string) => (await usageStore.summary({ days: 1, now: NOW })).days[0]?.countByKind[route as 'clarify'] ?? 0,
    post: async (route: string, prompt = 'a habit tracker'): Promise<Response> =>
      app.request(`/v1/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-whim-device': DEVICE, ...PROTOCOL_HEADERS }, body: JSON.stringify({ prompt }) }),
  };
}

async function refusalOf(res: Response): Promise<[number, string | undefined, string | undefined]> {
  const parsed = ApiError.safeParse(await res.json().catch(() => null)); // null: a stream opened instead
  return [res.status, parsed.data?.error, parsed.data?.hint];
}

const allow = (): Response => answerResponse('{"verdict":"allow"}');
const reply = (): Response => answerResponse('{"questions":[],"rewrittenPrompt":"A habit tracker","plan":[{"label":"What it is","text":"A habit tracker"}]}');

/** A low account refuses however much limit the key has: the configured floor reaches every route. */
async function testBalanceFloorAtTheRoutes(): Promise<void> {
  section('Cost guards: under $1 in the account every route refuses, with $40 left on the key');
  for (const route of ROUTES) {
    const low = rig(allow, { balanceUsd: 0.9 });
    eq(`${route}: $0.90 in the account refuses as out of budget`, await refusalOf(await low.post(route)), [503, 'budget_exhausted', REFUSAL_HINTS.budget_exhausted]);
    eq(`${route}: ... before any model call or daily unit`, [low.sent.length, await low.ledger()], [0, []]);
  }
  const alert = rig((call) => (call.kind === 'policy' ? allow() : reply()), { balanceUsd: 4 });
  const capture = captureLogs();
  const res = await alert.post('clarify').finally(() => capture.stop());
  eq('$4 in the account admits, and logs the low-balance line at the configured $5', [res.status, withMessage(capture, 'account balance low').map((r) => r.alertBelowUsd)], [200, [5]]);
}

/** The temporary 402, on each call a person can be waiting for. */
async function testInFlightBudgetAtTheRoutes(): Promise<void> {
  section('Cost guards: a full in-flight budget is waited out, or asks to try again shortly');
  const full = (retryAfter: string): Response => refusedResponse(REFUSED.inFlight, { 'Retry-After': retryAfter });

  for (const route of ['clarify', 'rewrite'] as const) {
    let refusals = 1;
    const brief = rig((call) => {
      if (call.kind === 'policy') return allow();
      return refusals-- > 0 ? full('6') : reply();
    });
    eq(`${route}: waits as asked, then answers`, [(await brief.post(route)).status, brief.waits], [200, [6000]]);

    const long = rig((call) => (call.kind === 'policy' ? allow() : full('6')));
    const capture = captureLogs();
    const refused = await refusalOf(await long.post(route)).finally(() => capture.stop());
    eq(`${route}: still full after 18 s, the person is asked to try again in a few minutes`, [refused, long.waits], [[429, 'server_busy', REFUSAL_HINTS.server_busy_capacity], [6000, 6000, 6000]]);
    eq(`${route}: the row says so, and nothing is logged as exhausted credit`, [await long.ledger(), capture.records.filter((r) => r.errorKind === 'credit' || r.error === 'budget_exhausted').length], [[['error', 'server_busy']], 0]);
    for (let i = 0; i < 5; i++) await long.post(route);
    eq(`${route}: however often, it never opens the breaker or re-reads the credit`, [(await long.breaker.admit()).ok, long.lookups()], [true, 1]);
  }

  for (const route of ROUTES) {
    const atCheck = rig(() => full('60'));
    eq(`${route}: a safety check that can't be made in time says to try again in a moment`, await refusalOf(await atCheck.post(route)), [503, 'policy_unavailable', REFUSAL_HINTS.policy_unavailable]);
    eq(`${route}: ... and gives the daily unit back`, [await atCheck.ledger(), await atCheck.units(route)], [[['unavailable', 'policy_unavailable']], 0]);
  }

  const build = rig((call) => (call.kind === 'policy' ? allow() : full('25')));
  const events = (await readSseResponse(await build.post('generate'))).events.map((e) => e.data);
  const failure = events.at(-1) as Extract<GenerationEvent, { type: 'failure' }>;
  eq('generate: a build waits up to a minute, then asks to try again in a few minutes', [build.waits, failure.type, failure.reason], [[25_000, 25_000], 'failure', REFUSAL_HINTS.server_busy_capacity]);
  eq('generate: ... and its row says so', await build.ledger(), [['failed', 'provider_busy']]);
}

/** A key whose own daily limit is spent answers 403, which must read like an empty account. */
async function testSpentKeyLimitAtTheRoutes(): Promise<void> {
  section('Cost guards: a spent key limit (403) is out of budget, wherever it lands');
  for (const route of ROUTES) {
    const atCheck = rig(() => refusedResponse(REFUSED.spentKeyLimit));
    eq(`${route}: on the safety check`, await refusalOf(await atCheck.post(route)), [503, 'budget_exhausted', REFUSAL_HINTS.budget_exhausted]);
    await atCheck.post(route);
    eq(`${route}: ... and the next request reads the credit again`, atCheck.lookups(), 2);
  }
  for (const route of ['clarify', 'rewrite'] as const) {
    const later = rig((call) => (call.kind === 'policy' ? allow() : refusedResponse(REFUSED.spentKeyLimit)));
    eq(`${route}: on the call itself`, await refusalOf(await later.post(route)), [503, 'budget_exhausted', REFUSAL_HINTS.budget_exhausted]);
  }
}

/** The review's case: every provider under the short cap is out of capacity. */
async function testBusyCheapProviders(): Promise<void> {
  section('Cost guards: every provider under the price cap answering 429 refuses nobody and opens nothing');
  const answer = (call: Sent): Response => {
    if (call.capped) return refusedResponse(REFUSED.providersBusy);
    return call.kind === 'policy' ? allow() : reply();
  };
  const busy = rig(answer);
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) statuses.push((await busy.post(i % 2 ? 'rewrite' : 'clarify', `request ${i}`)).status);
  eq('four requests in a row are all answered', statuses, [200, 200, 200, 200]);
  eq('... each call sent under its cap, then without it', busy.sent.map((c) => c.capped), Array.from({ length: 16 }, (_, i) => i % 2 === 0));
  eq('... and the breaker stays closed', (await busy.breaker.admit()).ok, true);

  // An outage opened it; the cheap providers are still busy when it is time to probe.
  let down = true;
  const recovering = rig((call) => (down ? new Response(null, { status: 503 }) : answer(call)));
  for (let i = 0; i < 2; i++) await recovering.post('clarify', `outage ${i}`);
  check('setup: the outage opened the breaker', !(await recovering.breaker.admit()).ok);
  down = false;
  recovering.advance(60_000);
  recovering.sent.length = 0;
  eq('after an outage the probe has no cap, so busy cheap providers do not keep the breaker open', [(await recovering.breaker.admit()).ok, recovering.sent], [true, [{ kind: 'probe', capped: false }]]);
}

/** #275, #331: providers that take a call and never answer it. */
async function testSilentProviders(): Promise<void> {
  section('Cost guards: a provider that accepts a call and goes silent costs nobody a request');
  for (const route of ['clarify', 'rewrite'] as const) {
    await withFakeTime(async (time) => {
      const cheapOnesSilent = rig((call, signal) => {
        if (call.kind === 'policy') return allow();
        return call.capped ? heldOpenResponse(signal) : reply();
      });
      const answered = cheapOnesSilent.post(route);
      await time.until(() => cheapOnesSilent.sent.length === 2);
      await time.pass(15_000);
      eq(`${route}: silent under the price cap, it is answered after 15 s without it`, (await time.settled(answered)).status, 200);
    });

    await withFakeTime(async (time) => {
      const allSilent = rig((call, signal) => (call.kind === 'policy' ? allow() : heldOpenResponse(signal)));
      const refused = allSilent.post(route).then(refusalOf);
      for (const sent of [2, 3]) {
        await time.until(() => allSilent.sent.length === sent);
        await time.pass(15_000);
      }
      eq(`${route}: silent with and without it, the person hears so after 30 s, not 60`, await time.settled(refused), [503, 'provider_unavailable', REFUSAL_HINTS.provider_unavailable]);
    });
  }

  await withFakeTime(async (time) => {
    const down = rig((call, signal) => (call.kind === 'policy' ? allow() : heldOpenResponse(signal)), { breakerFailures: 2 });
    const stream = down.post('generate').then(readSseResponse);
    // The plan's call under the cap, without it, and once more by the pipeline.
    for (const sent of [2, 3, 4]) {
      await time.until(() => down.sent.length === sent);
      if (sent === 4) eq('generate: the plan silent with and without the cap is one failure to the breaker, not two', (await down.breaker.admit()).ok, true);
      await time.pass(15_000);
    }
    const terminal = (await time.settled(stream)).events.at(-1)?.data as Extract<GenerationEvent, { type: 'failure' }>;
    eq('generate: a build nobody answers ends in under a minute, as the provider being unavailable', [terminal.type, terminal.reason, terminal.cause], ['failure', REFUSAL_HINTS.provider_unavailable, 'provider_unavailable']);
    eq('generate: ... and its row says so', await down.ledger(), [['failed', 'provider_unavailable']]);
    eq('generate: ... and its two calls that no cap explains open a breaker set to two', (await down.breaker.admit()).ok, false);
  });
}

export async function runCostGuardsTests(): Promise<void> {
  await testBalanceFloorAtTheRoutes();
  await testInFlightBudgetAtTheRoutes();
  await testSpentKeyLimitAtTheRoutes();
  await testBusyCheapProviders();
  await testSilentProviders();
  invalidateCreditCache();
}
