/**
 * server/test/prompts.suite.ts — chain-2's suite: the model-client adapter's own contract (design
 * D3's "model id is a parameter" scenario, plus the "no live network" guards it depends on), and
 * the four prompt-assembly tripwires from spec "Prompt assembly has one source of truth per input"
 * (task 2.5). Registered into `server/test/acceptance.ts` alongside the other suites (task 7.5).
 *
 * It also owns the edit turn (spec "The edit turn sees the app it is changing", "The storage-surface
 * instruction and the drift check read one scanner", "Generation allocates burned field IDs above
 * the accumulated floor"): the builders directly, and — because "one scanner, two consumers" is a
 * property of the wiring, not of either end — one real `GenerationMachine` run whose fake check
 * stage records the `CheckContext` it was handed, asserted against the prompts the same run built.
 *
 * Deterministic throughout: every model call goes through `ScriptedModelClient` or an
 * `OpenRouterClient` wired to a fake `fetch` (never the real network), and the whole file passes
 * with `OPENROUTER_API_KEY` unset — it is never read here.
 *
 * chain-4 (public-generation-server) adds the content-policy rating-rule tripwires at the bottom
 * (spec content-policy "The 13+ content policy has one written source"): a missing document
 * section fails loudly, every system message that authors shipped source (rewrite, generate,
 * repair) carries the rating rule verbatim while the plan turn does not, and no copy of either
 * document section exists elsewhere in source.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { check, eq, caught, section } from './harness';
import { captureLogs } from './log-capture';
import { OpenRouterClient } from '../src/openrouter';
import type { FetchFn } from '../src/openrouter';
import { loadServerConfig } from '../src/config';
import { defaultModelRoster, isOutputLimitError, openRouterModelClient, type ModelCallLabel, type ModelDelta, type ModelRoster } from '../src/generation/model';
import { ScriptedModelClient } from './scripted-model';
import type { CapturedRequest } from './scripted-model';
import { loadSdkReference, loadFewShotExamples, loadPromptInputs, loadContentPolicyDocument, PromptInputError } from '../src/generation/prompts/inputs';
import type { PromptInputs } from '../src/generation/prompts/inputs';
import {
  buildRewriteMessages,
  buildClarifyMessages,
  buildPlanMessages,
  buildGenerateMessages,
  buildRepairMessages,
  CURRENT_SOURCE_HEADING,
  SOURCE_INCLUDED_CLAIM,
  STORAGE_LOCATIONS_HEADING,
  IDENTITY_CONTINUITY,
  MINIMAL_EDIT_RULE,
  MINI_APP_LIMITS,
  CLARIFY_OPTION_MAX_CHARS,
  TILE_IDENTITY_SECTION,
  type MiniAppLimit,
  type PromptPlan,
} from '../src/generation/prompts';
import { CAPABILITY_EXPORTS, type CapabilityExportRow } from '../../checks/contract';
import { GenerationMachine, type CheckContext, type CheckStage } from '../src/generation/machine';
import { parseJsonBlock } from '../src/generation/json-block';
import { runStaticChecks } from '../../checks/index';
import { FIELD_TYPES } from '../../src/host/storage-engine/contract';
import type { AppliedSchema } from '../../src/host/storage-engine/schema';
import { COPY } from '../../src/host/launcher/copy';
import { TINT_NAMES } from '../../src/design/tokens';
import { CHROME_NAMES, GLYPH_GROUPS, GLYPH_NAMES } from '../../src/design/icons/names';
import { HAPTIC_KINDS, SOUND_NAMES } from '../../src/host/bridge/contract';
import { createBuildStage } from '../src/generation/stages/build';
import { ClarifyLimit, ClarifyQuestion, type Clarification, type GenerateRequest, type RewriteRequest, type Diagnostic, type GenerationEvent } from '@whim/contract';

const repoRoot = path.resolve(process.cwd());

/** Drains a `ModelDelta` stream into its text, in arrival order — reasoning deltas included, since
 *  every call site here either doesn't care about the content (draining to unblock `usage`) or
 *  compares against a text-only fixture (no test in this file scripts a reasoning delta). */
async function drain(iter: AsyncIterable<ModelDelta>): Promise<string[]> {
  const out: string[] = [];
  for await (const delta of iter) out.push(delta.text);
  return out;
}

// ── §Model client adapter ─────────────────────────────────────────────────────

function makeSseFetch(frames: string[], captureCall?: (call: { url: string; init?: RequestInit }) => void): FetchFn {
  return async (input, init) => {
    captureCall?.({ url: String(input), init });
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

const SUCCESS_FRAMES = [
  'data: {"id":"gen-adapter-1","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
  'data: {"id":"gen-adapter-1","choices":[{"delta":{}}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n',
  'data: [DONE]\n\n',
];

async function testModelClientAdapter(): Promise<void> {
  section('Model client adapter (openRouterModelClient) — fake transport, no live network');

  // A full ModelRequest through the adapter: every field `openRouterModelClient` claims to map
  // (design D3's "thin pass-through") must actually reach the outgoing body, and the abort signal
  // must reach the transport by identity — not just the one field (model id) a narrower test would
  // catch a dropped `reasoning` from missing entirely.
  {
    const controller = new AbortController();
    let captured: { url: string; init?: RequestInit } | undefined;
    const openRouter = new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES, (call) => { captured = call; }));
    const client = openRouterModelClient(openRouter);
    const { deltas } = client.stream(
      {
        model: 'test-vendor/engineer-model',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning: 'on',
        role: 'generate',
      },
      controller.signal,
    );
    await drain(deltas);

    check('adapter: request captured', captured !== undefined);
    const body = JSON.parse((captured?.init?.body as string) ?? '{}') as Record<string, unknown>;
    eq('adapter: model id passthrough is verbatim', body.model, 'test-vendor/engineer-model');
    eq('adapter: reasoning:\'on\' reaches the wire as {enabled:true}', body.reasoning, { enabled: true });
    check('adapter: abort signal forwarded by identity', captured?.init?.signal === controller.signal);
    check('adapter: the role label never reaches the wire body', !('role' in body));
  }

  // The negative of the reasoning case: `default` (the rewrite/clarify shape) never asks for it.
  {
    let captured: { url: string; init?: RequestInit } | undefined;
    const openRouter = new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES, (call) => { captured = call; }));
    const client = openRouterModelClient(openRouter);
    const { deltas } = client.stream({ model: 'x/y', messages: [{ role: 'user', content: 'hi' }], reasoning: 'default', role: 'rewrite' });
    await drain(deltas);
    const body = JSON.parse((captured?.init?.body as string) ?? '{}') as Record<string, unknown>;
    check('adapter: reasoning:\'default\' never asks the provider for it', !('reasoning' in body));
  }

  // Every kind of call states its output cap and runs under its class's price cap (cost-guardrails D3, D4).
  {
    const short = { prompt: 0.1, completion: 0.3 };
    const code = { prompt: 0.3, completion: 1 };
    const expected: Record<ModelCallLabel, { max_tokens: number; max_price: typeof short | undefined }> = {
      policy: { max_tokens: 48, max_price: short },
      clarify: { max_tokens: 2000, max_price: short },
      rewrite: { max_tokens: 2005, max_price: short },
      summary: { max_tokens: 800, max_price: short },
      plan: { max_tokens: 8000, max_price: short },
      probe: { max_tokens: 1, max_price: undefined },
      generate: { max_tokens: 64_000, max_price: code },
      repair: { max_tokens: 24_000, max_price: code },
    };
    for (const role of Object.keys(expected) as ModelCallLabel[]) {
      let captured: { url: string; init?: RequestInit } | undefined;
      const openRouter = new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES, (call) => { captured = call; }), { maxPrice: { short, code } });
      await drain(openRouterModelClient(openRouter).stream({ model: 'x/y', messages: [{ role: 'user', content: 'hi' }], reasoning: 'off', role }).deltas);
      const body = JSON.parse((captured?.init?.body as string) ?? '{}') as { max_tokens?: number; provider?: { max_price?: unknown } };
      eq(`adapter: a ${role} call sends its max_tokens and price cap`, { max_tokens: body.max_tokens, max_price: body.provider?.max_price }, expected[role]);
    }
  }

  // A rewrite repeats the request up to three times (asks, prompt, plan), so its limit grows with it: the longest allowed prompt must
  // fit in the language that takes the most tokens (Amharic, 0.744 a byte, measured 2026-12-28).
  {
    const { maxPromptBytes } = loadServerConfig({});
    const rewriteLimit = async (user: string): Promise<number> => {
      let captured: { url: string; init?: RequestInit } | undefined;
      const openRouter = new OpenRouterClient(makeSseFetch(SUCCESS_FRAMES, (call) => { captured = call; }));
      const messages = [{ role: 'system' as const, content: 'S'.repeat(9000) }, { role: 'user' as const, content: user }];
      await drain(openRouterModelClient(openRouter).stream({ model: 'x/y', messages, reasoning: 'off', role: 'rewrite' }).deltas);
      return (JSON.parse(captured?.init?.body as string) as { max_tokens: number }).max_tokens;
    };
    const longest = 'በ'.repeat(Math.floor(maxPromptBytes / 3));
    const limit = await rewriteLimit(longest);
    check('adapter: the longest allowed Amharic prompt can be rewritten: asks, prompt and plan', limit >= 3 * 0.744 * maxPromptBytes, String(limit));
    eq('adapter: the same bytes of Russian get the same room', await rewriteLimit('п'.repeat(maxPromptBytes / 2)), 2000 + 2.25 * maxPromptBytes);
    eq('adapter: the limit has a ceiling whatever is sent beside the prompt', await rewriteLimit('a'.repeat(65_536)), 40_000);
  }

  // A cut-off answer fails every call but the two that can use one.
  {
    const cutOff = ['data: {"id":"g","choices":[{"index":0,"delta":{"content":"half"},"finish_reason":"length"}]}\n\n'];
    const failed: string[] = [];
    for (const role of ['policy', 'clarify', 'rewrite', 'summary', 'plan', 'generate', 'repair', 'probe'] as const) {
      const { deltas, usage } = openRouterModelClient(new OpenRouterClient(makeSseFetch(cutOff))).stream({ model: 'x/y', messages: [{ role: 'user', content: 'hi' }], reasoning: 'off', role });
      usage.catch(() => undefined);
      if (isOutputLimitError(await caught(async () => { await drain(deltas); }))) failed.push(role);
    }
    eq('adapter: an answer cut off at the limit fails the call, except the classifier and the probe', failed, ['clarify', 'rewrite', 'summary', 'plan', 'generate', 'repair']);
  }
}

// ── §Prompt input loading ─────────────────────────────────────────────────────

async function testPromptInputLoading(): Promise<void> {
  section('Prompt inputs — load from disk, fail loudly when missing');

  const reference = loadSdkReference(repoRoot);
  check('sdk reference: non-empty', reference.trim().length > 0);

  const examples = loadFewShotExamples(repoRoot);
  check('few-shot: non-empty curated list', examples.length > 0);
  check('few-shot: excludes latency-probe.app.tsx', !examples.some((e) => e.name === 'latency-probe.app.tsx'));
  check('few-shot: excludes the adversarial/ subdirectory', !examples.some((e) => e.name.includes('/')));

  const missingRefErr = await caught(async () => { loadSdkReference('/nonexistent-whim-root'); });
  check('sdk reference: missing input fails loudly', missingRefErr instanceof PromptInputError);

  const missingFixturesErr = await caught(async () => { loadFewShotExamples('/nonexistent-whim-root'); });
  check('few-shot: missing fixtures dir fails loudly', missingFixturesErr instanceof PromptInputError);
}

// ── §Message builders — no empty required section ─────────────────────────────

const PLAN: PromptPlan = {
  screens: [{ name: 'Home', purpose: 'the only screen' }],
  initial: 'Home',
  state: ['count'],
  capabilities: [],
  storageKeys: [],
};

const NEW_APP_REQUEST: GenerateRequest = { prompt: 'a tip splitter' };
const EDIT_REQUEST: GenerateRequest = {
  prompt: 'add a dark mode toggle',
  app: { source: 'export default {};', manifest: { capabilities: [] }, schema: {} },
};

function assertNonEmptyMessages(label: string, messages: { role: string; content: string }[]): void {
  check(`${label}: at least one message`, messages.length > 0);
  for (const m of messages) {
    check(`${label}: ${m.role} message is non-empty`, m.content.trim().length > 0);
  }
}

/** proposed-app-name: the rewrite turn proposes a new app's name, the generate turn uses it. */
function testAppNameInPrompts(): void {
  section('Prompts — a new app is named on its plan, and the generator is held to that name');

  const inputs = loadPromptInputs(repoRoot);
  const all = (messages: { content: string }[]): string => messages.map((m) => m.content).join('\n');
  const asksForName = (app?: RewriteRequest['app']): boolean => all(buildRewriteMessages({ request: { prompt: 'a timer', app } })).includes('"name": string');
  eq('a new app’s rewrite is asked for a name, a change’s is not', [asksForName(), asksForName({ name: 'Tea' })], [true, false]);
  check('  ... of at most 24 characters', all(buildRewriteMessages({ request: { prompt: 'a timer' } })).includes('24 characters'));

  const NAME = 'Pour "Timer"';
  const told = (request: GenerateRequest): boolean => all(buildGenerateMessages({ request, plan: PLAN, schemaContext: '' }, inputs)).includes(`called ${JSON.stringify(NAME)}`);
  const app = { manifest: {}, schema: {} };
  eq('the generate turn is told the name, quoted; a change is told none', [told({ prompt: 'a timer', name: NAME }), told({ prompt: 'a timer', name: NAME, app })], [true, false]);
  eq('without a name the generate prompt says nothing of one', all(buildGenerateMessages({ request: { prompt: 'a timer' }, plan: PLAN, schemaContext: '' }, inputs)).includes('The app is called'), false);
}

async function testMessageBuilders(): Promise<void> {
  section('Prompt message builders — required sections are never empty');

  const inputs = loadPromptInputs(repoRoot);

  const rewriteMessages = buildRewriteMessages({ request: { prompt: 'a timer' } });
  assertNonEmptyMessages('rewrite', rewriteMessages);
  check('rewrite: user message carries the prompt verbatim', rewriteMessages.some((m) => m.content === 'a timer'));

  // ── rewrite: the app an edit is changing (spec "A rewrite for an edit carries the app it is
  // changing"). `app` present ⇒ this describes a CHANGE to an existing app; absent ⇒ a new app.
  const editRewriteMessages = buildRewriteMessages({
    request: {
      prompt: 'add a streak count',
      app: { name: 'Habit Tracker', collections: [{ name: 'Completions', fields: ['Date', 'Note'] }] },
    },
  });
  assertNonEmptyMessages('rewrite (edit)', editRewriteMessages);
  const editRewriteUser = editRewriteMessages.find((m) => m.role === 'user')?.content ?? '';
  check('rewrite (edit): the prompt still reaches the user message', editRewriteUser.includes('add a streak count'));
  check('rewrite (edit): the app’s current name reaches the prompt', editRewriteUser.includes('Habit Tracker'));
  check(
    'rewrite (edit): the concepts it already keeps reach the prompt',
    editRewriteUser.includes('Completions') && editRewriteUser.includes('Date, Note'),
  );
  const newAppRewriteUser = rewriteMessages.find((m) => m.role === 'user')?.content ?? '';
  check(
    'rewrite (new app): no continuity language at all — the user message is the prompt and nothing else',
    newAppRewriteUser === 'a timer',
  );
  const storeNothingRewriteUser =
    buildRewriteMessages({ request: { prompt: 'make it blue', app: { name: 'Tip Splitter' } } }).find(
      (m) => m.role === 'user',
    )?.content ?? '';
  check(
    'rewrite (edit, no collections): names the app but renders no dangling "keeps track of" heading',
    storeNothingRewriteUser.includes('Tip Splitter') && !storeNothingRewriteUser.includes('keeps track of'),
  );

  // ── clarify: an edit carries the app it is changing, and never asks what the app already is
  // (spec-parallel to the rewrite edit case above — same AppContext, same "this is settled" facts).
  const clarifyNewApp = buildClarifyMessages({ request: { prompt: 'a water tracker' } });
  assertNonEmptyMessages('clarify (new app)', clarifyNewApp);
  const clarifyNewAppUser = clarifyNewApp.find((m) => m.role === 'user')?.content ?? '';
  check(
    'clarify (new app): the user message is the bare prompt, no continuity language',
    clarifyNewAppUser === 'a water tracker',
  );

  const clarifyEdit = buildClarifyMessages({
    request: {
      prompt: 'add a fruit tea section',
      app: {
        name: 'Tea Menu',
        collections: [{ name: 'Teas', fields: ['Name', 'Category'] }],
        description: 'A menu app that lists teas by category.',
      },
    },
  });
  assertNonEmptyMessages('clarify (edit)', clarifyEdit);
  const clarifyEditUser = clarifyEdit.find((m) => m.role === 'user')?.content ?? '';
  check('clarify (edit): the prompt still reaches the user message', clarifyEditUser.includes('add a fruit tea section'));
  check('clarify (edit): the app name reaches the prompt', clarifyEditUser.includes('Tea Menu'));
  check('clarify (edit): what it already keeps reaches the prompt', clarifyEditUser.includes('Teas') && clarifyEditUser.includes('Name, Category'));
  check('clarify (edit): the description reaches the prompt', clarifyEditUser.includes('A menu app that lists teas by category.'));

  const planMessages = buildPlanMessages({ request: NEW_APP_REQUEST, schemaContext: '' });
  assertNonEmptyMessages('plan (new app)', planMessages);

  const planReaskMessages = buildPlanMessages({
    request: EDIT_REQUEST,
    schemaContext: "collection 'notes': new field IDs start above 7",
    priorFailureReason: 'initial screen "Missing" is not declared',
  });
  assertNonEmptyMessages('plan (re-ask, edit)', planReaskMessages);
  check(
    'plan: re-ask carries the prior failure reason',
    planReaskMessages.some((m) => m.content.includes('initial screen "Missing" is not declared')),
  );
  check(
    'plan: schema context reaches the prompt',
    planReaskMessages.some((m) => m.content.includes('new field IDs start above 7')),
  );

  const generateMessages = buildGenerateMessages({ request: NEW_APP_REQUEST, plan: PLAN, schemaContext: '' }, inputs);
  assertNonEmptyMessages('generate', generateMessages);
  check('generate: sdk reference reaches the system message verbatim', generateMessages.some((m) => m.content.includes(inputs.sdkReference)));
  check(
    'generate: every few-shot example reaches the system message',
    inputs.fewShotExamples.every((ex) => generateMessages.some((m) => m.content.includes(ex.source))),
  );

  const diagnostics: Diagnostic[] = [
    { kind: 'raw_timer', severity: 'error', message: 'raw setTimeout', hint: 'use delay/interval instead' },
    { kind: 'unused_capability', severity: 'warning', message: 'cues declared but unused', hint: 'remove it or use it' },
  ];
  const repairMessages = buildRepairMessages(
    { request: EDIT_REQUEST, plan: PLAN, currentSource: 'export default {};', diagnostics, schemaContext: '' },
    inputs,
  );
  assertNonEmptyMessages('repair', repairMessages);
  check('repair: current source reaches the prompt', repairMessages.some((m) => m.content.includes('export default {};')));
  check('repair: diagnostics reach the prompt verbatim (kind)', repairMessages.some((m) => m.content.includes('raw_timer')));
  check('repair: diagnostics reach the prompt verbatim (hint)', repairMessages.some((m) => m.content.includes('use delay/interval instead')));
}

// ── §The edit turn — what an edit prompt does and does not claim ─────────────

/** A previous version that reads one kv key and one record collection through the real `vc-sdk`
 *  binding the scanner resolves — the source of truth for both continuity assertions below. */
const PREVIOUS_SOURCE = [
  "import { defineApp, storage } from 'vc-sdk';",
  "const history = storage.kv.get('habitCompletionHistory');",
  "const done = storage.records.list('Completions');",
  "export default defineApp({ name: 'Habits', initial: 'Home', screens: {} });",
].join('\n');

/** Accumulated union with a single collection whose highest burned ordinal is 7 (spec scenario
 *  "The floor reaches the model"). Shaped as the storage engine's `AppliedSchema`, since that is
 *  what `burnedIdFloor` reads. */
const APPLIED_SCHEMA: AppliedSchema = {
  collections: [
    {
      id: 'c1',
      active: [
        { id: 'f1', type: 'text' },
        { id: 'f7', type: 'int' },
      ],
      retired: [],
    },
  ],
};

const EDIT_WITH_SOURCE: GenerateRequest = {
  prompt: 'add a streak counter',
  app: {
    source: PREVIOUS_SOURCE,
    manifest: { capabilities: ['storage'] },
    schema: {},
    appliedSchema: APPLIED_SCHEMA,
  },
};

const EDIT_WITHOUT_SOURCE: GenerateRequest = {
  prompt: 'add a streak counter',
  app: { manifest: { capabilities: ['storage'] }, schema: {}, appliedSchema: APPLIED_SCHEMA },
};

const SURFACE_LIST = ['- kv key "habitCompletionHistory"', '- record collection "Completions"'].join('\n');

function userContent(messages: { role: string; content: string }[]): string {
  return messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
}

async function testEditTurnPrompt(): Promise<void> {
  section('The edit turn — current source, identity continuity, storage locations');

  const inputs = loadPromptInputs(repoRoot);

  // Presence/absence of the three section markers across every case — never the full sentence
  // around them, so a reword of the instruction text doesn't fail this test.
  const withSource = userContent(
    buildGenerateMessages(
      { request: EDIT_WITH_SOURCE, plan: PLAN, schemaContext: '', storageSurface: SURFACE_LIST },
      inputs,
    ),
  );
  check('generate (edit): the current-source block holds the source verbatim', withSource.includes(`${CURRENT_SOURCE_HEADING}\n${PREVIOUS_SOURCE}`));
  check('generate (edit): the prompt claims the source is included — and it is', withSource.includes(SOURCE_INCLUDED_CLAIM));
  check('generate (edit): identity continuity is carried', withSource.includes(IDENTITY_CONTINUITY));
  check('generate (edit): the turn is told to change only what the request needs (#106)', withSource.includes(MINIMAL_EDIT_RULE));
  check('generate (edit): both storage locations are named', withSource.includes('habitCompletionHistory') && withSource.includes('Completions'));
  check('generate (edit): the storage-locations section is rendered', withSource.includes(STORAGE_LOCATIONS_HEADING));

  // Source absent (or failed pre-flight): the honest-regeneration path, unchanged — and no claim
  // that source is included, because it is not.
  const withoutSource = userContent(
    buildGenerateMessages({ request: EDIT_WITHOUT_SOURCE, plan: PLAN, schemaContext: '' }, inputs),
  );
  check('generate (edit, no source): no current-source block', !withoutSource.includes(CURRENT_SOURCE_HEADING));
  check('generate (edit, no source): no claim that source is included', !withoutSource.includes(SOURCE_INCLUDED_CLAIM));
  check('generate (edit, no source): the honest-regeneration instruction survives', withoutSource.includes('Regenerate it honestly from the manifest and schema'));
  check('generate (edit, no source): no storage-locations section', !withoutSource.includes(STORAGE_LOCATIONS_HEADING));
  check('generate (edit, no source): nothing to leave alone, so no such rule', !withoutSource.includes(MINIMAL_EDIT_RULE));
  check('generate (edit, no source): identity continuity still applies', withoutSource.includes(IDENTITY_CONTINUITY));

  // A new app is unconstrained: none of the continuity markers.
  const newApp = userContent(buildGenerateMessages({ request: NEW_APP_REQUEST, plan: PLAN, schemaContext: '' }, inputs));
  check('generate (new app): no current-source block', !newApp.includes(CURRENT_SOURCE_HEADING));
  check('generate (new app): no storage-locations section', !newApp.includes(STORAGE_LOCATIONS_HEADING));
  check('generate (new app): no change-only-this rule', !newApp.includes(MINIMAL_EDIT_RULE));
  check('generate (new app): no identity-continuity section', !newApp.includes(IDENTITY_CONTINUITY));

  // The plan turn does not render the source (design D2) — so it must not claim to.
  const planUser = userContent(buildPlanMessages({ request: EDIT_WITH_SOURCE, schemaContext: '', storageSurface: SURFACE_LIST }));
  check('plan (edit): the turn is held to the same change-only-this rule as the code turn (#106)', planUser.includes(MINIMAL_EDIT_RULE));
  for (const [what, request] of [['edit, no source', EDIT_WITHOUT_SOURCE], ['new app', NEW_APP_REQUEST]] as const) {
    check(`plan (${what}): no change-only-this rule`, !userContent(buildPlanMessages({ request, schemaContext: '' })).includes(MINIMAL_EDIT_RULE));
  }
  check('plan (edit): no current-source block', !planUser.includes(CURRENT_SOURCE_HEADING));
  check('plan (edit): does not claim the source is included', !planUser.includes(SOURCE_INCLUDED_CLAIM));
  check('plan (edit): still names the storage locations', planUser.includes('habitCompletionHistory'));
}

// ── §Schema context and the one-scan threading, through a real machine run ───

const EDIT_ROSTER: ModelRoster = defaultModelRoster('vendor/rewrite-1', 'vendor/engineer-1');
const FAKE_PROMPT_INPUTS: PromptInputs = { sdkReference: 'fake sdk reference', fewShotExamples: [] };

const EDIT_PLAN_JSON = JSON.stringify({
  screens: [{ name: 'Home', purpose: 'the only screen' }],
  initial: 'Home',
  state: [],
  capabilities: ['storage'],
  storageKeys: ['habitCompletionHistory'],
});

async function drainEvents(iter: AsyncIterable<GenerationEvent>): Promise<GenerationEvent[]> {
  const events: GenerationEvent[] = [];
  for await (const event of iter) events.push(event);
  return events;
}

async function testEditTurnThreading(): Promise<void> {
  section('Edit context — one scan per run, fed to both the prompts and the check stage');

  const scripted = new ScriptedModelClient(EDIT_ROSTER, [
    { role: 'plan', deltas: [EDIT_PLAN_JSON] },
    { role: 'engineer', deltas: ['// candidate 1'] },
    { role: 'repair', deltas: ['// candidate 2'] },
  ]);

  // Every candidate fails its check, so the run is plan → generate → repair → failure: two check
  // calls with nothing else to configure, and build/run provably never reached.
  const seen: CheckContext[] = [];
  const failingCheck: CheckStage = {
    check: (_source, ctx) => {
      seen.push(ctx);
      return {
        diagnostics: [{ kind: 'raw_timer', severity: 'error', message: 'raw setTimeout', hint: 'use delay/interval instead' }],
      };
    },
  };

  const machine = new GenerationMachine({
    model: scripted,
    roster: EDIT_ROSTER,
    promptInputs: FAKE_PROMPT_INPUTS,
    check: failingCheck,
    build: { build: () => { throw new Error('build must not run: every candidate failed its check'); } },
    run: { run: () => { throw new Error('run must not run: every candidate failed its check'); } },
    clock: { now: () => 0 },
    bounds: { repairAttempts: 1 },
  });

  const capture = captureLogs();
  let events: GenerationEvent[];
  try {
    events = await drainEvents(machine.run(EDIT_WITH_SOURCE));
  } finally {
    capture.stop();
  }

  eq('machine: the run ended on its own terms', events.at(-1)?.type, 'failure');
  eq('machine: the check stage saw both candidates', seen.length, 2);
  const baseline = seen[0]?.previousSurface;
  check('machine: the check stage gets the previous source\'s kv key as its drift baseline', baseline?.kvKeys.some((k) => k.name === 'habitCompletionHistory') === true);
  check('machine: the check stage gets the previous source\'s collection too', baseline?.collections.some((c) => c.name === 'Completions') === true);
  check(
    'machine: the source is scanned ONCE per run, not once per candidate',
    baseline !== undefined && seen[1]?.previousSurface === baseline,
  );

  const turns = scripted.requests as CapturedRequest[];
  eq('machine: plan, generate and one repair turn were requested', turns.length, 3);
  const planUser = userContent(turns[0]?.request.messages ?? []);
  const generateUser = userContent(turns[1]?.request.messages ?? []);
  const repairUser = userContent(turns[2]?.request.messages ?? []);

  check('machine: the generate turn carries the pre-flighted source verbatim', generateUser.includes(PREVIOUS_SOURCE));
  // The scenario the whole change rests on: the prompt's list and the checker's baseline are the
  // SAME scan, so the harness cannot teach one set of locations and enforce another.
  const baselineNames = [...(baseline?.kvKeys ?? []), ...(baseline?.collections ?? [])].map((r) => r.name);
  check('machine: sanity — the baseline named something', baselineNames.length === 2);
  check(
    'machine: every location the checker will demand is named in the generate prompt',
    baselineNames.every((name) => generateUser.includes(name)),
  );
  check('machine: the plan turn is fed the same list', baselineNames.every((name) => planUser.includes(name)));

  // §schema context (spec "Generation allocates burned field IDs above the accumulated floor").
  check('machine: the generate prompt states the numeric floor', generateUser.includes('new field IDs start above 7'));
  check('machine: the repair prompt states the numeric floor', repairUser.includes('new field IDs start above 7'));
  check('machine: the floor is stated per collection', generateUser.includes('collection "c1": new field IDs start above 7'));
  check('machine: the prompt asks the model to keep existing IDs (identity continuity is carried)', generateUser.includes(IDENTITY_CONTINUITY));
  check('machine: no avoid-these-IDs instruction survives', !/do not reuse/i.test(generateUser) && !/do not reuse/i.test(repairUser));
}

async function testDeclaredFieldsThreading(): Promise<void> {
  section('Declared fields — the check stage gets them, and the floor the prompt states counts them');

  const scripted = new ScriptedModelClient(EDIT_ROSTER, [
    { role: 'plan', deltas: [EDIT_PLAN_JSON] },
    { role: 'engineer', deltas: ['// candidate 1'] },
  ]);
  const seen: CheckContext[] = [];
  const machine = new GenerationMachine({
    model: scripted,
    roster: EDIT_ROSTER,
    promptInputs: FAKE_PROMPT_INPUTS,
    check: {
      check: (_source, ctx) => {
        seen.push(ctx);
        return { diagnostics: [{ kind: 'raw_timer', severity: 'error', message: 'raw setTimeout', hint: 'use delay/interval instead' }] };
      },
    },
    build: { build: () => { throw new Error('build must not run: the candidate failed its check'); } },
    run: { run: () => { throw new Error('run must not run: the candidate failed its check'); } },
    clock: { now: () => 0 },
    bounds: { repairAttempts: 0 },
  });
  const declaredFields = [{ collection: 'c1', id: 'f9', type: 'int' as const }, { collection: 'c4', id: 'f1', type: 'text' as const }, { collection: 'c4', id: 'f2', type: 'int' as const }];
  const schema = { schemaVersion: 1, collections: { Tags: { id: 'c4', tombstones: [], fields: { label: { id: 'f1', type: 'text' }, uses: { id: 'f2', type: 'int', default: 0 } } } } };
  const request: GenerateRequest = { ...EDIT_WITH_SOURCE, app: { ...EDIT_WITH_SOURCE.app!, schema, declaredFields } };

  const capture = captureLogs();
  try {
    await drainEvents(machine.run(request));
  } finally {
    capture.stop();
  }

  eq('machine: the check stage gets the declared fields', seen[0]?.declaredFields, declaredFields);
  eq('machine: the check stage gets the schema of the version being changed', seen[0]?.baseSchema, schema);
  const generateUser = userContent((scripted.requests as CapturedRequest[])[1]?.request.messages ?? []);
  check('machine: only the field that version declares without a default is said to need none', generateUser.includes('a default, except f1: the current version declares'));
  check('machine: the stated floor counts a declared field above the applied schema’s', generateUser.includes('collection "c1": new field IDs start above 9'));
  check('machine: the declared fields are named to the model', generateUser.includes('"id":"f9"'));
  check('machine: a new collection is sent past the one only a saved version declares', generateUser.includes('a new collection takes the next free collection ID, "c5"'));
  check(
    'machine: only that collection may be reused as itself, with all its fields and defaults',
    generateUser.includes('- collection "c4" is declared by a saved version') && !generateUser.includes('- collection "c1" is declared by a saved version'),
  );
}

// ── §Tripwire 1: every vc-sdk runtime value export is documented ─────────────

function hasExportModifier(node: ts.Node): boolean {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function exportedVariableNames(stmt: ts.VariableStatement): string[] {
  return stmt.declarationList.declarations.filter((decl) => ts.isIdentifier(decl.name)).map((decl) => (decl.name as ts.Identifier).text);
}

function exportedNamedExportNames(stmt: ts.ExportDeclaration): string[] {
  if (stmt.isTypeOnly || !stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) return [];
  return stmt.exportClause.elements.filter((el) => !el.isTypeOnly).map((el) => el.name.text);
}

/** Runtime VALUE export names of one top-level statement, or `[]` if it exports no value (a type,
 *  an interface, or nothing). */
function exportedValueNames(stmt: ts.Statement): string[] {
  if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) return exportedVariableNames(stmt);
  if (ts.isFunctionDeclaration(stmt) && hasExportModifier(stmt) && stmt.name) return [stmt.name.text];
  if (ts.isExportDeclaration(stmt)) return exportedNamedExportNames(stmt);
  return [];
}

/** Runtime VALUE export names of `src/sdk/index.tsx` (the `vc-sdk` barrel) — syntactic only (no
 *  type-checker), mirroring `checks/internal/parse.ts`'s syntax-only discipline. Skips every
 *  type-only export (`export type ...`, `export interface`, per-specifier `export { type X }`). */
function vcSdkValueExportNames(): string[] {
  const sdkPath = path.join(repoRoot, 'src', 'sdk', 'index.tsx');
  const source = fs.readFileSync(sdkPath, 'utf8');
  const sourceFile = ts.createSourceFile(sdkPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  return sourceFile.statements.flatMap(exportedValueNames);
}

/** `word` appears in `text` as a whole word. */
function mentions(text: string, word: string): boolean {
  return new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text);
}

/** What the reference must reflect: the barrel's runtime exports, and which of them and which
 *  component props the SDK marks `@deprecated` (read from the SDK source, never listed here). */
interface SdkSurface {
  exports: string[];
  deprecatedExports: string[];
  deprecatedProps: { component: string; prop: string }[];
}

function isDeprecated(node: ts.Node): boolean {
  const tagged = (n: ts.Node) => ts.getJSDocTags(n).some((tag) => tag.tagName.text === 'deprecated');
  if (ts.isVariableStatement(node)) return node.declarationList.declarations.some(tagged);
  return tagged(node);
}

/** The `@deprecated` members of a `<Component>Props` interface, or none for any other statement. */
function deprecatedPropsOf(stmt: ts.Statement): { component: string; prop: string }[] {
  if (!ts.isInterfaceDeclaration(stmt) || !stmt.name.text.endsWith('Props')) return [];
  const component = stmt.name.text.slice(0, -'Props'.length);
  return stmt.members
    .filter((member) => member.name !== undefined && ts.isIdentifier(member.name) && isDeprecated(member))
    .map((member) => ({ component, prop: (member.name as ts.Identifier).text }));
}

function sdkSurface(): SdkSurface {
  const sdkDir = path.join(repoRoot, 'src', 'sdk');
  const statements = fs
    .readdirSync(sdkDir)
    .filter((name) => /\.tsx?$/.test(name))
    .flatMap((file) => {
      const full = path.join(sdkDir, file);
      return [...ts.createSourceFile(full, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX).statements];
    });
  const deprecatedDeclarations = new Set(statements.filter(isDeprecated).flatMap(exportedValueNames));
  const exports = vcSdkValueExportNames();
  return {
    exports,
    deprecatedExports: exports.filter((name) => deprecatedDeclarations.has(name)),
    deprecatedProps: statements.flatMap(deprecatedPropsOf),
  };
}

/** Everything wrong with `reference` as a description of `surface`: an undocumented export, a
 *  deprecated export or prop taught outside the `Deprecated` section or missing from it, and the
 *  theming the design system removed (spec "The reference has no stale theming"). */
function referenceSurfaceProblems(reference: string, surface: SdkSurface): string[] {
  const deprecatedSection = markdownSection(reference, /^#{2,4} Deprecated\b/) ?? '';
  const body = reference.replace(deprecatedSection, '');
  const current = surface.exports.filter((name) => !surface.deprecatedExports.includes(name));
  const deprecated = [
    ...surface.deprecatedExports.map((name) => ({ what: `deprecated export "${name}"`, words: [name], taught: name })),
    ...surface.deprecatedProps.map(({ component, prop }) => ({ what: `deprecated prop "${component} ${prop}"`, words: [component, prop], taught: prop })),
  ];
  return [
    ...current.filter((name) => !mentions(body, name)).map((name) => `export "${name}" is not documented`),
    ...deprecated.filter((d) => mentions(body, d.taught)).map((d) => `${d.what} is taught outside the Deprecated section`),
    ...deprecated.filter((d) => !d.words.every((word) => mentions(deprecatedSection, word))).map((d) => `${d.what} is missing from the Deprecated section`),
    ...['tileColor', 'preset', 'presets'].filter((stale) => mentions(reference, stale)).map((stale) => `removed theming "${stale}" is documented`),
  ];
}

async function testExportsDocumented(): Promise<void> {
  section('Tripwire: docs/sdk-reference.md documents every vc-sdk export, and deprecated ones only as deprecated');

  const reference = loadSdkReference(repoRoot);
  const surface = sdkSurface();
  check('vc-sdk barrel: at least one value export found (sanity)', surface.exports.length > 5);
  check(
    'sanity: the scan finds the SDK’s deprecated export and deprecated props',
    surface.deprecatedExports.length > 0 && surface.deprecatedProps.length > 0,
    JSON.stringify({ exports: surface.deprecatedExports, props: surface.deprecatedProps }),
  );
  eq('docs/sdk-reference.md matches the SDK surface', referenceSurfaceProblems(reference, surface), []);

  // Each a reference (or surface) that claims something false; each must be caught.
  const [oldExport] = surface.deprecatedExports;
  const [oldProp] = surface.deprecatedProps;
  const caughtWith = (doc: string, claim: string, s: SdkSurface = surface) => referenceSurfaceProblems(doc, s).some((p) => p.includes(claim));
  check('non-vacuity: a deprecated export taught in the body is caught', caughtWith(reference.replace('## 2. Layout', `## 2. Layout\n\nTitles: \`${oldExport}\`.`), 'taught outside'));
  check('non-vacuity: a reference with no Deprecated section is caught', caughtWith(reference.replace(/^## Deprecated\b/m, '## Old names'), 'missing from the Deprecated section'));
  check('non-vacuity: a deprecated prop taught in the body is caught', caughtWith(reference.replace('## 2. Layout', `## 2. Layout\n\n\`${oldProp.prop}\` rounds a ${oldProp.component}.`), `"${oldProp.component} ${oldProp.prop}" is taught`));
  check('non-vacuity: an export the reference never names is caught', caughtWith(reference, '"Carousel" is not documented', { ...surface, exports: [...surface.exports, 'Carousel'] }));
  check('non-vacuity: a documented tileColor is caught', caughtWith(`${reference}\n\`tileColor: '#0369a1'\`\n`, 'tileColor'));
}

// ── §Tripwire 1c: the name lists the reference must spell out match their modules ──────────

/** The backticked names after `label` up to the end of that sentence. */
function namesAfter(reference: string, label: string): string[] {
  const start = reference.indexOf(label);
  if (start === -1) return [];
  const sentence = reference.slice(start + label.length, reference.indexOf('. ', start));
  return [...sentence.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

/** The quoted members of a `(<param>: 'a' | 'b')` union in the reference's call signature. */
function unionIn(reference: string, call: string): string[] {
  const escaped = call.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const union = new RegExp(`${escaped}\\(\\w+: ([^)]*)\\)`).exec(reference)?.[1] ?? '';
  return [...union.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

async function testReferenceListsMatchTheirModules(): Promise<void> {
  section('Tripwire: the icon and cue names docs/sdk-reference.md lists are exactly their modules’');

  const reference = loadSdkReference(repoRoot);
  eq('the interface icons are src/design/icons/names.ts CHROME_NAMES, in order', namesAfter(reference, 'interface icons:'), [...CHROME_NAMES]);
  eq('cues.haptic takes exactly HAPTIC_KINDS', unionIn(reference, 'cues.haptic'), [...HAPTIC_KINDS]);
  eq('cues.sound takes exactly SOUND_NAMES', unionIn(reference, 'cues.sound'), [...SOUND_NAMES]);
  eq(
    'non-vacuity: a reference that drops an interface icon is caught',
    namesAfter(reference.replace('`plus`, ', ''), 'interface icons:').includes('plus'),
    false,
  );
  eq('non-vacuity: a haptic kind the module lacks is read', unionIn("cues.haptic(kind: 'tap' | 'buzz')", 'cues.haptic'), ['tap', 'buzz']);
}

// ── §Tripwire 1b: the storage schema artifact is documented ──────────────────

/** The section of `doc` whose heading line matches `heading`, through to the next heading of the
 *  same or higher level, or `null` when no heading matches. */
function markdownSection(doc: string, heading: RegExp): string | null {
  const lines = doc.split('\n');
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) return null;
  const opener = /^#+/.exec(lines[start]);
  const level = opener ? opener[0].length : 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const found = /^(#+) /.exec(lines[i]);
    if (found && found[1].length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

/** The reference's storage-schema-artifact section, or `null` when the document has no such
 *  section (the failure this tripwire exists for). Scoped rather than whole-document on purpose:
 *  `text` and `bool` also appear as token names elsewhere in the reference, so only a hit INSIDE
 *  this section counts as documentation. */
function schemaArtifactSection(reference: string): string | null {
  return markdownSection(reference, /^#{2,4} .*schema artifact/i);
}
async function testSchemaArtifactDocumented(): Promise<void> {
  section('Tripwire: docs/sdk-reference.md documents the storage schema artifact');

  const reference = loadSdkReference(repoRoot);
  const artifactSection = schemaArtifactSection(reference);
  check(
    'sdk reference: a storage schema-artifact section exists',
    artifactSection !== null,
    'no "… schema artifact" heading in docs/sdk-reference.md',
  );
  const body = artifactSection ?? '';

  // The six types come from the engine's own closed set, so adding a seventh without documenting
  // it fails here rather than silently teaching the model an incomplete list.
  for (const type of FIELD_TYPES) {
    check(
      `sdk reference: field type "${type}" is named in the schema-artifact section`,
      new RegExp('[`\'"]' + type + '[`\'"]').test(body),
      `field type "${type}" is undocumented`,
    );
  }

}

// ── §Tripwire 2: every curated few-shot fixture is honest ────────────────────

async function testFewShotFixturesAreHonest(): Promise<void> {
  section('Tripwire: every curated few-shot fixture yields a zero-diagnostic CheckReport');

  const examples = loadFewShotExamples(repoRoot);
  for (const example of examples) {
    const report = runStaticChecks(example.source, { filename: example.name });
    check(
      `few-shot fixture "${example.name}" is zero-diagnostic`,
      report.ok === true && report.diagnostics.length === 0,
      report.diagnostics.length > 0 ? JSON.stringify(report.diagnostics) : undefined,
    );
  }
}

/** The names a `vc-sdk` import declaration imports, or none for any other node. */
function vcSdkImportsOf(node: ts.Node): string[] {
  if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== 'vc-sdk') return [];
  const bindings = node.importClause?.namedBindings;
  return bindings && ts.isNamedImports(bindings) ? bindings.elements.map((element) => (element.propertyName ?? element.name).text) : [];
}

/** The props a JSX element passes, each with its tag, or none for any other node. */
function jsxPropsOf(node: ts.Node): { tag: string; prop: string }[] {
  if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return [];
  const tag = node.tagName.getText();
  return node.attributes.properties.filter(ts.isJsxAttribute).map((attribute) => ({ tag, prop: attribute.name.getText() }));
}

/** What a few-shot example would teach that the SDK has moved past: no tile declared, or a
 *  deprecated export or prop in use (the SDK's own `@deprecated` marks, via `surface`). */
function fewShotProblems(name: string, source: string, surface: SdkSurface): string[] {
  const problems: string[] = [];
  const manifest = runStaticChecks(source, { filename: name }).manifest;
  if (!manifest?.tint?.length) problems.push(`${name}: declares no tint`);
  if (manifest?.icon === undefined) problems.push(`${name}: declares no icon`);
  const visit = (node: ts.Node): void => {
    for (const imported of vcSdkImportsOf(node).filter((n) => surface.deprecatedExports.includes(n))) {
      problems.push(`${name}: imports deprecated ${imported}`);
    }
    for (const { tag, prop } of jsxPropsOf(node).filter((p) => surface.deprecatedProps.some((d) => d.component === p.tag && d.prop === p.prop))) {
      problems.push(`${name}: passes deprecated ${tag} ${prop}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  return problems;
}

async function testFewShotTeachesTheCurrentSurface(): Promise<void> {
  section('Tripwire: every few-shot example names its tile, uses nothing deprecated, and builds as a candidate');

  const surface = sdkSurface();
  const build = createBuildStage();
  for (const example of loadFewShotExamples(repoRoot)) {
    eq(`few-shot example ${example.name} teaches only the current surface`, fewShotProblems(example.name, example.source, surface), []);
    const built = await build.build(example.source);
    check(`few-shot example ${example.name} builds with the production candidate builder`, built.ok, built.ok ? undefined : JSON.stringify(built.diagnostic));
  }

  const [oldExport] = surface.deprecatedExports;
  const [oldProp] = surface.deprecatedProps;
  const stale = [
    `import { defineApp, Screen, ${oldProp.component}, ${oldExport} } from 'vc-sdk';`,
    `function Home() { return <Screen><${oldExport}>Old</${oldExport}><${oldProp.component} label="Go" ${oldProp.prop}="md" /></Screen>; }`,
    "export default defineApp({ name: 'Old', initial: 'Home', screens: { Home }, capabilities: [] });",
  ].join('\n');
  eq('non-vacuity: an old-style example is caught on every count', fewShotProblems('old.app.tsx', stale, surface), [
    'old.app.tsx: declares no tint',
    'old.app.tsx: declares no icon',
    `old.app.tsx: imports deprecated ${oldExport}`,
    `old.app.tsx: passes deprecated ${oldProp.component} ${oldProp.prop}`,
  ]);
}

// ── §Tripwire 3 (covered above) + §Tripwire 4: no model id literal ───────────

const MODEL_ID_LIKE = /^[a-z0-9][a-z0-9._-]{1,63}\/[a-z0-9][a-z0-9._:-]{1,63}$/i;

function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...tsFilesUnder(full));
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      out.push(full);
    }
  }
  return out;
}

function stringLiteralsIn(filePath: string): string[] {
  const source = fs.readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const literals: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isStringLiteralLike(node)) literals.push(node.text);
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return literals;
}

async function testNoModelIdLiteral(): Promise<void> {
  section('Tripwire: no model id appears as a literal in server/src/generation/');

  const generationDir = path.join(repoRoot, 'server', 'src', 'generation');
  const files = tsFilesUnder(generationDir);
  check('model-id tripwire: scanned at least one file (sanity)', files.length > 0);

  for (const file of files) {
    const offenders = stringLiteralsIn(file).filter((s) => MODEL_ID_LIKE.test(s));
    check(
      `no model-id-shaped literal in ${path.relative(repoRoot, file)}`,
      offenders.length === 0,
      offenders.length > 0 ? offenders.join(', ') : undefined,
    );
  }
}

// ── §chain-4 tripwires: the content-policy document is the one source ────────

/** A scratch `docs/content-policy.md` under a throwaway cwd, missing whichever section
 *  `omit` names, so `loadContentPolicyDocument` fails loudly instead of touching the real file. */
function scratchContentPolicyCwd(omit: 'Rating rule' | 'Categories'): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-content-policy-'));
  fs.mkdirSync(path.join(cwd, 'docs'));
  const sections = [
    ['Rating rule', 'Build for a general audience aged 13 and up.'],
    ['Categories', '- Graphic violence or gore'],
  ].filter(([heading]) => heading !== omit);
  const doc = sections.map(([heading, body]) => `## ${heading}\n\n${body}`).join('\n\n');
  fs.writeFileSync(path.join(cwd, 'docs', 'content-policy.md'), `# Whim content policy\n\n${doc}\n`, 'utf8');
  return cwd;
}

async function testContentPolicyMissingSectionFailsTheBuild(): Promise<void> {
  section('Tripwire: docs/content-policy.md — a missing section fails loudly, naming it');

  const missingRatingRule = await caught(async () => { loadContentPolicyDocument(scratchContentPolicyCwd('Rating rule')); });
  check(
    'a document with no "Rating rule" section throws PromptInputError naming it',
    missingRatingRule instanceof PromptInputError && /Rating rule/.test(missingRatingRule.message),
  );

  const missingCategories = await caught(async () => { loadContentPolicyDocument(scratchContentPolicyCwd('Categories')); });
  check(
    'a document with no "Categories" section throws PromptInputError naming it',
    missingCategories instanceof PromptInputError && /Categories/.test(missingCategories.message),
  );
}

/** Every turn whose output is authored into shipped app source must carry the rating rule — repair
 *  included, since `REPAIR_INSTRUCTIONS` asks for the FULL corrected source, so a repair is the
 *  last author of what a device runs. The plan turn is deliberately excluded: its JSON is never
 *  delivered, and the rule would only spend tokens there. */
async function testEveryAuthoringPromptCarriesTheRatingRule(): Promise<void> {
  section('Tripwire: the rewrite, generate and repair system messages carry the rating rule verbatim — the plan turn does not');

  const { ratingRule } = loadContentPolicyDocument(repoRoot);
  check('sanity: the real document has a non-empty rating rule', ratingRule.trim().length > 0);

  const inputs = loadPromptInputs(repoRoot);
  const systemOf = (messages: { role: string; content: string }[]): string =>
    messages.find((m) => m.role === 'system')?.content ?? '';

  const covered: { turn: string; system: string }[] = [
    { turn: 'rewrite', system: systemOf(buildRewriteMessages({ request: { prompt: 'a timer' } })) },
    { turn: 'generate', system: systemOf(buildGenerateMessages({ request: NEW_APP_REQUEST, plan: PLAN, schemaContext: '' }, inputs)) },
    {
      turn: 'repair',
      system: systemOf(buildRepairMessages(
        {
          request: EDIT_REQUEST,
          plan: PLAN,
          currentSource: 'export default {};',
          diagnostics: [{ kind: 'raw_timer', severity: 'error', message: 'raw setTimeout', hint: 'use delay/interval instead' }],
          schemaContext: '',
        },
        inputs,
      )),
    },
  ];
  for (const { turn, system } of covered) {
    check(`${turn} system message carries the rating rule verbatim`, system.includes(ratingRule));
  }

  const planSystem = systemOf(buildPlanMessages({ request: NEW_APP_REQUEST, schemaContext: '' }));
  check('plan system message does NOT carry the rating rule (its JSON is never delivered)', !planSystem.includes(ratingRule));
}

async function testContentPolicyNotDuplicatedInSource(): Promise<void> {
  section('Tripwire: no copy of the content-policy document exists in the source tree');

  const { ratingRule, categories } = loadContentPolicyDocument(repoRoot);
  // A short, distinctive slice rather than the whole section: robust to incidental line-wrapping
  // differences while still catching a careless copy-paste.
  const ratingSnippet = ratingRule.slice(0, 40);
  const categoriesSnippet = categories.split('\n').find((line) => line.trim().length > 10) ?? categories.slice(0, 40);

  const scanDirs = [path.join(repoRoot, 'server', 'src'), path.join(repoRoot, 'checks')];
  const files = scanDirs.flatMap((dir) => tsFilesUnder(dir));
  check('duplication tripwire: scanned at least one file (sanity)', files.length > 0);

  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const relative = path.relative(repoRoot, file);
    check(`no copy of the rating-rule text in ${relative}`, !text.includes(ratingSnippet));
    check(`no copy of the categories text in ${relative}`, !text.includes(categoriesSnippet));
  }
}

function testJsonBlockParsing(): void {
  section('json-block.ts — parseJsonBlock: tolerant of an unclosed fence');

  const payload = { rewrittenPrompt: 'a tip splitter', plan: [] };

  const closed = parseJsonBlock('```json\n' + JSON.stringify(payload) + '\n```');
  eq('parseJsonBlock: a properly closed fence parses', closed, payload);

  // A reply truncated (context limit, dropped connection) before the closing ``` ever arrives.
  const unclosed = parseJsonBlock('```json\n' + JSON.stringify(payload));
  eq('parseJsonBlock: an UNCLOSED fence still parses', unclosed, payload);

  const bare = parseJsonBlock(JSON.stringify(payload));
  eq('parseJsonBlock: bare JSON (no fence at all) parses', bare, payload);

  check('parseJsonBlock: malformed JSON inside an unclosed fence yields undefined, not a throw', parseJsonBlock('```json\n{ not json') === undefined);
  check('parseJsonBlock: empty input yields undefined', parseJsonBlock('   ') === undefined);
}

// ── §What a mini-app cannot do (beta-1 D9) ───────────────────────────────────

/** Every capability id a limit names as missing that the registry nevertheless has. */
function limitsTheRegistryHas(limits: readonly MiniAppLimit[], registry: readonly CapabilityExportRow[]): string[] {
  const present = new Set(registry.map((row) => row.capability));
  return limits.flatMap((limit) => limit.missingCapabilities.filter((capability) => present.has(capability)));
}

function testMiniAppLimits(): void {
  section('Tripwire: clarify and plan writing are built from one list of mini-app limits, and it agrees with the registry');

  const systemOf = (messages: { role: string; content: string }[]): string =>
    messages.find((m) => m.role === 'system')?.content ?? '';
  const clarifySystem = systemOf(buildClarifyMessages({ request: { prompt: 'a weather app' } }));
  const rewriteSystem = systemOf(buildRewriteMessages({ request: { prompt: 'a weather app' } }));

  for (const limit of MINI_APP_LIMITS) {
    check(`the clarify system prompt states "${limit.words}"`, clarifySystem.includes(limit.words));
    check(`the rewrite system prompt states "${limit.words}"`, rewriteSystem.includes(limit.words));
    check(`"${limit.words}" names at least one capability id that would make it possible`, limit.missingCapabilities.length > 0);
  }

  const offenders = limitsTheRegistryHas(MINI_APP_LIMITS, CAPABILITY_EXPORTS);
  check(
    'no capability the list calls missing is in the capability registry (checks/contract.ts#CAPABILITY_EXPORTS)',
    offenders.length === 0,
    offenders.length > 0 ? `update MINI_APP_LIMITS: the registry now has ${offenders.join(', ')}` : undefined,
  );
  const firstMissing = MINI_APP_LIMITS[0]?.missingCapabilities[0] ?? '';
  eq(
    'non-vacuity: a registry that gains a capability the list calls missing is caught',
    limitsTheRegistryHas(MINI_APP_LIMITS, [...CAPABILITY_EXPORTS, { sdkExport: firstMissing, capability: firstMissing }]),
    [firstMissing],
  );
}

/** Told only to "describe the rest and say what is left out", the rewrite went on asking for the
 *  notification in the rewritten prompt, which is what gets built (#125). */
function testRewriteTakesTheRequestApartFirst(): void {
  section('Tripwire: the rewrite takes the request apart and writes the left-out row before the prompt that gets built');

  for (const app of [undefined, { name: 'Dish Wheel' }]) {
    const system = buildRewriteMessages({ request: { prompt: 'a dish wheel that pings us', app } }).find((m) => m.role === 'system')?.content ?? '';
    const shape = system.slice(system.indexOf('{ "'));
    check(
      `${app === undefined ? 'a new app' : 'a change'}: the reply shape opens with "asks", then "leftOut", then "rewrittenPrompt"`,
      shape.startsWith('{ "asks": [{ "ask": string, "can": boolean }], "leftOut": null | { "label": string, "text": string }, "rewrittenPrompt": string, '),
      shape.slice(0, 160),
    );
  }
}

/** The device's limit page (`PlanPage.tsx`) shows the `alternative` in a card under
 *  `COPY.planLimitCardLead`, and its `COPY.planMakeInstead` button makes the alternative the
 *  person's new description (`LauncherRoot.tsx#onBuildInstead`). The clarify prompt must describe that
 *  page in the app's own words, and ask for a noun phrase that reads as a description. */
function testLimitAlternativeFitsTheButton(): void {
  section('Tripwire: clarify describes the limit page the app really shows, in its own words');

  const clarifySystem = buildClarifyMessages({ request: { prompt: 'a weather app' } }).find((m) => m.role === 'system')?.content ?? '';
  check('the clarify prompt quotes the card lead the alternative appears under', clarifySystem.includes(`"${COPY.planLimitCardLead}"`), COPY.planLimitCardLead);
  check('the clarify prompt quotes the button that takes the alternative', clarifySystem.includes(`"${COPY.planMakeInstead}"`), COPY.planMakeInstead);
  const example = /for example "([^"]+)"/.exec(clarifySystem)?.[1] ?? '';
  check(
    'the prompt’s example alternative is a noun phrase, so it reads as a description of an app',
    /^an? [a-z]/.test(example) && !/[.!?]$/.test(example),
    example,
  );
}

/** The examples a limit names in parentheses ("weather", "news", ...), or none. */
function examplesNamedBy(limit: MiniAppLimit): string[] {
  const open = limit.words.indexOf('(');
  const close = limit.words.indexOf(')', open);
  return open >= 0 && close > open ? limit.words.slice(open + 1, close).split(', ') : [];
}

/** The clarify call is stochastic, and a `limit` offered after "an empty list is a good answer" lost
 *  to it most of the time (beta-1 fix-6): the reply shape and the instructions both settle the limit
 *  before any question. Before the limit the model takes the request apart, which is what the route
 *  decides from (#125). */
function testLimitDecisionComesFirst(): void {
  section('Tripwire: clarify settles the limit before any question, in the reply shape and in the instructions');

  const clarifySystem = buildClarifyMessages({ request: { prompt: 'a weather app' } }).find((m) => m.role === 'system')?.content ?? '';
  const shape = clarifySystem.slice(clarifySystem.indexOf('{ "'));
  const limitShape = `{ ${Object.keys(ClarifyLimit.shape).map((key) => JSON.stringify(key) + ': string').join(', ')} }`;
  check(
    'the reply shape takes the request apart, then settles "limit" (null or the contract’s limit object), before "questions"',
    shape.startsWith(`{ "asks": [{ "ask": string, "can": boolean, "feedsOn": null | string }], "limit": null | ${limitShape}, "questions": [`),
    shape.slice(0, 160),
  );

  const decision = clarifySystem.indexOf('Then write the questions');
  const questionRules = [clarifySystem.indexOf('Set "select"'), clarifySystem.indexOf('a good answer')];
  const limitsAt = MINI_APP_LIMITS.map((limit) => clarifySystem.indexOf(limit.words));
  check('the questions come as their own step', decision >= 0);
  check(
    'every mini-app limit is stated before the questions',
    limitsAt.every((at) => at >= 0 && at < decision),
    JSON.stringify({ limitsAt, decision }),
  );
  check(
    'that step precedes the answer-mode rules and the empty-list reassurance',
    questionRules.every((at) => at > decision),
    JSON.stringify({ questionRules, decision }),
  );

  const bannedOption = /never an option like "([^"]+)"/.exec(clarifySystem)?.[1] ?? '';
  const namedByTheList = MINI_APP_LIMITS.flatMap(examplesNamedBy);
  check(
    'no option may offer what a mini-app cannot do, and the banned example is one the limits list names',
    namedByTheList.some((item) => bannedOption.toLowerCase().includes(item)),
    bannedOption,
  );
}

// ── §Answer modes and delegated questions (beta-1 D18) ───────────────────────

function testAnswerModeInstructions(): void {
  section('Tripwire: clarify asks for each answer mode in the contract’s terms; every turn carries a delegated question and plan writing decides it');

  const systemOf = (messages: { role: string; content: string }[]): string =>
    messages.find((m) => m.role === 'system')?.content ?? '';
  const clarifySystem = systemOf(buildClarifyMessages({ request: { prompt: 'a habit tracker' } }));
  check('the clarify prompt asks for "select" on each question', clarifySystem.includes('"select"'));
  for (const mode of ClarifyQuestion.shape.select.options) {
    check(`the clarify prompt offers the contract’s select value "${mode}"`, clarifySystem.includes(`"${mode}"`));
  }
  check('the clarify prompt asks for "other" as a boolean', clarifySystem.includes('"other": boolean'));

  const clarifications: Clarification[] = [
    { id: 'units', question: 'Which units?', choices: [], decide: true },
    { id: 'days', question: 'Which days?', choices: ['Monday', 'Wednesday'] },
  ];
  const request: GenerateRequest = { prompt: 'a running log', clarifications };
  const rewrite = buildRewriteMessages({ request: { prompt: request.prompt, clarifications } });
  const turns = [
    { turn: 'rewrite', messages: rewrite },
    { turn: 'plan', messages: buildPlanMessages({ request, schemaContext: '' }) },
    { turn: 'generate', messages: buildGenerateMessages({ request, plan: PLAN, schemaContext: '' }, loadPromptInputs(repoRoot)) },
  ];
  for (const { turn, messages } of turns) {
    const rows = userContent(messages).split('\n');
    check(`${turn}: the delegated question is rendered, though it carries no choice`, rows.some((row) => row.includes('Which units?')));
    check(`${turn}: several picks render together on their question’s row`, rows.some((row) => row.includes('Which days?') && row.includes('Monday') && row.includes('Wednesday')));
  }
  const delegation = userContent(rewrite).split('\n').find((row) => row.includes('Which units?'))?.split('→ ')[1]?.trim() ?? '';
  const sentenceWith = (text: string, phrase: string): string => text.split(/(?<=[.:])\s+/).find((sentence) => sentence.includes(phrase)) ?? '';
  const rewriteSentence = sentenceWith(systemOf(rewrite), delegation);
  check('plan writing is told a question rendered as delegated is still open', delegation.length > 0 && /still open/.test(rewriteSentence), rewriteSentence);
  check('plan writing is never told to decide it', !/\bdecide every\b/i.test(systemOf(rewrite)), rewriteSentence);
  const generateSystem = systemOf(turns[2]!.messages);
  const generateSentence = sentenceWith(generateSystem.slice(0, generateSystem.indexOf(TILE_IDENTITY_SECTION)), delegation);
  check('generation is told to decide exactly the questions rendered as delegated', /^Decide every question/.test(generateSentence), generateSentence);
}

// ── §Prompts for the design system (design-system-v1 tasks 13.2–13.3) ─────────

function testClarifyOptionsReadAsAnswers(): void {
  section('Tripwire: clarify options are capped, and the prompt’s own examples sit on the right side of the cap');

  const clarifySystem = buildClarifyMessages({ request: { prompt: 'a pour-over timer' } }).find((m) => m.role === 'system')?.content ?? '';
  check('the clarify prompt states the option cap', clarifySystem.includes(`at most ${CLARIFY_OPTION_MAX_CHARS} characters`));
  const examples = /for example "([^"]+)", never "([^"]+)"/.exec(clarifySystem);
  const [good, bad] = [examples?.[1] ?? '', examples?.[2] ?? ''];
  check('the good example option fits the cap', good.length > 0 && good.length <= CLARIFY_OPTION_MAX_CHARS, good);
  check('the bad example option breaks the cap', bad.length > CLARIFY_OPTION_MAX_CHARS, bad);
}

function testUserFacingPromptsUseTheGlossary(): void {
  section('Tripwire: clarify and plan writing speak of "apps", never "mini-apps" (limit reasons, plan rows)');

  const systemOf = (messages: { role: string; content: string }[]): string => messages.find((m) => m.role === 'system')?.content ?? '';
  const ban = 'never a "mini-app"';
  const clarifySystem = systemOf(buildClarifyMessages({ request: { prompt: 'a weather app' } }));
  check('the clarify prompt bans the word for the limit reason', clarifySystem.includes(ban));
  // The rewrite system message ends with the content policy's rating rule, a document this prompt
  // does not own; only the instructions before it are checked.
  const rewriteSystem = systemOf(buildRewriteMessages({ request: { prompt: 'a weather app' } }));
  const rewriteInstructions = rewriteSystem.slice(0, rewriteSystem.indexOf(loadContentPolicyDocument(repoRoot).ratingRule));
  check('the rewrite instructions precede the rating rule', rewriteInstructions.length > 0);
  for (const [turn, system] of [['clarify', clarifySystem], ['rewrite', rewriteInstructions]] as const) {
    const offenders = system.split(ban).join('').match(/mini-?apps?/gi) ?? [];
    eq(`${turn}: no other "mini-app" in the instructions`, offenders, []);
  }
}

function testGenerateDoesNotDictateALayout(): void {
  section('Tripwire: the generate instructions point at SDK defaults and name no component as a layout recipe');

  const system = buildGenerateMessages({ request: { prompt: 'a water counter' }, plan: PLAN, schemaContext: '' }, loadPromptInputs(repoRoot))
    .find((m) => m.role === 'system')?.content ?? '';
  const instructions = system.slice(0, system.indexOf(TILE_IDENTITY_SECTION));
  check('the instructions precede the tile section', instructions.length > 0);
  const components = vcSdkValueExportNames().filter((name) => /^[A-Z]/.test(name));
  check('vc-sdk barrel: components found (sanity)', components.length > 5);
  const named = components.filter((name) => new RegExp(`\\b${name}\\b`).test(instructions));
  eq('no vc-sdk component is named by the instructions', named, []);
}

function testTileSectionListsTheSharedModules(): void {
  section('Tripwire: the generate prompt’s tile section lists exactly the shared tint and glyph modules');

  const system = buildGenerateMessages({ request: { prompt: 'a water counter' }, plan: PLAN, schemaContext: '' }, loadPromptInputs(repoRoot))
    .find((m) => m.role === 'system')?.content ?? '';
  check('the generate system prompt carries the tile section', system.includes(TILE_IDENTITY_SECTION));
  const lines = TILE_IDENTITY_SECTION.split('\n');
  const tints = lines.find((line) => line.startsWith('Tints: '))?.slice('Tints: '.length).replace(/\.$/, '').split(', ') ?? [];
  eq('the tint line lists the ten tints in table order', tints, [...TINT_NAMES]);
  for (const [group, glyphs] of Object.entries(GLYPH_GROUPS)) {
    const listed = lines.find((line) => line.startsWith(`- ${group}: `))?.slice(`- ${group}: `.length).split(', ') ?? [];
    eq(`the "${group}" line lists that group's glyphs`, listed, [...glyphs]);
  }
  const listedGlyphs = lines.filter((line) => line.startsWith('- ')).flatMap((line) => line.slice(line.indexOf(': ') + 2).split(', '));
  eq('every glyph is offered exactly once', [...listedGlyphs].sort((a, b) => a.localeCompare(b)), [...GLYPH_NAMES].sort((a, b) => a.localeCompare(b)));
  const chromeOnly = CHROME_NAMES.filter((name) => !(GLYPH_NAMES as readonly string[]).includes(name));
  eq('no chrome-only name is offered for a tile', listedGlyphs.filter((name) => (chromeOnly as readonly string[]).includes(name)), []);
}

// ── Entry point ────────────────────────────────────────────────────────────

export async function runPromptsTests(): Promise<void> {
  await testModelClientAdapter();
  await testPromptInputLoading();
  testAppNameInPrompts();
  await testMessageBuilders();
  await testEditTurnPrompt();
  await testEditTurnThreading();
  await testDeclaredFieldsThreading();
  await testExportsDocumented();
  await testReferenceListsMatchTheirModules();
  await testSchemaArtifactDocumented();
  await testFewShotFixturesAreHonest();
  await testFewShotTeachesTheCurrentSurface();
  await testNoModelIdLiteral();
  await testContentPolicyMissingSectionFailsTheBuild();
  await testEveryAuthoringPromptCarriesTheRatingRule();
  await testContentPolicyNotDuplicatedInSource();
  testJsonBlockParsing();
  testMiniAppLimits();
  testRewriteTakesTheRequestApartFirst();
  testLimitAlternativeFitsTheButton();
  testLimitDecisionComesFirst();
  testAnswerModeInstructions();
  testClarifyOptionsReadAsAnswers();
  testUserFacingPromptsUseTheGlossary();
  testGenerateDoesNotDictateALayout();
  testTileSectionListsTheSharedModules();
}
