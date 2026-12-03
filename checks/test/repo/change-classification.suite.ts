/**
 * CI's change classification (spec `ci-change-classification`): the rules module
 * (`scripts/lib/change-classification.mjs`) against a known-answer table, and the CI classifier
 * (`scripts/ci/classify-change.mjs`) spawned against a temporary git repo, one scenario per event
 * shape and per fallback to `code`. Each CLI scenario asserts what lands in `$GITHUB_OUTPUT`.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, assert } from '../harness';
import { PROSE_EXCEPTIONS, PROSE_GLOBS, classifyPaths, isProsePath, matchGlob } from '../../../scripts/lib/change-classification.mjs';

const ROOT = process.cwd();
const CLI = path.join(ROOT, 'scripts', 'ci', 'classify-change.mjs');
const RUN_TIMEOUT_MS = 30_000;
const ZEROS = '0'.repeat(40);
const UNKNOWN_SHA = 'deadbeef'.repeat(5);

/** Git with no user or system config, so a developer's signing or hooks never reach the fixture. */
function gitEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
}

interface Fixture {
  readonly tmp: string;
  readonly repo: string;
  /**
   * A staging branch over `origin/main` = c0: c1 prose-only; c2 code; c3 renames docs/deploy.md
   * into docs/archive/; c4 empty; c5 prose names with a space and non-ASCII letters; c6 changes only
   * the progress ledger; c7 adds code under such a name.
   */
  readonly commits: readonly string[];
  /** A root commit unrelated to c0..c7: no merge base with any of them. */
  readonly orphan: string;
}

const SPACED_PROSE = ['docs/release notes.md', 'docs/café-ünïcode.md'];
const SPACED_CODE = 'src/naïve file.ts';

/** Builds the fixture repo inside `tmp`, which the caller creates and removes. */
function makeFixture(tmp: string): Fixture {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const env = gitEnv(tmp);
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- intentional: the checks run inside the repo's own dev/CI toolchain, which always has a trustworthy `git` on PATH (same call shape as tracked-weight.suite.ts)
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  const commit = (message: string, ...extra: string[]): string => {
    git('add', '-A');
    git('commit', '-q', '-m', message, ...extra);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  write('docs/deploy.md', '# deploy\n');
  write('docs/decisions.md', '# decisions\n');
  write('src/a.ts', 'export const a = 1;\n');
  const c0 = commit('c0');
  git('update-ref', 'refs/remotes/origin/main', c0);
  write('openspec/changes/x/tasks.md', '- [ ] 1.1\n');
  write('docs/decisions.md', '# decisions\n\n1. one\n');
  write('DEVLOG.md', '# devlog\n');
  const c1 = commit('c1');
  write('docs/harness.md', '# harness\n');
  write('scripts/gate.sh', 'exit 0\n');
  const c2 = commit('c2');
  fs.mkdirSync(path.join(repo, 'docs', 'archive'));
  git('mv', 'docs/deploy.md', 'docs/archive/deploy.md');
  const c3 = commit('c3');
  const c4 = commit('c4', '--allow-empty');
  for (const file of SPACED_PROSE) write(file, '# notes\n');
  const c5 = commit('c5');
  write('openspec/changes/x/progress.md', '# progress\n');
  const c6 = commit('c6');
  write(SPACED_CODE, 'export const b = 2;\n');
  const c7 = commit('c7');
  const orphan = git('commit-tree', `${c0}^{tree}`, '-m', 'unrelated root');
  return { tmp, repo, commits: [c0, c1, c2, c3, c4, c5, c6, c7], orphan };
}

interface ClassifierRun {
  readonly status: number | null;
  readonly output: string;
  readonly summary: string;
  readonly stdout: string;
  readonly stderr: string;
}

let runCount = 0;

/**
 * Runs the CLI in the fixture repo with `vars` as its GitHub environment. `output` reads the
 * per-run output file, which `vars.GITHUB_OUTPUT` may redirect elsewhere.
 */
function classify(fixture: Fixture, vars: Record<string, string>, pathOverride?: string): ClassifierRun {
  runCount += 1;
  const outputFile = path.join(fixture.tmp, `output-${runCount}`);
  const summaryFile = path.join(fixture.tmp, `summary-${runCount}`);
  fs.writeFileSync(outputFile, '');
  fs.writeFileSync(summaryFile, '');
  const env: NodeJS.ProcessEnv = { ...gitEnv(fixture.tmp), GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: summaryFile, ...vars };
  if (pathOverride !== undefined) env.PATH = pathOverride;
  const child = spawnSync(process.execPath, [CLI], { cwd: fixture.repo, env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
  if (child.error) throw child.error;
  return { status: child.status, output: fs.readFileSync(outputFile, 'utf8'), summary: fs.readFileSync(summaryFile, 'utf8'), stdout: child.stdout, stderr: child.stderr };
}

function assertVerdict(r: ClassifierRun, kind: 'prose' | 'code', summaryNeedle: string, label: string): void {
  const detail = `output ${JSON.stringify(r.output)}; summary ${JSON.stringify(r.summary)}; stderr ${JSON.stringify(r.stderr)}`;
  assert(r.status === 0, `${label}: expected exit 0, got ${String(r.status)}; ${detail}`);
  const lines = /^kind=(\w+)\ncount=(\d+)\n$/.exec(r.output);
  assert(lines?.[1] === kind, `${label}: expected exactly kind=${kind} and a count in GITHUB_OUTPUT; ${detail}`);
  assert(r.summary.includes(`- Changed paths: ${lines?.[2] ?? 'none'}\n`), `${label}: the count output disagrees with the step summary; ${detail}`);
  assert(r.summary.includes(`\`${kind}\``), `${label}: the step summary does not state the verdict; ${detail}`);
  assert(r.summary.includes(summaryNeedle), `${label}: the step summary does not name ${JSON.stringify(summaryNeedle)}; ${detail}`);
}

function pullRequest(base: string, head: string): Record<string, string> {
  return { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge', CLASSIFY_BASE_SHA: base, CLASSIFY_HEAD_SHA: head };
}

function push(ref: string, before: string, after: string): Record<string, string> {
  return { GITHUB_EVENT_NAME: 'push', GITHUB_REF: ref, CLASSIFY_BEFORE: before, CLASSIFY_AFTER: after };
}

// ── The workflow's shape (design D3/D6) ─────────────────────────────────────────
// Text-level: the repo has no YAML library. The parser reads only the indentation the workflow
// uses (jobs at 2 spaces, job keys at 4, steps `- ` at 6, step keys at 8) and skips comments.

const WORKFLOW = '.github/workflows/invariants.yml';
const REQUIRED_JOBS = ['quality-gate', 'isolation-suite'] as const;
const FULL_GUARD = "needs.classify.outputs.kind != 'prose'";
const PROSE_GUARD = "needs.classify.outputs.kind == 'prose'";

interface YamlKey {
  readonly inline: string;
  /** The lines nested under the key, in order, with their indentation. */
  readonly nested: readonly string[];
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** The keys at exactly `indent` spaces, each with the deeper lines that follow it. */
function keysAt(lines: readonly string[], indent: number): Map<string, YamlKey> {
  const keys = new Map<string, { inline: string; nested: string[] }>();
  let current: { inline: string; nested: string[] } | undefined;
  for (const line of lines) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const key = new RegExp(`^ {${indent}}([\\w-]+):(?: (.*))?$`).exec(line);
    if (key) {
      current = { inline: (key[2] ?? '').trim(), nested: [] };
      keys.set(key[1]!, current);
    } else if (current && indentOf(line) > indent) {
      current.nested.push(line);
    } else {
      current = undefined;
    }
  }
  return keys;
}

interface Step {
  readonly keys: ReadonlyMap<string, YamlKey>;
  readonly if: string;
  /** The `run:` script: inline, or a `|` block dedented and joined by newlines. */
  readonly run: string;
}

interface Job {
  readonly keys: ReadonlyMap<string, YamlKey>;
  readonly steps: readonly Step[];
}

function parseStep(lines: readonly string[]): Step {
  const keys = keysAt([lines[0]!.replace(/^ {6}- /, ' '.repeat(8)), ...lines.slice(1)], 8);
  const runKey = keys.get('run');
  let script = runKey?.inline ?? '';
  if (runKey && script === '|') {
    const depth = Math.min(...runKey.nested.map(indentOf));
    script = runKey.nested.map((line) => line.slice(depth)).join('\n');
  }
  return { keys, if: keys.get('if')?.inline ?? '', run: script };
}

function parseJobs(text: string): Map<string, Job> {
  const lines = text.split('\n');
  const start = lines.indexOf('jobs:');
  const jobs = new Map<string, Job>();
  if (start === -1) return jobs;
  for (const [name, job] of keysAt(lines.slice(start + 1), 2)) {
    const keys = keysAt(job.nested, 4);
    const stepBlocks: string[][] = [];
    for (const line of keys.get('steps')?.nested ?? []) {
      if (line.trimStart().startsWith('#')) continue;
      if (/^ {6}- /.test(line)) stepBlocks.push([line]);
      else stepBlocks.at(-1)?.push(line);
    }
    jobs.set(name, { keys, steps: stepBlocks.map(parseStep) });
  }
  return jobs;
}

const nestedText = (key: YamlKey | undefined): string => (key?.nested ?? []).map((line) => line.trim()).join('\n');

/** Today's full pipeline: each must stay a `!= 'prose'` step of a required job (spec: superset). */
const FULL_PIPELINE: { readonly label: string; readonly matches: (script: string) => boolean }[] = [
  { label: 'build', matches: (script) => script === 'npm run build' },
  { label: 'typecheck', matches: (script) => script === 'npm run typecheck' },
  { label: 'lint', matches: (script) => script === 'npm run lint -- --max-warnings 0' },
  { label: 'knip', matches: (script) => script === 'node_modules/.bin/knip' },
  { label: 'openspec validate', matches: (script) => script === 'node_modules/.bin/openspec validate --all --strict' },
  { label: 'scaffolding tripwire', matches: (script) => script.startsWith('! grep -rn ') && script.includes("-e 'TEMP:'") && script.endsWith('src/ 2>/dev/null') },
  { label: 'server:test', matches: (script) => script === 'npm run server:test' },
  { label: 'guard:metro', matches: (script) => script === 'npm run guard:metro' },
  { label: 'stores:firestore:test', matches: (script) => script === 'npm run stores:firestore:test' },
  { label: 'storage:test', matches: (script) => script === 'npm run storage:test' },
  { label: 'bridge:test', matches: (script) => script === 'npm run bridge:test' },
  { label: 'launcher:test', matches: (script) => script === 'npm run launcher:test' },
  { label: 'checks:test', matches: (script) => script === 'npm run checks:test' },
  { label: 'invariants', matches: (script) => script === 'npm run invariants' },
  { label: 'bridge:invariants', matches: (script) => script === 'npm run bridge:invariants' },
];

/** The reduced quality-gate path (spec: install, build, OpenSpec validation, tracked-weight). */
const PROSE_QUALITY_GATE = ['npm ci --ignore-scripts', 'npm run build', 'node_modules/.bin/openspec validate --all --strict', 'npm run checks:test -- --only tracked-weight'];

const CLASSIFY_ENV = [
  'CLASSIFY_BASE_SHA: ${{ github.event.pull_request.base.sha }}',
  'CLASSIFY_HEAD_SHA: ${{ github.event.pull_request.head.sha }}',
  'CLASSIFY_BEFORE: ${{ github.event.before }}',
  'CLASSIFY_AFTER: ${{ github.event.after }}',
];

/** Every line that tests the classifier's output is a step-level guard in exactly one of two forms. */
function guardLineProblems(text: string): string[] {
  const problems: string[] = [];
  for (const line of text.split('\n')) {
    const isGuard = line === `        if: ${FULL_GUARD}` || line === `        if: ${PROSE_GUARD}`;
    const ifValue = /^\s*(?:- )?if:(.*)$/.exec(line)?.[1] ?? '';
    if ((line.includes('needs.classify.outputs.kind') || /classify|kind/.test(ifValue)) && !isGuard) {
      problems.push(`a classifier condition is not a step-level \`if: ${FULL_GUARD}\` or \`if: ${PROSE_GUARD}\`: ${JSON.stringify(line.trim())}`);
    }
  }
  return problems;
}

/** The base commit's copy of the classifier (design D8): never the change's own. */
const BASE_CLASSIFIER_RUN = 'node "$RUNNER_TEMP/base/scripts/ci/classify-change.mjs"';
/** A base that predates the classifier (spec: the classifier fails to code): `kind=code`, job green. */
const MISSING_CLASSIFIER_TEST = 'if [ ! -f "$RUNNER_TEMP/base/scripts/ci/classify-change.mjs" ]; then';
const MISSING_CLASSIFIER_OUTPUT = 'echo "kind=code" >> "$GITHUB_OUTPUT"';
const MISSING_CLASSIFIER_SUMMARY = 'base revision has no classifier: full pipeline';
/** The base checkout: the PR's base, or the push's merge base with origin/main (design D8/D9). */
const BASE_CHECKOUT_SCRIPT = [
  'if [ "$GITHUB_EVENT_NAME" = pull_request ]; then',
  'base="$CLASSIFY_BASE_SHA"',
  'else',
  'base="$(git merge-base origin/main "$CLASSIFY_AFTER")"',
  'fi',
  'git worktree add --detach "$RUNNER_TEMP/base" "$base"',
];
const BASE_CHECKOUT_ENV = CLASSIFY_ENV.filter((wiring) => wiring.startsWith('CLASSIFY_BASE_SHA:') || wiring.startsWith('CLASSIFY_AFTER:'));
const forcedKind = (id: string): string => `kind: \${{ (github.event_name == 'push' && github.ref == 'refs/heads/main') && 'code' || steps.${id}.outputs.kind }}`;

function baseCheckoutProblems(steps: readonly Step[], classifierAt: number): string[] {
  const checkoutAt = steps.findIndex((step) => step.run.split('\n').some((line) => line.trim() === BASE_CHECKOUT_SCRIPT.at(-1)));
  if (checkoutAt === -1 || checkoutAt > classifierAt) return ['the classify job does not check out the diff base into $RUNNER_TEMP/base before the classifier step'];
  const problems: string[] = [];
  const script = steps[checkoutAt]!.run.trim().split('\n').map((line) => line.trim());
  if (script.join('\n') !== BASE_CHECKOUT_SCRIPT.join('\n')) problems.push(`the base checkout script is not exactly ${JSON.stringify(BASE_CHECKOUT_SCRIPT)}: ${JSON.stringify(script)}`);
  const env = nestedText(steps[checkoutAt]!.keys.get('env')).split('\n');
  for (const wiring of BASE_CHECKOUT_ENV) if (!env.includes(wiring)) problems.push(`the base checkout's env lacks ${wiring}`);
  return problems;
}

/** The classifier step: its script ends by running the base copy. */
const isClassifierStep = (step: Step): boolean => step.run.trimEnd().split('\n').at(-1)?.trim() === BASE_CLASSIFIER_RUN;

/** The branch for a missing base copy writes `kind=code` and nothing that could read as prose. */
function missingClassifierProblems(script: string): string[] {
  const lines = script.split('\n').map((line) => line.trim());
  const start = lines.indexOf(MISSING_CLASSIFIER_TEST);
  const end = lines.indexOf('fi', start);
  if (start === -1 || end === -1) return ['the classifier step has no branch for a base without the classifier'];
  const branch = lines.slice(start + 1, end);
  const problems: string[] = [];
  const outputs = branch.filter((line) => line.includes('GITHUB_OUTPUT'));
  if (outputs.length !== 1 || outputs[0] !== MISSING_CLASSIFIER_OUTPUT) problems.push(`the missing-classifier branch does not write exactly \`${MISSING_CLASSIFIER_OUTPUT}\`: ${JSON.stringify(outputs)}`);
  if (branch.some((line) => line.includes('prose'))) problems.push('the missing-classifier branch mentions prose');
  if (branch.at(-1) !== 'exit 0') problems.push('the missing-classifier branch does not end the step with `exit 0`');
  return problems;
}

function classifyJobProblems(classifyJob: Job | undefined): string[] {
  const problems: string[] = [];
  const steps = classifyJob?.steps ?? [];
  const checkout = steps.find((step) => step.keys.get('uses')?.inline.startsWith('actions/checkout@'));
  if (!nestedText(checkout?.keys.get('with')).split('\n').includes('fetch-depth: 0')) problems.push('the classify job does not check out full history (fetch-depth: 0)');
  const classifierAt = steps.findIndex(isClassifierStep);
  const classifier = steps[classifierAt];
  const classifierId = classifier?.keys.get('id')?.inline;
  if (!classifier || classifierId === undefined) {
    problems.push(`the classify job has no step with an id that runs the base copy, \`${BASE_CLASSIFIER_RUN}\``);
    return problems;
  }
  problems.push(...baseCheckoutProblems(steps, classifierAt), ...missingClassifierProblems(classifier.run));
  const outputs = nestedText(classifyJob?.keys.get('outputs')).split('\n');
  if (!outputs.includes(forcedKind(classifierId))) problems.push(`the classify job does not output kind from step ${classifierId}, forced to code for a push to main`);
  if (!outputs.includes(`count: \${{ steps.${classifierId}.outputs.count }}`)) problems.push(`the classify job does not output count from step ${classifierId}`);
  const env = nestedText(classifier.keys.get('env')).split('\n');
  for (const wiring of CLASSIFY_ENV) if (!env.includes(wiring)) problems.push(`the classifier step's env lacks ${wiring}`);
  return problems;
}

/** The isolation-suite prose step prints the changed-path count. */
function recordStepProblems(isolation: Job | undefined): string[] {
  const record = isolation?.steps.find((step) => step.if === PROSE_GUARD);
  const env = nestedText(record?.keys.get('env')).split('\n');
  if (env.includes('CHANGED_PATHS: ${{ needs.classify.outputs.count }}') && record!.run.includes('$CHANGED_PATHS')) return [];
  return ['the isolation-suite record step does not print the changed-path count (needs.classify.outputs.count)'];
}

function requiredJobProblems(name: string, job: Job | undefined): string[] {
  if (!job) return [`required job ${name} is missing`];
  const problems: string[] = [];
  if (job.keys.get('needs')?.inline !== 'classify') problems.push(`${name} lacks \`needs: classify\``);
  if (job.keys.get('if')?.inline !== '${{ !cancelled() }}') problems.push(`${name} lacks \`if: \${{ !cancelled() }}\``);
  if (!job.steps.some((step) => step.if === PROSE_GUARD)) problems.push(`${name} has no step for a prose-only change`);
  return problems;
}

function workflowShapeProblems(text: string): string[] {
  const jobs = parseJobs(text);
  const problems = [...guardLineProblems(text), ...classifyJobProblems(jobs.get('classify')), ...recordStepProblems(jobs.get('isolation-suite'))];
  if (!text.includes('    branches: [main, "integration/**"]')) problems.push('the push trigger no longer covers main and integration/**');
  for (const name of REQUIRED_JOBS) problems.push(...requiredJobProblems(name, jobs.get(name)));

  const requiredSteps = REQUIRED_JOBS.flatMap((name) => jobs.get(name)?.steps ?? []);
  for (const { label, matches } of FULL_PIPELINE) {
    if (!requiredSteps.some((step) => step.if === FULL_GUARD && matches(step.run))) problems.push(`the full pipeline lost its ${label} step (a \`${FULL_GUARD}\` step of a required job)`);
  }
  const qualityGate = jobs.get('quality-gate')?.steps ?? [];
  for (const command of PROSE_QUALITY_GATE) {
    if (!qualityGate.some((step) => step.if === PROSE_GUARD && step.run === command)) problems.push(`the reduced quality-gate path lost \`${command}\``);
  }
  return problems;
}

/** Replaces exactly one occurrence of `from`, failing loudly if the planted text is not there. */
function plant(text: string, from: string, to: string): string {
  const at = text.indexOf(from);
  assert(at !== -1 && text.indexOf(from, at + 1) === -1, `negative control: ${JSON.stringify(from)} must occur exactly once in ${WORKFLOW}`);
  return text.slice(0, at) + to + text.slice(at + from.length);
}

/**
 * Runs the classify step's script as Actions' default shell would, with `$RUNNER_TEMP/base` holding
 * `baseClassifier` as its classifier, or no classifier when null.
 */
function runClassifierStep(script: string, baseClassifier: string | null): { status: number | null; output: string; summary: string; stderr: string } {
  assert(script !== '', `${WORKFLOW} has no classifier step script to run`);
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-classify-step-'));
  try {
    const classifierDir = path.join(runnerTemp, 'base', 'scripts', 'ci');
    fs.mkdirSync(classifierDir, { recursive: true });
    if (baseClassifier !== null) fs.writeFileSync(path.join(classifierDir, 'classify-change.mjs'), baseClassifier);
    const outputFile = path.join(runnerTemp, 'output');
    const summaryFile = path.join(runnerTemp, 'summary');
    fs.writeFileSync(outputFile, '');
    fs.writeFileSync(summaryFile, '');
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the shell Actions runs a step with
    const shell = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      encoding: 'utf8',
      timeout: RUN_TIMEOUT_MS,
      env: { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp, GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: summaryFile },
    });
    return { status: shell.status, output: fs.readFileSync(outputFile, 'utf8'), summary: fs.readFileSync(summaryFile, 'utf8'), stderr: shell.stderr };
  } finally {
    fs.rmSync(runnerTemp, { recursive: true, force: true });
  }
}

function assertCaught(problems: readonly string[], needle: string, label: string): void {
  assert(problems.some((problem) => problem.includes(needle)), `${label}: expected a problem naming ${JSON.stringify(needle)}, got ${JSON.stringify(problems)}`);
}

const KNOWN_ANSWERS:{ paths: string[]; kind: 'prose' | 'code'; why: string }[] = [
  { paths: ['openspec/changes/x/tasks.md', 'docs/decisions.md', 'DEVLOG.md'], kind: 'prose', why: 'spec: openspec, docs and a top-level markdown file' },
  { paths: ['docs/harness.md', 'scripts/gate.sh'], kind: 'code', why: 'spec: one code path makes the change code' },
  { paths: ['docs/sdk-reference.md'], kind: 'code', why: 'spec: an exception is not prose' },
  { paths: ['.claude/hooks/some-hook.py'], kind: 'code', why: 'spec: a non-markdown file under .claude' },
  { paths: ['docs/design/mockups/index.html'], kind: 'code', why: 'inside an exception directory glob' },
  { paths: ['docs/store/review-notes.md'], kind: 'code', why: 'markdown inside an exception directory glob' },
  { paths: ['docs/design/mockups-notes.md'], kind: 'prose', why: 'a sibling of an exception directory is not inside it' },
  { paths: ['docs/design/system-v1/palette.json'], kind: 'code', why: 'a single-file exception' },
  { paths: ['docs/design/system-v1/notes.md'], kind: 'prose', why: 'a neighbour of a single-file exception' },
  { paths: ['README.md'], kind: 'prose', why: 'a top-level markdown file' },
  { paths: ['scripts/ios-ui-driver/README.md'], kind: 'code', why: 'a nested README outside the prose roots' },
  { paths: ['docsx/notes.md'], kind: 'code', why: 'a directory that only starts with docs' },
  { paths: ['.claude/commands/opsx/apply.md'], kind: 'prose', why: 'markdown deep under .claude' },
  { paths: ['.claude/README.md'], kind: 'prose', why: 'markdown directly under .claude (** matches no directory)' },
  { paths: ['.claude/settings.json'], kind: 'code', why: 'a non-markdown file under .claude' },
  { paths: ['openspec/changes/x/handoff/a.md', 'openspec/changes/x/evidence/shot.png'], kind: 'prose', why: 'prose extensions under openspec' },
  { paths: ['openspec/changes/x/handoff/a.json'], kind: 'code', why: 'spec: a .json is code wherever it lives' },
  { paths: ['docs/notes/x.ts'], kind: 'code', why: 'spec: a source file under docs is code (tsc and ESLint read it)' },
  { paths: ['docs/x.json'], kind: 'code', why: 'spec: a .json under docs is code' },
  { paths: ['openspec/changes/x/.openspec.yaml'], kind: 'prose', why: 'a dot-named file with a prose extension' },
  { paths: ['docs/.gitignore'], kind: 'code', why: 'spec: a dotfile has no extension, so it is code' },
  { paths: ['docs/design/notes'], kind: 'code', why: 'no extension at all' },
  { paths: [], kind: 'code', why: 'no paths prove nothing' },
];

export async function run(): Promise<void> {
  await test('change classification: the known-answer table', () => {
    for (const { paths, kind, why } of KNOWN_ANSWERS) {
      const got = classifyPaths(paths);
      assert(got.kind === kind, `${JSON.stringify(paths)} (${why}): expected ${kind}, got ${got.kind}`);
    }
    const mixed = classifyPaths(['docs/decisions.md', 'docs/deploy.md', 'src/a.ts']);
    assert(mixed.kind === 'code' && mixed.offending === 'docs/deploy.md', `the first non-prose path decides, got ${JSON.stringify(mixed)}`);
    assert(classifyPaths(['DEVLOG.md']).offending === null, 'a prose change has no offending path');
  });

  await test('change classification: the exceptions are what keep their paths code', () => {
    for (const { glob } of PROSE_EXCEPTIONS) {
      const sample = glob.replace('**', 'sample.md');
      assert(matchGlob(glob, sample), `${glob} does not match ${sample}: the sample is wrong`);
      assert(!isProsePath(sample), `${sample} (exception ${glob}) is classified prose`);
      // palette.json is code by its .json extension already, so only it can skip the exceptions-off check.
      if (glob === 'docs/design/system-v1/palette.json') assert(PROSE_GLOBS.some((prose) => matchGlob(prose, sample)), `${sample} lies outside every prose glob: the exception ${glob} covers no prose-looking path`);
      else assert(isProsePath(sample, { exceptions: [] }), `${sample} is code without the exceptions: the exception ${glob} excludes nothing`);
    }
  });

  await test('change classification: every exception names a reader that exists', () => {
    assert(PROSE_EXCEPTIONS.length > 0, 'the exception list is empty');
    for (const { glob, readBy } of PROSE_EXCEPTIONS) {
      assert(fs.existsSync(path.join(ROOT, readBy)), `exception ${glob} names reader ${readBy}, which does not exist`);
    }
  });

  const workflow = fs.readFileSync(path.join(ROOT, WORKFLOW), 'utf8');

  await test('workflow shape: the required jobs fail closed and keep the full pipeline', () => {
    const problems = workflowShapeProblems(workflow);
    assert(problems.length === 0, `${WORKFLOW}: ${problems.join('; ')}`);
  });

  await test('workflow shape: a full-path guard reworded to == code is caught', () => {
    const bridgeInvariants = `        if: ${FULL_GUARD}\n        run: npm run bridge:invariants\n`;
    const mutated = plant(workflow, bridgeInvariants, bridgeInvariants.replace("!= 'prose'", "== 'code'"));
    const problems = workflowShapeProblems(mutated);
    assertCaught(problems, "needs.classify.outputs.kind == 'code'", '== code guard');
    assertCaught(problems, 'lost its bridge:invariants step', '== code guard');
  });

  await test('workflow shape: deleting the bridge:invariants step is caught', () => {
    const step = `      - name: Run the capability-bridge invariant suite (blocks on red)\n        if: ${FULL_GUARD}\n        run: npm run bridge:invariants\n`;
    assertCaught(workflowShapeProblems(plant(workflow, step, '')), 'lost its bridge:invariants step', 'deleted step');
  });

  await test('workflow shape: a dropped needs, or the kind test moved to the job, is caught', () => {
    const isolationHead = '  isolation-suite:\n    needs: classify\n';
    assertCaught(workflowShapeProblems(plant(workflow, isolationHead, '  isolation-suite:\n')), 'isolation-suite lacks `needs: classify`', 'dropped needs');
    const gateHead = '  quality-gate:\n    needs: classify\n    if: ${{ !cancelled() }}\n';
    const jobLevel = plant(workflow, gateHead, "  quality-gate:\n    needs: classify\n    if: needs.classify.outputs.kind == 'code'\n");
    const problems = workflowShapeProblems(jobLevel);
    assertCaught(problems, 'quality-gate lacks `if: ${{ !cancelled() }}`', 'job-level kind test');
    assertCaught(problems, 'is not a step-level', 'job-level kind test');
  });

  await test("workflow shape: running the change's own classifier copy is caught", () => {
    const mutated = plant(workflow, `          ${BASE_CLASSIFIER_RUN}\n`, '          node scripts/ci/classify-change.mjs\n');
    assertCaught(workflowShapeProblems(mutated), 'runs the base copy', 'PR-copy classifier');
  });

  await test('workflow shape: a missing-classifier branch that writes prose is caught', () => {
    const mutated = plant(workflow, `            ${MISSING_CLASSIFIER_OUTPUT}\n`, '            echo "kind=prose" >> "$GITHUB_OUTPUT"\n');
    const problems = workflowShapeProblems(mutated);
    assertCaught(problems, 'does not write exactly', 'prose on missing classifier');
    assertCaught(problems, 'mentions prose', 'prose on missing classifier');
  });

  const classifierScript = parseJobs(workflow).get('classify')?.steps.find(isClassifierStep)?.run ?? '';

  await test('classify step: a base without the classifier writes kind=code and passes', () => {
    const outcome = runClassifierStep(classifierScript, null);
    assert(outcome.status === 0, `expected exit 0, got ${outcome.status}: ${outcome.stderr}`);
    assert(outcome.output === 'kind=code\n', `expected exactly kind=code in GITHUB_OUTPUT, got ${JSON.stringify(outcome.output)}`);
    assert(outcome.summary.includes(MISSING_CLASSIFIER_SUMMARY), `the step summary lacks the missing-classifier line: ${JSON.stringify(outcome.summary)}`);
  });

  await test('classify step: a base classifier that crashes fails the job with no kind', () => {
    const outcome = runClassifierStep(classifierScript, 'process.exit(3);\n');
    assert(outcome.status === 3, `expected the base copy's exit 3, got ${outcome.status}: ${outcome.stderr}`);
    assert(!outcome.output.includes('kind='), `a crashed classifier wrote a kind: ${JSON.stringify(outcome.output)}`);
  });

  await test('workflow shape: a base checkout that skips the merge base with origin/main is caught', () => {
    const mutated = plant(workflow, '            base="$(git merge-base origin/main "$CLASSIFY_AFTER")"\n', '            base="$CLASSIFY_BEFORE"\n');
    assertCaught(workflowShapeProblems(mutated), 'the base checkout script is not exactly', 'push base');
  });

  await test('workflow shape: an extra line after the base checkout conditional is caught', () => {
    const mutated = plant(workflow, '          fi\n          git worktree add', '          fi\n          base="$CLASSIFY_BEFORE"\n          git worktree add');
    assertCaught(workflowShapeProblems(mutated), 'the base checkout script is not exactly', 'extra line');
  });

  await test('workflow shape: dropping the push-to-main force from the kind output is caught', () => {
    const mutated = plant(workflow, `      ${forcedKind('classify')}\n`, '      kind: ${{ steps.classify.outputs.kind }}\n');
    assertCaught(workflowShapeProblems(mutated), 'forced to code for a push to main', 'main force');
  });

  await test('workflow shape: a record step that stops printing the path count is caught', () => {
    const mutated = plant(workflow, '          CHANGED_PATHS: ${{ needs.classify.outputs.count }}\n', '');
    assertCaught(workflowShapeProblems(mutated), 'changed-path count', 'record count');
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-classify-change-'));
  try {
    const fixture = makeFixture(tmp);
    const [c0, c1, c2, c3, c4, c5, c6, c7] = fixture.commits;

    await test('classify-change: a prose-only pull request is prose', () => {
      assertVerdict(classify(fixture, pullRequest(c0, c1)), 'prose', 'Changed paths: 3', 'prose PR');
    });

    await test('classify-change: a pull request touching code is code, naming the path', () => {
      assertVerdict(classify(fixture, pullRequest(c1, c2)), 'code', 'scripts/gate.sh', 'code PR');
    });

    await test('classify-change: a prose-only push to an integration branch is prose', () => {
      assertVerdict(classify(fixture, push('refs/heads/integration/x', c0, c1)), 'prose', 'Changed paths: 3', 'prose push');
    });

    await test('classify-change: a ledger-only push is code when the branch differs from main in code', () => {
      // before..after holds only the ledger (prose); the merge base with origin/main (c0) reaches c2's code.
      assertVerdict(classify(fixture, push('refs/heads/integration/x', c5, c6)), 'code', 'Deciding path:', 'ledger push');
      assertVerdict(classify(fixture, pullRequest(c0, c6)), 'code', 'Deciding path:', 'the PR run on the same commit');
    });

    await test('classify-change: a push whose commit shares no history with origin/main is code', () => {
      assertVerdict(classify(fixture, push('refs/heads/integration/x', c0, fixture.orphan)), 'code', 'no merge base of origin/main', 'unrelated push');
    });

    await test('classify-change: a push to a branch that is not an integration branch is code', () => {
      assertVerdict(classify(fixture, push('refs/heads/feature/x', c0, c1)), 'code', 'not an integration branch', 'feature push');
    });

    await test('classify-change: a push whose after is not a commit SHA is code', () => {
      assertVerdict(classify(fixture, push('refs/heads/integration/x', c0, 'HEAD')), 'code', '`HEAD` is not a commit SHA', 'non-SHA after');
    });

    await test('classify-change: paths with a space and non-ASCII letters are judged as git names them', () => {
      assertVerdict(classify(fixture, pullRequest(c4, c5)), 'prose', 'Changed paths: 2', 'spaced prose');
      assertVerdict(classify(fixture, pullRequest(c6, c7)), 'code', `Deciding path: \`${SPACED_CODE}\``, 'spaced code');
    });

    await test('classify-change: renaming an exception into prose is code, judged on the deleted path', () => {
      assertVerdict(classify(fixture, pullRequest(c2, c3)), 'code', 'docs/deploy.md', 'rename');
    });

    await test('classify-change: a push whose before is all zeros is code, reason "no base"', () => {
      assertVerdict(classify(fixture, push('refs/heads/integration/x', ZEROS, c1)), 'code', 'no base', 'all-zero before');
    });

    await test('classify-change: a base commit not in the fetched history is code', () => {
      assertVerdict(classify(fixture, pullRequest(UNKNOWN_SHA, c1)), 'code', `${UNKNOWN_SHA} is not in the fetched history`, 'unknown base');
    });

    await test('classify-change: an empty diff is code', () => {
      assertVerdict(classify(fixture, pullRequest(c3, c4)), 'code', 'empty', 'empty diff');
    });

    await test('classify-change: a push to main is code whatever its diff', () => {
      assertVerdict(classify(fixture, push('refs/heads/main', c0, c1)), 'code', 'main', 'push to main');
    });

    await test('classify-change: any other event is code', () => {
      const vars = { ...pullRequest(c0, c1), GITHUB_EVENT_NAME: 'workflow_dispatch' };
      assertVerdict(classify(fixture, vars), 'code', 'workflow_dispatch', 'unknown event');
    });

    await test('classify-change: a diff that git refuses (no merge base) still writes code, naming the error', () => {
      assertVerdict(classify(fixture, pullRequest(fixture.orphan, c1)), 'code', 'no merge base', 'failing diff');
    });

    await test('classify-change: a git that cannot run still writes code, naming the error', () => {
      const missing = path.join(fixture.tmp, 'no-such-bin');
      assertVerdict(classify(fixture, pullRequest(c0, c1), missing), 'code', 'ENOENT', 'bad PATH');
    });

    await test('classify-change: an unwritable GITHUB_OUTPUT exits 1 and writes no kind anywhere', () => {
      const unwritable = path.join(tmp, 'output-is-a-directory');
      fs.mkdirSync(unwritable);
      const r = classify(fixture, { ...pullRequest(c0, c1), GITHUB_OUTPUT: unwritable });
      const detail = `stdout ${JSON.stringify(r.stdout)}; stderr ${JSON.stringify(r.stderr)}`;
      assert(r.status === 1, `expected exit 1, got ${String(r.status)}; ${detail}`);
      assert(fs.readdirSync(unwritable).length === 0 && r.output === '' && !r.stdout.includes('kind='), `a kind was written somewhere; ${detail}`);
      assert(r.stderr.includes('cannot write GITHUB_OUTPUT'), `stderr does not name the failed write; ${detail}`);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
