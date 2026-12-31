import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ApiError, Clarification, ClarifyLimit, ClarifyResponse, GenerationEvent, RewriteResponse, WireAppRecord } from '@whim/contract';
import { proposedNameFrom } from '../../../src/host/launcher/proposed-name';
import { benchEnvelopeHeaders } from '../bench-envelope';
import {
  assessTile,
  buildReport,
  optionReport,
  tileKept,
  type CaseOutcome,
  type CaseReport,
  type ChangeReport,
  type EvalCase,
  type EvalSet,
  type FlowBenchmarkReport,
  type GenerateReport,
  type OptionReport,
  type PhaseReport,
  type StageTiming,
  type TileReport,
} from './report';

export { formatMarkdownReport } from './report';

const DEFAULT_TIMEOUT_MS = 900_000;

/** Pauses between a refusal and the next post. A test passes one that takes no time. */
export type Pause = (ms: number) => Promise<void>;

/** Refusals that say "not now" rather than anything about the case, and how long `--retries` waits when
 *  the server names no time: the check behind `policy_unavailable` is worth asking again at once. */
const NOT_NOW: Readonly<Record<string, number>> = { policy_unavailable: 0, provider_unavailable: 5000, server_busy: 5000 };

/** The longest `Retry-After` worth waiting out. The server's daily limit names the next midnight. */
const MAX_PAUSE_MS = 300_000;

/** The one phase a run can stop after: a clarify rate check never pays for a build. */
export type StopAfter = 'clarify';

export interface FlowbenchArgs {
  url: string;
  evalSet: string;
  cases?: string[];
  parallel: number;
  retries: number;
  /** How many times each case runs (`--repeat`, default 1), each run from a fresh device. */
  repeat: number;
  /** `--stop-after clarify` ends every run once clarify has answered. */
  stopAfter?: StopAfter;
  saveSources?: string;
  jsonPath?: string;
  /** `--inputs <report.json>`: build from what that run recorded, without clarify or rewrite. */
  inputsPath?: string;
}

/** What one run needs beyond its case, shared by every run of a benchmark. */
interface RunOptions {
  retries: number;
  saveSources?: string;
  stopAfter?: StopAfter;
  timeoutMs: number;
  pause: Pause;
  /** By case id: the inputs to build from instead of asking for them. */
  inputs?: ReadonlyMap<string, Preparation>;
}

interface RawResponse {
  status: number;
  body: string;
  durationMs: number;
  /** `Retry-After`, when the server sent one. */
  retryAfterMs?: number;
}

interface ObservedEvent {
  event: GenerationEvent;
  atMs: number;
}

interface GenerateAttempt {
  response: RawResponse;
  events: ObservedEvent[];
  firstEventMs?: number;
  terminal?: Extract<GenerationEvent, { type: 'result' | 'failure' }>;
  app?: WireAppRecord;
  streamError?: string;
}

function positiveInt(name: string, raw: string | undefined, allowZero = false): number {
  if (raw === undefined) throw new Error(`--${name} is required`);
  const value = Number(raw);
  if (!Number.isInteger(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new Error(`--${name} must be a ${allowZero ? 'non-negative' : 'positive'} integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function valueForFlag(argv: readonly string[]): Map<string, string> {
  const values = new Map<string, string>();
  const known = new Set(['url', 'eval-set', 'cases', 'parallel', 'retries', 'repeat', 'stop-after', 'save-sources', 'json', 'inputs']);
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag?.startsWith('--')) throw new Error(`unexpected argument: ${flag ?? ''}`);
    const name = flag.slice(2);
    if (!known.has(name)) throw new Error(`unknown argument: ${flag}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    values.set(name, value);
    index += 1;
  }
  return values;
}

export function parseArgs(argv: readonly string[]): FlowbenchArgs {
  const values = valueForFlag(argv);
  const url = values.get('url');
  if (!url) throw new Error('--url <http url> is required');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch (error) {
    return invalidUrl(url, error);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') throw new Error('--url must use http or https');
  const evalSet = values.get('eval-set');
  if (!evalSet) throw new Error('--eval-set <dir> is required');
  const cases = values.get('cases')?.split(',').map((value) => value.trim()).filter((value) => value.length > 0);
  if (values.has('cases') && (!cases || cases.length === 0)) throw new Error('--cases must contain at least one case id');
  const repeat = positiveInt('repeat', values.get('repeat') ?? '1');
  const stopAfter = stopAfterValue(values.get('stop-after'));
  const saveSources = values.get('save-sources');
  const inputsPath = values.get('inputs');
  if (inputsPath !== undefined && stopAfter !== undefined) throw new Error('--inputs skips clarify, so it cannot be combined with --stop-after clarify');
  if (saveSources !== undefined && repeat > 1) throw new Error('--save-sources keeps one source per case, so it cannot be combined with --repeat above 1');
  if (saveSources !== undefined && stopAfter !== undefined) throw new Error('--save-sources has nothing to save with --stop-after clarify: no run builds an app');
  return {
    url: url.replace(/\/$/, ''),
    evalSet,
    cases,
    parallel: positiveInt('parallel', values.get('parallel') ?? '1'),
    retries: positiveInt('retries', values.get('retries') ?? '0', true),
    repeat,
    ...(stopAfter === undefined ? {} : { stopAfter }),
    saveSources,
    jsonPath: values.get('json'),
    inputsPath,
  };
}

function stopAfterValue(raw: string | undefined): StopAfter | undefined {
  if (raw === undefined) return undefined;
  if (raw !== 'clarify') throw new Error(`--stop-after must be "clarify", got ${JSON.stringify(raw)}`);
  return raw;
}

function invalidUrl(url: string, error: unknown): never {
  const detail = error instanceof Error ? error.message : String(error);
  throw new Error(`--url is invalid (${url}): ${detail}`);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    return undefined;
  }
}

function apiErrorFrom(text: string, status: number): ApiError {
  const parsed = asRecord(parseJson(text));
  const error = parsed?.error;
  const hint = parsed?.hint;
  return {
    error: typeof error === 'string' && error.length > 0 ? error : `http_${status}`,
    hint: typeof hint === 'string' && hint.length > 0 ? hint : `HTTP ${status}`,
  };
}

/** How long to wait before posting a refused phase again, or `undefined` when its answer stands. */
function pauseBeforeRetry(response: RawResponse): number | undefined {
  if (response.status !== 503 && response.status !== 429) return undefined;
  const fallbackMs = NOT_NOW[apiErrorFrom(response.body, response.status).error];
  if (fallbackMs === undefined) return undefined;
  const pauseMs = response.retryAfterMs ?? fallbackMs;
  return pauseMs <= MAX_PAUSE_MS ? pauseMs : undefined;
}

function retryAfterOf(response: Response): { retryAfterMs?: number } {
  const seconds = Number(response.headers.get('retry-after') ?? Number.NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? { retryAfterMs: seconds * 1000 } : {};
}

/** Posts a phase until its answer stands or the retries run out. `started` moves with every pause, so a
 *  phase's times cover its attempts and never the wait for a provider to come back. */
async function withRetries<T extends { response: RawResponse }>(send: (started: number) => Promise<T>, { retries: allowed, pause }: RunOptions): Promise<{ attempt: T; retries: number; durationMs: number }> {
  let started = performance.now();
  for (let retries = 0; ; retries += 1) {
    const attempt = await send(started);
    const durationMs = Math.round(performance.now() - started);
    const pauseMs = retries < allowed ? pauseBeforeRetry(attempt.response) : undefined;
    if (pauseMs === undefined) return { attempt, retries, durationMs };
    const pausedAt = performance.now();
    await pause(pauseMs);
    started += performance.now() - pausedAt;
  }
}

async function post(url: string, body: unknown, deviceId: string, timeoutMs: number): Promise<RawResponse> {
  const started = performance.now();
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-whim-device': deviceId, ...benchEnvelopeHeaders() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: await response.text(), durationMs: Math.round(performance.now() - started), ...retryAfterOf(response) };
  } catch (error) {
    const hint = error instanceof Error ? error.message : String(error);
    return { status: 0, body: JSON.stringify({ error: 'network_error', hint }), durationMs: Math.round(performance.now() - started) };
  }
}

async function postWithRetries(url: string, body: unknown, deviceId: string, options: RunOptions): Promise<RawResponse & { retries: number }> {
  const { attempt, retries, durationMs } = await withRetries(async () => ({ response: await post(url, body, deviceId, options.timeoutMs) }), options);
  return { ...attempt.response, durationMs, retries };
}

function parseClarify(text: string): ClarifyResponse | undefined {
  const parsed = asRecord(parseJson(text));
  if (!Array.isArray(parsed?.questions)) return undefined;
  const questions = parsed.questions.filter((question): question is Record<string, unknown> => asRecord(question) !== undefined);
  if (questions.length !== parsed.questions.length) return undefined;
  const valid = questions.every((question) => typeof question.id === 'string' && typeof question.question === 'string' && Array.isArray(question.options) && question.options.length > 0 && question.options.every((option) => typeof option === 'string'));
  if (!valid || questions.length > 3) return undefined;
  const limit = parseLimit(parsed.limit);
  return limit === undefined ? { questions: questions as ClarifyResponse['questions'] } : { questions: [], limit };
}

function parseLimit(value: unknown): ClarifyLimit | undefined {
  const limit = asRecord(value);
  if (typeof limit?.reason !== 'string' || typeof limit.alternative !== 'string') return undefined;
  return { reason: limit.reason, alternative: limit.alternative };
}

function parseRewrite(text: string): RewriteResponse | undefined {
  const parsed = asRecord(parseJson(text));
  if (typeof parsed?.rewrittenPrompt !== 'string') return undefined;
  return { rewrittenPrompt: parsed.rewrittenPrompt, name: proposedNameFrom(parsed.name) };
}

function feedFrames(buffer: string, chunk: string): { frames: string[]; buffer: string } {
  const parts = (buffer + chunk).split(/\r?\n\r?\n/);
  return { frames: parts.slice(0, -1), buffer: parts.at(-1) ?? '' };
}

function eventFromFrame(frame: string): GenerationEvent | undefined {
  const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
  if (!data) return undefined;
  const parsed = asRecord(parseJson(data));
  if (typeof parsed?.type !== 'string') return undefined;
  return parsed as unknown as GenerationEvent;
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- stream parsing has one branch for each wire event and transport state
async function generateAttempt(url: string, body: unknown, deviceId: string, overallStarted: number, timeoutMs: number): Promise<GenerateAttempt> {
  const responseStarted = performance.now();
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-whim-device': deviceId, ...benchEnvelopeHeaders() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const hint = error instanceof Error ? error.message : String(error);
    return {
      response: { status: 0, body: JSON.stringify({ error: 'network_error', hint }), durationMs: Math.round(performance.now() - responseStarted) },
      events: [],
    };
  }
  if (response.status !== 200) {
    return {
      response: { status: response.status, body: await response.text(), durationMs: Math.round(performance.now() - responseStarted), ...retryAfterOf(response) },
      events: [],
    };
  }
  const events: ObservedEvent[] = [];
  const reader = response.body?.getReader();
  if (reader === undefined) return { response: { status: response.status, body: '', durationMs: Math.round(performance.now() - responseStarted) }, events };
  const decoder = new TextDecoder();
  let buffer = '';
  let firstEventMs: number | undefined;
  let terminal: GenerateAttempt['terminal'];
  let app: WireAppRecord | undefined;
  let streamError: string | undefined;
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      const fed = feedFrames(buffer, decoder.decode(read.value, { stream: true }));
      buffer = fed.buffer;
      for (const frame of fed.frames) {
        const event = eventFromFrame(frame);
        if (event === undefined) continue;
        const atMs = Math.max(0, Math.round(performance.now() - overallStarted));
        firstEventMs ??= atMs;
        events.push({ event, atMs });
        if (event.type === 'result' || event.type === 'failure') {
          terminal = event;
          if (event.type === 'result') app = event.app;
        }
      }
      if (terminal !== undefined) break;
    }
  } catch (error) {
    streamError = error instanceof Error ? error.message : String(error);
  }
  return {
    response: { status: response.status, body: '', durationMs: Math.round(performance.now() - responseStarted) },
    events,
    firstEventMs,
    terminal,
    app,
    streamError,
  };
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- the two stage statuses each update distinct timing state
function stageTimings(events: readonly ObservedEvent[]): { stages: StageTiming[]; repairs: number; lastDoneMs?: number } {
  const starts = new Map<string, number>();
  const stages: StageTiming[] = [];
  let repairs = 0;
  let lastDoneMs: number | undefined;
  for (const observed of events) {
    if (observed.event.type !== 'stage') continue;
    const attempt = observed.event.attempt;
    const key = `${observed.event.stage}:${attempt ?? 'none'}`;
    if (observed.event.status === 'start') {
      starts.set(key, observed.atMs);
      if (observed.event.stage === 'repair') repairs += 1;
    } else {
      const started = starts.get(key);
      if (started !== undefined) {
        stages.push({ stage: observed.event.stage, ...(attempt === undefined ? {} : { attempt }), durationMs: Math.max(0, observed.atMs - started) });
      }
      lastDoneMs = observed.atMs;
    }
  }
  return { stages, repairs, lastDoneMs };
}

async function generateWithRetries(baseUrl: string, body: unknown, deviceId: string, options: RunOptions): Promise<GenerateReport & { app?: WireAppRecord }> {
  const { attempt, retries, durationMs } = await withRetries(
    (started) => generateAttempt(`${baseUrl}/v1/generate`, body, deviceId, started, options.timeoutMs),
    options,
  );
  const timings = stageTimings(attempt.events);
  const terminal = attempt.terminal;
  let error: ApiError | undefined;
  if (attempt.response.status !== 200) error = apiErrorFrom(attempt.response.body, attempt.response.status);
  else if (attempt.streamError !== undefined || terminal === undefined) error = { error: 'stream_error', hint: attempt.streamError ?? 'The generation stream ended without a terminal event.' };
  return {
    status: attempt.response.status,
    durationMs,
    retries,
    ...(attempt.response.status === 200 && attempt.firstEventMs === undefined ? {} : { firstEventMs: attempt.firstEventMs }),
    stages: timings.stages,
    repairs: timings.repairs,
    ...(terminal !== undefined && timings.lastDoneMs !== undefined ? { tailMs: Math.max(0, (attempt.events.at(-1)?.atMs ?? timings.lastDoneMs) - timings.lastDoneMs) } : {}),
    ...(terminal?.type === 'result' ? { terminal: { type: 'result' as const, sourceBytes: Buffer.byteLength(terminal.app.source), ...(terminal.summary === undefined ? {} : { summary: terminal.summary.text }) }, app: attempt.app } : {}),
    ...(terminal?.type === 'failure' ? { terminal: { type: 'failure' as const, reason: terminal.reason, attempts: terminal.attempts, ...(terminal.cause === undefined ? {} : { cause: terminal.cause }) } } : {}),
    ...(error === undefined ? {} : { error }),
  };
}

/** `cause`, when it was the provider that stopped the phase and not the model or the request. */
function causeOf(error: ApiError | undefined): { cause?: 'provider_unavailable' } {
  return error?.error === 'provider_unavailable' ? { cause: 'provider_unavailable' } : {};
}

const NO_OPTIONS: OptionReport = { count: 0, long: [] };

/** What clarify and rewrite came to for one run: the inputs to build from, or the outcome that ended the
 *  case before a build. */
type Preparation = Pick<CaseReport, 'clarifications' | 'options' | 'phases'> &
  ({ rewrittenPrompt: string; name?: string; outcome?: never } | { rewrittenPrompt?: never; outcome: CaseOutcome });

function phaseReport(response: RawResponse & { retries: number }, name: 'clarify' | 'rewrite', conforms: boolean): PhaseReport {
  const { status, durationMs, retries } = response;
  if (status !== 200) return { status, durationMs, retries, error: apiErrorFrom(response.body, status) };
  if (!conforms) return { status, durationMs, retries, error: { error: 'invalid_response', hint: `The ${name} response did not match the contract.` } };
  return { status, durationMs, retries };
}

function phaseFailure(phase: 'clarify' | 'rewrite', report: PhaseReport): CaseOutcome {
  return { type: 'failure', phase, reason: report.error?.error ?? 'phase_failed', attempts: report.retries + 1, ...causeOf(report.error) };
}

/** Clarify, answered with every question's first option, then rewrite. */
async function prepareInputs(baseUrl: string, prompt: string, deviceId: string, options: RunOptions): Promise<Preparation> {
  const clarifyResponse = await postWithRetries(`${baseUrl}/v1/clarify`, { prompt }, deviceId, options);
  const asked = clarifyResponse.status === 200 ? parseClarify(clarifyResponse.body) : undefined;
  const clarify = phaseReport(clarifyResponse, 'clarify', asked !== undefined);
  const nothingAsked = { clarifications: [], options: NO_OPTIONS, phases: { clarify } };
  if (asked === undefined) return { ...nothingAsked, outcome: phaseFailure('clarify', clarify) };
  if (asked.limit !== undefined) {
    const { reason, alternative } = asked.limit;
    return { ...nothingAsked, outcome: { type: 'limit', reason, alternative } };
  }
  const offered = optionReport(asked.questions.flatMap((question) => question.options));
  const clarifications = asked.questions.map((question) => ({ id: question.id, question: question.question, choices: [question.options[0]!] }));
  if (options.stopAfter === 'clarify') return { clarifications, options: offered, phases: { clarify }, outcome: { type: 'clarified' } };

  const rewriteResponse = await postWithRetries(`${baseUrl}/v1/rewrite`, requestBody(prompt, clarifications), deviceId, options);
  const rewritten = rewriteResponse.status === 200 ? parseRewrite(rewriteResponse.body) : undefined;
  const rewrite = phaseReport(rewriteResponse, 'rewrite', rewritten !== undefined);
  const answered = { clarifications, options: offered, phases: { clarify, rewrite } };
  if (rewritten === undefined) return { ...answered, outcome: phaseFailure('rewrite', rewrite) };
  return { ...answered, ...rewritten };
}

function requestBody(prompt: string, clarifications: Clarification[], name?: string): { prompt: string; clarifications?: Clarification[]; name?: string } {
  return { prompt, ...(clarifications.length > 0 ? { clarifications } : {}), ...(name === undefined ? {} : { name }) };
}

async function runCase(baseUrl: string, caseInfo: EvalCase, run: number, options: RunOptions): Promise<CaseReport> {
  const deviceId = randomUUID();
  const identity = { caseId: caseInfo.caseId, run, appSlug: caseInfo.appSlug, prompt: caseInfo.prompt, deviceId };
  const inputs = options.inputs?.get(caseInfo.caseId) ?? (await prepareInputs(baseUrl, caseInfo.prompt, deviceId, options));
  if (inputs.outcome !== undefined) return { ...identity, ...inputs };

  const { app, ...generate } = await generateWithRetries(baseUrl, requestBody(inputs.rewrittenPrompt, inputs.clarifications, inputs.name), deviceId, options);
  const built = { ...identity, ...inputs, phases: { ...inputs.phases, generate } };
  if (generate.terminal?.type !== 'result' || app === undefined) return { ...built, outcome: { type: 'failure', phase: 'generate', ...terminalFailure(generate) } };

  saveSource(options.saveSources, caseInfo.caseId, app);
  const tile = assessTile(app);
  if (caseInfo.change === undefined) return { ...built, tile, outcome: { type: 'result' } };
  const change = await runChange(baseUrl, caseInfo, caseInfo.change, app, tile, deviceId, options);
  const failed = change.kept === undefined ? terminalFailure(change.generate) : undefined;
  return { ...built, tile, change, outcome: failed === undefined ? { type: 'result' } : { type: 'failure', phase: 'change', ...failed } };
}

function saveSource(dir: string | undefined, name: string, app: WireAppRecord): void {
  if (dir === undefined) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.ts`), app.source);
}

/** Why a generate phase delivered nothing: its `failure` terminal, else its transport error. */
function terminalFailure(generate: GenerateReport): Pick<Extract<CaseOutcome, { type: 'failure' }>, 'reason' | 'attempts' | 'cause'> {
  if (generate.terminal?.type === 'failure') {
    const { reason, attempts, cause } = generate.terminal;
    return { reason, attempts, ...(cause === undefined ? {} : { cause }) };
  }
  return { reason: generate.error?.error ?? 'no_terminal_event', attempts: generate.retries + 1, ...causeOf(generate.error) };
}

/** Sends the delivered app back to generate with the case's change, as the device does for "Change
 *  it" (generate only: the tile is decided by the generate turn), and reports whether the changed
 *  app kept its tile. */
async function runChange(baseUrl: string, caseInfo: EvalCase, prompt: string, app: WireAppRecord, before: TileReport, deviceId: string, options: RunOptions): Promise<ChangeReport> {
  const body = { prompt, app: { source: app.source, manifest: app.manifest, schema: app.schema } };
  const { app: changed, ...generate } = await generateWithRetries(baseUrl, body, deviceId, options);
  if (generate.terminal?.type !== 'result' || changed === undefined) return { prompt, generate };
  saveSource(options.saveSources, `${caseInfo.caseId}.change`, changed);
  const tile = assessTile(changed);
  return { prompt, generate, tile, kept: tileKept(before, tile) };
}

function readManifest(evalSetDir: string): EvalSet {
  const manifestPath = path.join(evalSetDir, 'manifest.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`could not read eval set manifest ${manifestPath}: ${detail}`);
  }
  const record = asRecord(parsed);
  const cases = record?.cases;
  if (typeof record?.setId !== 'string' || typeof record?.visibility !== 'string' || !Array.isArray(cases)) throw new Error(`eval set manifest ${manifestPath} has an invalid shape`);
  const validCases = cases.filter((item): item is Record<string, unknown> => asRecord(item) !== undefined);
  if (validCases.length !== cases.length || validCases.some((item) => typeof item.caseId !== 'string' || typeof item.appSlug !== 'string' || typeof item.prompt !== 'string' || !Array.isArray(item.assertions) || (item.change !== undefined && typeof item.change !== 'string'))) {
    throw new Error(`eval set manifest ${manifestPath} has an invalid case`);
  }
  return { setId: record.setId, visibility: record.visibility, cases: validCases as unknown as EvalCase[] };
}

function selectedCases(evalSet: EvalSet, wanted: readonly string[] | undefined): EvalCase[] {
  if (wanted === undefined) return [...evalSet.cases];
  const byId = new Map(evalSet.cases.map((item) => [item.caseId, item]));
  const selected = wanted.map((caseId) => byId.get(caseId));
  if (selected.includes(undefined)) throw new Error(`--cases contains an id not present in the eval set`);
  return selected as EvalCase[];
}

/** The answers and rewritten prompt an earlier run's `--json` report recorded for each case, so two
 *  configurations build from the same inputs (`--inputs`). A case's first recorded run is used for every
 *  run. Refuses a report that can't serve a selected case, before anything is sent. */
function recordedInputs(reportPath: string, cases: readonly EvalCase[]): ReadonlyMap<string, Preparation> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(`could not read the --inputs report ${reportPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const reported = asRecord(parsed)?.cases;
  const recorded = Array.isArray(reported) ? (reported as (Partial<CaseReport> | null)[]) : [];
  const inputs = new Map<string, Preparation>();
  for (const { caseId, prompt } of cases) {
    const found = recorded.find((item) => item?.caseId === caseId && item.prompt === prompt && typeof item.rewrittenPrompt === 'string' && Array.isArray(item.clarifications));
    if (found?.rewrittenPrompt === undefined || found.clarifications === undefined) {
      throw new Error(`the --inputs report ${reportPath} holds no rewritten prompt for case ${caseId} as the eval set words it`);
    }
    inputs.set(caseId, { clarifications: found.clarifications, options: NO_OPTIONS, phases: {}, rewrittenPrompt: found.rewrittenPrompt, name: found.name });
  }
  return inputs;
}

/** Every case `repeat` times, its runs together and numbered from 1, shared out to `parallel` workers. */
async function runCases(baseUrl: string, cases: readonly EvalCase[], repeat: number, parallel: number, options: RunOptions): Promise<CaseReport[]> {
  const runs = cases.flatMap((caseInfo) => Array.from({ length: repeat }, (_, index) => ({ caseInfo, run: index + 1 })));
  const output: CaseReport[] = [];
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      const item = runs[index];
      if (item === undefined) return;
      output[index] = await runCase(baseUrl, item.caseInfo, item.run, options);
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, Math.max(1, runs.length)) }, () => worker()));
  return output;
}

const realPause: Pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export async function runFlowBenchmark(args: FlowbenchArgs, timeoutMs = DEFAULT_TIMEOUT_MS, pause = realPause): Promise<FlowBenchmarkReport> {
  const evalSet = readManifest(args.evalSet);
  const cases = selectedCases(evalSet, args.cases);
  if (cases.length === 0) throw new Error('the eval set has no cases to run');
  const inputs = args.inputsPath === undefined ? undefined : recordedInputs(args.inputsPath, cases);
  const startedAt = new Date().toISOString();
  const reports = await runCases(args.url, cases, args.repeat, args.parallel, { retries: args.retries, saveSources: args.saveSources, stopAfter: args.stopAfter, timeoutMs, pause, inputs });
  return buildReport(evalSet.setId, args.url, startedAt, reports);
}

export function writeJsonReport(report: FlowBenchmarkReport, jsonPath: string): void {
  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
}
