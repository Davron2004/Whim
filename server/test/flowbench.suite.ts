import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, caught, eq, section } from './harness';
import { formatMarkdownReport, OPTION_MAX_CHARS, type EvalSet } from '../src/flowbench/report';
import { createCheckStage } from '../src/generation/stages/check';
import { buildClarifyMessages } from '../src/generation/prompts';
import type { CheckReport } from '../src/generation/machine';
import { parseArgs, runFlowBenchmark, writeJsonReport } from '../src/flowbench/drive';
import { PROTOCOL_LEVEL } from '@whim/contract';
import { parseProtocolLevel, parseRequestEnvelope } from '../src/request-edge';

interface SeenRequest {
  path: string;
  device: string | undefined;
  headers: Headers;
  body: Record<string, unknown>;
}

interface FakeServer {
  url: string;
  requests: SeenRequest[];
  close: () => Promise<void>;
}

const QUESTION = { id: 'layout', question: 'How should it look?', options: ['Cards', 'Rows'] };
const SOURCE = "export default defineApp({ name: 'one' });\n";

function manifestFile(root: string, cases: EvalSet['cases']): string {
  const evalSet: EvalSet = { setId: 'flowbench-test', visibility: 'test', cases };
  const dir = path.join(root, 'eval-set');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(evalSet));
  return dir;
}

function response(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(text);
}

function sse(res: http.ServerResponse, events: readonly Record<string, unknown>[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
}

async function listenFake(handler: (request: SeenRequest, response: http.ServerResponse) => void | Promise<void>): Promise<FakeServer> {
  const requests: SeenRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    let parsed: unknown = {};
    try {
      parsed = raw.length > 0 ? JSON.parse(raw) as unknown : {};
    } catch (error) {
      parsed = { parseError: error instanceof Error ? error.message : String(error) };
    }
    const body = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {};
    const header = req.headers['x-whim-device'];
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
    const seen = { path: req.url ?? '', device: typeof header === 'string' ? header : undefined, headers, body };
    requests.push(seen);
    await handler(seen, res);
  });
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('fake flowbench server did not start within 2s')), 2000);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      clearTimeout(timer);
      const address = server.address();
      if (address === null || typeof address === 'string') reject(new Error('fake server has no TCP address'));
      else resolve(address.port);
    });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('fake flowbench server did not close within 2s')), 2000);
        server.close((error) => {
          clearTimeout(timer);
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}

async function testFlowAndReport(): Promise<void> {
  section('flow benchmark drives clarify → rewrite → generate over HTTP and records stage timings');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-flowbench-'));
  const cases = [{ caseId: 'one', appSlug: 'one', prompt: 'make one', assertions: [] }];
  const evalSet = manifestFile(root, cases);
  const fake = await listenFake((request, res) => {
    if (request.path === '/v1/clarify') {
      response(res, 200, { questions: [QUESTION, { id: 'color', question: 'What color?', options: ['Blue', 'Red'] }] });
    } else if (request.path === '/v1/rewrite') {
      response(res, 200, { rewrittenPrompt: 'rewritten make one', name: 'One Maker', plan: [] });
    } else if (request.path === '/v1/generate') {
      sse(res, [
        { type: 'stage', stage: 'plan', status: 'start' },
        { type: 'stage', stage: 'plan', status: 'done' },
        { type: 'stage', stage: 'generate', status: 'start' },
        { type: 'stage', stage: 'generate', status: 'done' },
        { type: 'stage', stage: 'check', status: 'start' },
        { type: 'stage', stage: 'check', status: 'done' },
        { type: 'stage', stage: 'run', status: 'start' },
        { type: 'stage', stage: 'run', status: 'done' },
        { type: 'result', app: { name: 'one', source: SOURCE, bundle: '', manifest: {}, schema: {} } },
      ]);
    } else {
      response(res, 404, { error: 'not_found', hint: 'unknown test route' });
    }
  });
  try {
    const saveDir = path.join(root, 'sources');
    const report = await runFlowBenchmark({ url: fake.url, evalSet, parallel: 1, retries: 0, repeat: 1, saveSources: saveDir });
    const item = report.cases[0]!;
    eq('the case delivered a result', item.outcome, { type: 'result' });
    eq('clarify selected both first options', item.clarifications, [
      { id: 'layout', question: 'How should it look?', choices: ['Cards'] },
      { id: 'color', question: 'What color?', choices: ['Blue'] },
    ]);
    eq('rewrite received the original prompt and answers', fake.requests[1]?.body, { prompt: 'make one', clarifications: item.clarifications });
    eq('generate received the rewritten prompt, the same answers and the proposed name', fake.requests[2]?.body, { prompt: 'rewritten make one', clarifications: item.clarifications, name: 'One Maker' });
    eq('the report says what name was proposed', item.name, 'One Maker');
    check('all three requests used one valid UUID-shaped device id', new Set(fake.requests.map((request) => request.device)).size === 1 && /^[0-9a-f-]{36}$/.test(fake.requests[0]?.device ?? ''));
    // Read by the server's own envelope parser: a legacy (header-free) or half envelope fails here.
    const platforms = fake.requests.map((request) => {
      const envelope = parseRequestEnvelope(request.headers);
      return envelope.ok ? envelope.envelope.platform : envelope.body.hint;
    });
    eq('every request carries a complete client envelope the server reads as the app', platforms, ['android', 'android', 'android']);
    eq(
      "every request declares the protocol level, read by the server's own parser",
      fake.requests.map((request) => parseProtocolLevel(request.headers)),
      [PROTOCOL_LEVEL, PROTOCOL_LEVEL, PROTOCOL_LEVEL],
    );
    check('stage durations are non-negative and ordered', item.phases.generate?.stages.every((stage) => stage.durationMs >= 0) === true && item.phases.generate?.stages.map((stage) => stage.stage).join(',') === 'plan,generate,check,run');
    check('the report records a non-negative tail', (item.phases.generate?.tailMs ?? -1) >= 0);
    eq('the saved source is byte-for-byte', fs.readFileSync(path.join(saveDir, 'one.ts'), 'utf8'), SOURCE);
    check('the Markdown output contains one case row and phase summary', formatMarkdownReport(report).includes('| one |') && formatMarkdownReport(report).includes('| Phase |'));
  } finally {
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testFailureRetryAndMissingSource(): Promise<void> {
  section('flow benchmark reports failures, retries policy refusal only when requested, and skips failed sources');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-flowbench-failure-'));
  const evalSet = manifestFile(root, [
    { caseId: 'retry', appSlug: 'retry', prompt: 'retry prompt', assertions: [] },
    { caseId: 'failed', appSlug: 'failed', prompt: 'failed prompt', assertions: [] },
  ]);
  const attempts = new Map<string, number>();
  const fake = await listenFake((request, res) => {
    const prompt = String(request.body.prompt ?? '');
    const key = `${request.path}:${prompt}`;
    attempts.set(key, (attempts.get(key) ?? 0) + 1);
    if (request.path === '/v1/clarify' && ['retry prompt', 'no retry prompt'].includes(prompt) && attempts.get(key) === 1) {
      response(res, 503, { error: 'policy_unavailable', hint: 'try again' });
    } else if (request.path === '/v1/clarify') {
      response(res, 200, { questions: [] });
    } else if (request.path === '/v1/rewrite') {
      response(res, 200, { rewrittenPrompt: prompt });
    } else if (request.path === '/v1/generate' && prompt === 'failed prompt') {
      sse(res, [{ type: 'failure', reason: 'check_failed', attempts: 2, diagnostics: [] }]);
    } else if (request.path === '/v1/generate') {
      sse(res, [{ type: 'result', app: { name: 'retry', source: SOURCE, bundle: '', manifest: {}, schema: {} } }]);
    } else {
      response(res, 404, { error: 'not_found', hint: 'unknown test route' });
    }
  });
  try {
    const saveDir = path.join(root, 'sources');
    const report = await runFlowBenchmark({ url: fake.url, evalSet, parallel: 1, retries: 1, repeat: 1, saveSources: saveDir });
    const retryCase = report.cases.find((item) => item.caseId === 'retry')!;
    const failedCase = report.cases.find((item) => item.caseId === 'failed')!;
    eq('the transient clarify refusal used one retry', retryCase.phases.clarify?.retries, 1);
    eq('the generate failure keeps its reason and attempt count', failedCase.outcome, { type: 'failure', phase: 'generate', reason: 'check_failed', attempts: 2 });
    check('the failed case has no saved source', !fs.existsSync(path.join(saveDir, 'failed.ts')));
    const noRetryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-flowbench-no-retry-'));
    const noRetrySet = manifestFile(noRetryRoot, [{ caseId: 'retry', appSlug: 'retry', prompt: 'no retry prompt', assertions: [] }]);
    try {
      const noRetry = await runFlowBenchmark({ url: fake.url, evalSet: noRetrySet, parallel: 1, retries: 0, repeat: 1 });
      eq('without --retries the first policy refusal is reported', noRetry.cases[0]?.phases.clarify, { status: 503, durationMs: noRetry.cases[0]?.phases.clarify?.durationMs, retries: 0, error: { error: 'policy_unavailable', hint: 'try again' } });
      eq('without --retries no second clarify request was sent', attempts.get('/v1/clarify:no retry prompt'), 1);
    } finally {
      fs.rmSync(noRetryRoot, { recursive: true, force: true });
    }
  } finally {
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** #276: an outage is waited out when asked, and never counted against the model. */
async function testProviderUnavailable(): Promise<void> {
  section('flow benchmark waits out a provider outage, and reports what it stops apart from model failures (#276)');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-flowbench-outage-'));
  const caseOf = (caseId: string): EvalSet['cases'][number] => ({ caseId, appSlug: caseId, prompt: caseId, assertions: [] });
  const down = { error: 'provider_unavailable', hint: 'having trouble' };
  const busy = { error: 'server_busy', hint: 'busy' };
  const BACK_SOON = 'back in 42 s';
  const posts = new Map<string, number>();
  const fake = await listenFake((request, res) => {
    const prompt = String(request.body.prompt ?? '');
    const key = `${request.path} ${prompt}`;
    const nth = (posts.get(key) ?? 0) + 1;
    posts.set(key, nth);
    const refusals: Record<string, () => void> = {
      [`/v1/clarify ${BACK_SOON} 1`]: () => response(res, 503, down, { 'Retry-After': '42' }),
      [`/v1/rewrite ${BACK_SOON} 1`]: () => response(res, 429, busy),
      [`/v1/generate ${BACK_SOON} 1`]: () => response(res, 503, down, { 'Retry-After': '3' }),
      '/v1/clarify down 1': () => response(res, 503, down, { 'Retry-After': '7' }),
      '/v1/clarify down 2': () => response(res, 503, down, { 'Retry-After': '7' }),
      '/v1/clarify tomorrow 1': () => response(res, 429, busy, { 'Retry-After': '40000' }),
      '/v1/generate dies mid-build 1': () => sse(res, [{ type: 'failure', reason: 'The AI service is having trouble.', attempts: 1, diagnostics: [], cause: 'provider_unavailable' }]),
      '/v1/generate bad code 1': () => sse(res, [{ type: 'failure', reason: 'Could not produce a working app.', attempts: 4, diagnostics: [] }]),
    };
    const refuse = refusals[`${key} ${nth}`];
    if (refuse) refuse();
    else if (request.path === '/v1/clarify') response(res, 200, { questions: [] });
    else if (request.path === '/v1/rewrite') response(res, 200, { rewrittenPrompt: prompt });
    else sse(res, [{ type: 'result', app: { name: 'one', source: SOURCE, bundle: '', manifest: {}, schema: {} } }]);
  });
  try {
    const evalSet = manifestFile(root, [BACK_SOON, 'down', 'tomorrow', 'dies mid-build', 'bad code'].map(caseOf));
    const pauses: number[] = [];
    const PAUSE_REALLY_TAKES_MS = 1000;
    const pause = async (ms: number): Promise<void> => {
      pauses.push(ms);
      await new Promise((resolve) => { setTimeout(resolve, PAUSE_REALLY_TAKES_MS); });
    };
    const report = await bounded('the outage run', runFlowBenchmark({ url: fake.url, evalSet, parallel: 1, retries: 1, repeat: 1 }, RUN_TIMEOUT_MS, pause));
    const outcomeOf = (caseId: string): unknown => report.cases.find((item) => item.caseId === caseId)?.outcome;
    const { outcome, phases } = report.cases[0]!;
    eq('each refusal is waited out as long as the server asks, or 5 s when it does not say', pauses, [42_000, 5000, 3000, 7000]);
    eq('the case then delivers, with a retry counted in each phase', [outcome.type, phases.clarify?.retries, phases.rewrite?.retries, phases.generate?.retries], ['result', 1, 1, 1]);
    check('waiting is not the phase being slow', [phases.clarify, phases.rewrite, phases.generate].every((phase) => phase !== undefined && phase.durationMs < PAUSE_REALLY_TAKES_MS), JSON.stringify(phases));
    eq('still down after the retries: the provider stopped it', outcomeOf('down'), { type: 'failure', phase: 'clarify', reason: 'provider_unavailable', attempts: 2, cause: 'provider_unavailable' });
    eq('so did a build that lost its provider', outcomeOf('dies mid-build'), { type: 'failure', phase: 'generate', reason: 'The AI service is having trouble.', attempts: 1, cause: 'provider_unavailable' });
    eq('a limit that resets at midnight is not waited for', [outcomeOf('tomorrow'), posts.get('/v1/clarify tomorrow')], [{ type: 'failure', phase: 'clarify', reason: 'server_busy', attempts: 1 }, 1]);
    const { results, failures, providerUnavailable, retries } = report.summary;
    eq('the summary counts the provider apart from the model', { results, failures, providerUnavailable, retries }, { results: 1, failures: 2, providerUnavailable: 2, retries: 4 });
    const markdown = formatMarkdownReport(report);
    check('and so does the Markdown', markdown.includes('| 1 | 2 | 2 | 0 | 4 |') && markdown.includes('provider unavailable: The AI service is having trouble.'), markdown);

    posts.clear();
    const impatient = await bounded('the run without --retries', runFlowBenchmark({ url: fake.url, evalSet: manifestFile(root, [caseOf(BACK_SOON)]), parallel: 1, retries: 0, repeat: 1 }, RUN_TIMEOUT_MS, pause));
    eq('without --retries nothing is waited for', [impatient.summary.providerUnavailable, impatient.summary.failures, posts.size, pauses.length], [1, 0, 1, 4]);
    posts.clear();
    eq('and the CLI still exits one', (await runFlowbenchEntry(['--url', fake.url, '--eval-set', manifestFile(root, [caseOf('down')])], 30_000)).exitCode, 1);
  } finally {
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testLimitIsItsOwnOutcome(): Promise<void> {
  section('flow benchmark records a clarify limit as its own outcome, stops the case, and counts it apart from failures');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-flowbench-limit-'));
  const limit = { reason: 'A mini-app cannot get live weather.', alternative: 'A bike-or-train checklist' };
  const evalSet = manifestFile(root, [
    { caseId: 'weather', appSlug: 'weather', prompt: 'a weather app', assertions: [] },
    { caseId: 'counter', appSlug: 'counter', prompt: 'a counter', assertions: [] },
  ]);
  const fake = await listenFake((request, res) => {
    const prompt = String(request.body.prompt ?? '');
    if (request.path === '/v1/clarify' && prompt === 'a weather app') response(res, 200, { questions: [], limit });
    else if (request.path === '/v1/clarify') response(res, 200, { questions: [{ ...QUESTION, select: 'many', other: true }] });
    else if (request.path === '/v1/rewrite') response(res, 200, { rewrittenPrompt: prompt, plan: [] });
    else if (request.path === '/v1/generate') sse(res, [{ type: 'result', app: { name: 'counter', source: SOURCE, bundle: '', manifest: {}, schema: {} } }]);
    else response(res, 404, { error: 'not_found', hint: 'unknown test route' });
  });
  try {
    const jsonPath = path.join(root, 'report.json');
    const report = await runFlowBenchmark({ url: fake.url, evalSet, parallel: 1, retries: 0, repeat: 1 });
    writeJsonReport(report, jsonPath);
    const weather = report.cases.find((item) => item.caseId === 'weather');
    const counter = report.cases.find((item) => item.caseId === 'counter');
    eq('the limited case ends in the limit, reason and alternative intact', weather?.outcome, { type: 'limit', ...limit });
    eq('the limited case ran clarify only', weather === undefined ? [] : Object.keys(weather.phases), ['clarify']);
    const weatherPaths = fake.requests.filter((request) => request.body.prompt === 'a weather app').map((request) => request.path);
    eq('no rewrite or generate was sent for the limited case', weatherPaths, ['/v1/clarify']);
    eq('auto-answering still picks the first option, never other or decide', counter?.clarifications, [{ id: QUESTION.id, question: QUESTION.question, choices: [QUESTION.options[0]] }]);
    eq('the summary counts the limit apart from failures', [report.summary.results, report.summary.limits, report.summary.failures], [1, 1, 0]);
    check('the markdown table shows the limit', formatMarkdownReport(report).includes(`limit: ${limit.reason} → ${limit.alternative}`));
    const json = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as { cases: { caseId: string; outcome: unknown }[]; summary: { limits: number } };
    eq('the JSON report carries the limit outcome and count', [json.cases.find((item) => item.caseId === 'weather')?.outcome, json.summary.limits], [{ type: 'limit', ...limit }, 1]);
  } finally {
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Each HTTP call's own timeout, for the runs below: a stalled fake fails fast instead of in 15 min. */
const RUN_TIMEOUT_MS = 10_000;

/** A referenced deadline, so a run that stops making progress fails by name instead of letting the
 *  process exit mid-suite. */
async function bounded<T>(label: string, pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded the 20s test deadline`)), 20_000);
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function testRepeatStopAfterClarify(): Promise<void> {
  section('flow benchmark --repeat N --stop-after clarify runs each case N times, clarify only, and tallies what clarify answered');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-flowbench-repeat-'));
  const limit = { reason: 'A mini-app cannot get live weather.', alternative: 'a weather log you fill in yourself' };
  const evalSet = manifestFile(root, [
    { caseId: 'weather', appSlug: 'weather', prompt: 'a weather app', assertions: [] },
    { caseId: 'counter', appSlug: 'counter', prompt: 'a counter', assertions: [] },
  ]);
  // Each prompt's clarify answers in arrival order. The tally is a count, so the order the two
  // workers take the runs in cannot change it.
  const answers: Record<string, { status: number; body: unknown }[]> = {
    'a weather app': [
      { status: 200, body: { questions: [], limit } },
      { status: 200, body: { questions: [QUESTION] } },
      { status: 200, body: { questions: [], limit } },
    ],
    'a counter': [
      { status: 200, body: { questions: [] } },
      { status: 502, body: { error: 'model_failure', hint: 'The clarify model call failed.' } },
      { status: 200, body: { questions: [QUESTION] } },
    ],
  };
  const served = new Map<string, number>();
  const fake = await listenFake((request, res) => {
    const prompt = String(request.body.prompt ?? '');
    const index = served.get(prompt) ?? 0;
    const answer = request.path === '/v1/clarify' ? answers[prompt]?.[index] : undefined;
    if (answer === undefined) {
      response(res, 404, { error: 'not_found', hint: 'only three clarify calls per prompt are served' });
      return;
    }
    served.set(prompt, index + 1);
    response(res, answer.status, answer.body);
  });
  try {
    const jsonPath = path.join(root, 'report.json');
    const report = await bounded('the repeated run', runFlowBenchmark({ url: fake.url, evalSet, parallel: 2, retries: 0, repeat: 3, stopAfter: 'clarify' }, RUN_TIMEOUT_MS));
    writeJsonReport(report, jsonPath);
    eq('only clarify was called, three times per case: nothing was rewritten or built', fake.requests.map((request) => `${request.path} ${String(request.body.prompt)}`).sort((a, b) => a.localeCompare(b)), [
      '/v1/clarify a counter', '/v1/clarify a counter', '/v1/clarify a counter',
      '/v1/clarify a weather app', '/v1/clarify a weather app', '/v1/clarify a weather app',
    ]);
    eq('every run used its own device', new Set(fake.requests.map((request) => request.device)).size, 6);
    eq('the runs are grouped per case and numbered from 1', report.cases.map((item) => `${item.caseId} #${item.run}`), [
      'weather #1', 'weather #2', 'weather #3', 'counter #1', 'counter #2', 'counter #3',
    ]);
    const tallies = [
      { caseId: 'weather', runs: 3, limit: 2, questions: 1, empty: 0, failure: 0 },
      { caseId: 'counter', runs: 3, limit: 0, questions: 1, empty: 1, failure: 1 },
    ];
    eq('each case is tallied by what clarify answered: limit, questions, empty or failure', report.summary.tallies, tallies);
    const clarified = report.cases.filter((item) => item.outcome.type === 'clarified');
    eq('a run clarify answered with questions or none ends as clarified, having run clarify only', clarified.map((item) => Object.keys(item.phases)), [['clarify'], ['clarify'], ['clarify']]);
    eq('a clarified run is neither a result nor a failure; the 502 is a failure', [report.summary.results, report.summary.limits, report.summary.failures], [0, 2, 1]);
    eq('the JSON report carries the tallies', (JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as { summary: { tallies: unknown } }).summary.tallies, tallies);
    const markdown = formatMarkdownReport(report);
    check(
      'the Markdown carries one tally row per case',
      markdown.includes('| Case | Runs | Limit | Questions | Empty | Failure |') && markdown.includes('| weather | 3 | 2 | 1 | 0 | 0 |') && markdown.includes('| counter | 3 | 0 | 1 | 1 | 1 |'),
      markdown,
    );
    check('the Markdown names each run of a repeated case', markdown.includes('| weather #2 |') && markdown.includes('| counter #3 |'), markdown);
  } finally {
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testRepeatRunsTheWholeFlow(): Promise<void> {
  section('flow benchmark --repeat without --stop-after runs the whole flow once per run');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-flowbench-repeat-flow-'));
  const evalSet = manifestFile(root, [{ caseId: 'one', appSlug: 'one', prompt: 'make one', assertions: [] }]);
  const fake = await listenFake((request, res) => {
    if (request.path === '/v1/clarify') response(res, 200, { questions: [QUESTION] });
    else if (request.path === '/v1/rewrite') response(res, 200, { rewrittenPrompt: 'make one', plan: [] });
    else if (request.path === '/v1/generate') sse(res, [{ type: 'result', app: { name: 'one', source: SOURCE, bundle: '', manifest: {}, schema: {} } }]);
    else response(res, 404, { error: 'not_found', hint: 'unknown test route' });
  });
  try {
    const report = await bounded('the repeated flow', runFlowBenchmark({ url: fake.url, evalSet, parallel: 1, retries: 0, repeat: 2 }, RUN_TIMEOUT_MS));
    const pathsByDevice = new Map<string, string[]>();
    for (const request of fake.requests) pathsByDevice.set(request.device ?? '', [...(pathsByDevice.get(request.device ?? '') ?? []), request.path]);
    eq('each run went clarify → rewrite → generate from its own device', [...pathsByDevice.values()], [
      ['/v1/clarify', '/v1/rewrite', '/v1/generate'],
      ['/v1/clarify', '/v1/rewrite', '/v1/generate'],
    ]);
    eq('both runs delivered', report.cases.map((item) => [item.run, item.outcome.type]), [[1, 'result'], [2, 'result']]);
    eq('the tally still counts what clarify answered', report.summary.tallies, [{ caseId: 'one', runs: 2, limit: 0, questions: 2, empty: 0, failure: 0 }]);
  } finally {
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** #60: two configurations compared on the same inputs, through the real `--json` report. */
async function testReplayedInputs(): Promise<void> {
  section('flow benchmark --inputs builds from the answers and prompts an earlier report recorded (#60)');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-flowbench-inputs-'));
  const jsonPath = path.join(root, 'report.json');
  const caseOf = (caseId: string, prompt = `make ${caseId}`): EvalSet['cases'][number] => ({ caseId, appSlug: caseId, prompt, assertions: [] });
  let rewrites = 0;
  const fake = await listenFake((request, res) => {
    const prompt = String(request.body.prompt ?? '');
    if (request.path === '/v1/clarify') {
      if (prompt === 'make limited') response(res, 200, { questions: [], limit: { reason: 'It cannot.', alternative: 'a log' } });
      else response(res, 200, { questions: prompt === 'make asked' ? [QUESTION] : [] });
    } else if (request.path === '/v1/rewrite') {
      rewrites += 1;
      response(res, 200, { rewrittenPrompt: `${prompt}, take ${rewrites}`, ...(prompt === 'make asked' ? { name: 'Asked' } : {}), plan: [] });
    } else {
      sse(res, [{ type: 'result', app: { name: 'one', source: SOURCE, bundle: '', manifest: {}, schema: {} } }]);
    }
  });
  try {
    const run = (cases: EvalSet['cases'], extra: string[] = []): ReturnType<typeof runFlowbenchEntry> =>
      runFlowbenchEntry(['--url', fake.url, '--eval-set', manifestFile(root, cases), ...extra], 30_000);
    const builds = (from: number): unknown[] => fake.requests.slice(from).filter((request) => request.path === '/v1/generate').map((request) => request.body);

    eq('setup: the first configuration runs the whole flow', (await run([caseOf('asked'), caseOf('plain'), caseOf('limited')], ['--json', jsonPath])).exitCode, 0);
    const recorded = builds(0);
    eq('setup: its builds carry the answers and the rewritten prompts', recorded, [
      { prompt: 'make asked, take 1', clarifications: [{ id: 'layout', question: 'How should it look?', choices: ['Cards'] }], name: 'Asked' },
      { prompt: 'make plain, take 2' },
    ]);

    const before = fake.requests.length;
    const second = await run([caseOf('asked'), caseOf('plain')], ['--inputs', jsonPath, '--repeat', '2']);
    eq('the second configuration only builds', [second.exitCode, new Set(fake.requests.slice(before).map((request) => request.path))], [0, new Set(['/v1/generate'])]);
    eq('  ... every run from exactly what the first one built from', builds(before), [recorded[0], recorded[0], recorded[1], recorded[1]]);

    const sent = fake.requests.length;
    for (const [label, refused] of [
      ['a case that ended at a limit', caseOf('limited')],
      ['a case the report has never seen', caseOf('new')],
      ['a case the eval set has reworded since', caseOf('asked', 'make asked differently')],
    ] as const) {
      const result = await run([caseOf('plain'), refused], ['--inputs', jsonPath]);
      eq(`${label} is refused by name`, [result.exitCode, result.stderr.includes(refused.caseId)], [2, true]);
    }
    eq('  ... before anything is sent', fake.requests.length, sent);
  } finally {
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testArgumentsAndJson(): Promise<void> {
  section('flow benchmark refuses missing arguments and writes JSON reports');
  const missingUrl = await caught(() => { parseArgs(['--eval-set', path.join(process.cwd(), 'missing-eval-set')]); });
  check('missing URL is an argument error', missingUrl instanceof Error && missingUrl.message.includes('--url'));
  const missingEvalSet = await caught(() => { parseArgs(['--url', 'http://127.0.0.1:1']); });
  check('missing eval set is an argument error', missingEvalSet instanceof Error && missingEvalSet.message.includes('--eval-set'));
  const base = ['--url', 'http://127.0.0.1:1', '--eval-set', 'set'];
  const defaults = parseArgs(base);
  eq('by default each case runs once, through the whole flow', [defaults.repeat, 'stopAfter' in defaults], [1, false]);
  const rate = parseArgs([...base, '--repeat', '10', '--stop-after', 'clarify']);
  eq('--repeat and --stop-after clarify are read', [rate.repeat, rate.stopAfter], [10, 'clarify']);
  const refusals = [
    { label: '--repeat 0', argv: ['--repeat', '0'], names: '--repeat' },
    { label: 'a fractional --repeat', argv: ['--repeat', '2.5'], names: '--repeat' },
    { label: '--inputs with --stop-after clarify, which it skips', argv: ['--inputs', 'report.json', '--stop-after', 'clarify'], names: '--inputs' },
    { label: '--stop-after a phase other than clarify', argv: ['--stop-after', 'rewrite'], names: '--stop-after' },
    { label: '--save-sources with --repeat above 1, which would overwrite a source per run', argv: ['--save-sources', 'out', '--repeat', '2'], names: '--repeat' },
    { label: '--save-sources with --stop-after clarify, which builds nothing', argv: ['--save-sources', 'out', '--stop-after', 'clarify'], names: '--stop-after' },
  ];
  for (const refusal of refusals) {
    const error = await caught(() => { parseArgs([...base, ...refusal.argv]); });
    check(`${refusal.label} is an argument error naming ${refusal.names}`, error instanceof Error && error.message.includes(refusal.names), error instanceof Error ? error.message : 'no error');
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-flowbench-json-'));
  try {
    const report = {
      setId: 'set', url: 'http://127.0.0.1', startedAt: '', finishedAt: '', cases: [],
      summary: {
        phases: { clarify: { medianMs: 0, maxMs: 0 }, rewrite: { medianMs: 0, maxMs: 0 }, generate: { medianMs: 0, maxMs: 0 } },
        results: 0, failures: 0, providerUnavailable: 0, retries: 0, limits: 0, tallies: [],
        options: { total: 0, long: 0 },
        tiles: { delivered: 0, validTint: 0, validIcon: 0, invalidIconRate: 0, changes: 0, kept: 0 },
      },
    };
    const jsonPath = path.join(root, 'report.json');
    writeJsonReport(report, jsonPath);
    check('JSON report is written as valid JSON', JSON.parse(fs.readFileSync(jsonPath, 'utf8')).setId === 'set');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runFlowbenchEntry(args: string[], timeoutMs: number): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['server/flowbench.mjs', ...args], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`flowbench entry exceeded ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr });
    });
  });
}

async function testFlowbenchEntry(): Promise<void> {
  section('flowbench entry maps delivered, failed, and unreadable runs to process exit codes');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-flowbench-entry-'));
  const caseId = 'entry-delivered';
  const evalSet = manifestFile(root, [{ caseId, appSlug: 'entry-delivered', prompt: 'make one', assertions: [] }]);
  const fake = await listenFake((request, res) => {
    if (request.path === '/v1/clarify') response(res, 200, { questions: [] });
    else if (request.path === '/v1/rewrite') response(res, 200, { rewrittenPrompt: 'make one', plan: [] });
    else if (request.path === '/v1/generate') sse(res, [{ type: 'result', app: { name: 'one', source: SOURCE, bundle: '', manifest: {}, schema: {} } }]);
    else response(res, 404, { error: 'not_found', hint: 'unknown test route' });
  });
  try {
    const jsonPath = path.join(root, 'report.json');
    const result = await runFlowbenchEntry(['--url', fake.url, '--eval-set', evalSet, '--json', jsonPath], 30_000);
    eq('the CLI exits zero when every case is delivered', result.exitCode, 0);
    check('the CLI prints the case id in its Markdown table', result.stdout.includes(`| ${caseId} |`));
    eq('the CLI JSON report has no failures', JSON.parse(fs.readFileSync(jsonPath, 'utf8')).summary.failures, 0);

    const requestsBeforeRate = fake.requests.length;
    const rate = await runFlowbenchEntry(['--url', fake.url, '--eval-set', evalSet, '--repeat', '2', '--stop-after', 'clarify'], 30_000);
    eq('the CLI exits zero for a clarify-only rate run', rate.exitCode, 0);
    check('the CLI prints the case tally', rate.stdout.includes(`| ${caseId} | 2 | 0 | 0 | 2 | 0 |`), rate.stdout);
    eq('the CLI rate run called clarify only, once per run', fake.requests.slice(requestsBeforeRate).map((request) => request.path), ['/v1/clarify', '/v1/clarify']);

    const failureSet = manifestFile(root, [{ caseId: 'entry-failed', appSlug: 'entry-failed', prompt: 'fail one', assertions: [] }]);
    const failureServer = await listenFake((request, res) => {
      if (request.path === '/v1/clarify') response(res, 200, { questions: [] });
      else if (request.path === '/v1/rewrite') response(res, 200, { rewrittenPrompt: 'fail one' });
      else if (request.path === '/v1/generate') sse(res, [{ type: 'failure', reason: 'check_failed', attempts: 1, diagnostics: [] }]);
      else response(res, 404, { error: 'not_found', hint: 'unknown test route' });
    });
    try {
      const failure = await runFlowbenchEntry(['--url', failureServer.url, '--eval-set', failureSet], 30_000);
      eq('the CLI exits one when generate ends in failure', failure.exitCode, 1);
      check('the CLI report prints the failed outcome', failure.stdout.includes('failure'));

      const noManifest = path.join(root, 'no-manifest');
      fs.mkdirSync(noManifest);
      const requestsBeforeBadSet = failureServer.requests.length;
      const unreadable = await runFlowbenchEntry(['--url', failureServer.url, '--eval-set', noManifest], 30_000);
      eq('the CLI exits two for an eval set without a manifest', unreadable.exitCode, 2);
      check('the CLI names the unreadable manifest', unreadable.stderr.includes('manifest.json'));
      eq('an unreadable eval set sends no server requests', failureServer.requests.length, requestsBeforeBadSet);
    } finally {
      await failureServer.close();
    }
  } finally {
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** A delivered app as the real server would send it: the manifest comes from the real check stage
 *  over the source, never hand-written next to it. */
function deliveredApp(name: string, tile: string): Record<string, unknown> {
  const source = [
    "import { defineApp } from 'vc-sdk';",
    'function Home() { return null; }',
    `export default defineApp({ name: ${JSON.stringify(name)}, initial: 'Home', screens: { Home }, capabilities: [], ${tile} });`,
  ].join('\n');
  const checked = createCheckStage().check(source, {}) as CheckReport;
  return { name, source, bundle: '', manifest: checked.manifest?.manifest ?? {}, schema: {} };
}

async function testOptionLengthAndTiles(): Promise<void> {
  section('flow benchmark tracks clarify option length, tile validity, the invalid-icon rate and the tile across a change');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-flowbench-tiles-'));
  const longOption = 'Separate counters for water, tea and coffee';
  const evalSet = manifestFile(root, [
    { caseId: 'kept', appSlug: 'kept', prompt: 'a water counter', assertions: [], change: 'add a reset button' },
    { caseId: 'lost', appSlug: 'lost', prompt: 'a habit tracker', assertions: [], change: 'add a weekly view' },
  ]);
  const fake = await listenFake((request, res) => {
    const prompt = String(request.body.prompt ?? '');
    const changing = request.body.app !== undefined;
    if (request.path === '/v1/clarify') {
      response(res, 200, { questions: [{ id: 'what', question: 'What do you count?', options: ['Glasses', longOption] }] });
    } else if (request.path === '/v1/rewrite') {
      response(res, 200, { rewrittenPrompt: prompt, plan: [] });
    } else if (request.path === '/v1/generate' && prompt === 'a water counter') {
      sse(res, [{ type: 'result', app: deliveredApp('Water', "tint: ['ocean', 'blue'], icon: 'glass-water'") }]);
    } else if (request.path === '/v1/generate' && prompt === 'add a reset button' && changing) {
      sse(res, [{ type: 'result', app: deliveredApp('Water', "tint: ['ocean', 'blue'], icon: 'glass-water'") }]);
    } else if (request.path === '/v1/generate' && prompt === 'a habit tracker') {
      sse(res, [{ type: 'result', app: deliveredApp('Habits', "tint: 'teal', icon: 'check-square'") }]);
    } else if (request.path === '/v1/generate' && prompt === 'add a weekly view' && changing) {
      sse(res, [{ type: 'result', app: deliveredApp('Habits', "tint: 'ocean', icon: 'calendar-days'"), summary: { text: 'It now shows your week.', kind: 'Added', touched: [], marks: [] } }]);
    } else {
      response(res, 404, { error: 'not_found', hint: 'unknown test route' });
    }
  });
  try {
    const report = await bounded('the tile run', runFlowBenchmark({ url: fake.url, evalSet, parallel: 1, retries: 0, repeat: 1, saveSources: path.join(root, 'sources') }, RUN_TIMEOUT_MS));
    const kept = report.cases.find((item) => item.caseId === 'kept')!;
    const lost = report.cases.find((item) => item.caseId === 'lost')!;
    eq('a clarify option over the cap is reported as an option-length violation', kept.options, { count: 2, long: [longOption] });
    check('the violating option really is over the cap', longOption.length > OPTION_MAX_CHARS, String(longOption.length));
    eq('exact set names are a valid tint and icon', kept.tile, { tint: ['ocean', 'blue'], icon: 'glass-water', tintValid: true, iconValid: true });
    eq('aliased names are delivered resolved but counted as invalid', lost.tile, { tint: ['ocean'], icon: 'square-check', tintValid: false, iconValid: false });
    const changeRequest = fake.requests.find((request) => request.body.prompt === 'add a reset button');
    eq(
      'the change sends the delivered app back to generate, from the same device',
      [changeRequest?.body.app, changeRequest?.device],
      [(({ source, manifest, schema }) => ({ source, manifest, schema }))(deliveredApp('Water', "tint: ['ocean', 'blue'], icon: 'glass-water'")), fake.requests[0]?.device],
    );
    eq('a change that keeps the tint and icon is counted as kept', kept.change?.kept, true);
    eq('a change that swaps the icon is not', lost.change?.kept, false);
    const sourceOf = (name: string): string => fs.readFileSync(path.join(root, 'sources', `${name}.ts`), 'utf8');
    eq('the app is saved before and after its change, so the two can be compared', [sourceOf('lost').includes('check-square'), sourceOf('lost.change').includes('calendar-days')], [true, true]);
    const summaryOf = (terminal: unknown): unknown => (terminal as { summary?: string }).summary;
    eq('the report carries the line History would show, when there was one', [summaryOf(lost.phases.generate?.terminal), summaryOf(lost.change?.generate.terminal)], [undefined, 'It now shows your week.']);
    eq('both cases delivered', report.cases.map((item) => item.outcome.type), ['result', 'result']);
    eq('the summary counts options over the cap', report.summary.options, { total: 4, long: 2 });
    eq('the summary counts every delivered app, the invalid-icon rate and the kept changes', report.summary.tiles, {
      delivered: 4, validTint: 3, validIcon: 3, invalidIconRate: 0.25, changes: 2, kept: 1,
    });
    const markdown = formatMarkdownReport(report);
    check('the Markdown carries the tile and option summary', markdown.includes('| 2 / 4 | 4 | 3 | 3 | 25% | 1 / 2 |'), markdown);
    check('the Markdown quotes each over-long option with its length', markdown.includes(`- kept: "${longOption}" (${longOption.length} chars)`), markdown);
  } finally {
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testOptionCapMatchesTheClarifyPrompt(): void {
  section('flow benchmark measures options against the same cap the clarify prompt asks for');
  const system = buildClarifyMessages({ request: { prompt: 'a water counter' } }).find((m) => m.role === 'system')?.content ?? '';
  check('the clarify prompt asks for the cap the benchmark measures', system.includes(`at most ${OPTION_MAX_CHARS} characters`));
}

export async function runFlowbenchTests(): Promise<void> {
  await testFlowAndReport();
  await testFailureRetryAndMissingSource();
  await testProviderUnavailable();
  await testLimitIsItsOwnOutcome();
  await testRepeatStopAfterClarify();
  await testRepeatRunsTheWholeFlow();
  await testReplayedInputs();
  await testArgumentsAndJson();
  await testFlowbenchEntry();
  await testOptionLengthAndTiles();
  testOptionCapMatchesTheClarifyPrompt();
}
