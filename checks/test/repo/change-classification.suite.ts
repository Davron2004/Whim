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
import { PROSE_EXCEPTIONS, classifyPaths, isProsePath, matchGlob } from '../../../scripts/lib/change-classification.mjs';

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
  /** c0 root; c1 prose-only; c2 code; c3 renames docs/deploy.md into docs/archive/; c4 empty. */
  readonly commits: readonly string[];
  /** A root commit unrelated to c0..c4: no merge base with any of them. */
  readonly orphan: string;
}

function makeFixture(): Fixture {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-classify-change-'));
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
  const orphan = git('commit-tree', `${c0}^{tree}`, '-m', 'unrelated root');
  return { tmp, repo, commits: [c0, c1, c2, c3, c4], orphan };
}

interface ClassifierRun {
  readonly status: number | null;
  readonly output: string;
  readonly summary: string;
  readonly stderr: string;
}

let runCount = 0;

/** Runs the CLI in the fixture repo with exactly `vars` as its GitHub environment. */
function classify(fixture: Fixture, vars: Record<string, string>, pathOverride?: string): ClassifierRun {
  runCount += 1;
  const outputFile = path.join(fixture.tmp, `output-${runCount}`);
  const summaryFile = path.join(fixture.tmp, `summary-${runCount}`);
  fs.writeFileSync(outputFile, '');
  fs.writeFileSync(summaryFile, '');
  const env: NodeJS.ProcessEnv = { ...gitEnv(fixture.tmp), ...vars, GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: summaryFile };
  if (pathOverride !== undefined) env.PATH = pathOverride;
  const child = spawnSync(process.execPath, [CLI], { cwd: fixture.repo, env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
  if (child.error) throw child.error;
  return { status: child.status, output: fs.readFileSync(outputFile, 'utf8'), summary: fs.readFileSync(summaryFile, 'utf8'), stderr: child.stderr };
}

function assertVerdict(r: ClassifierRun, kind: 'prose' | 'code', summaryNeedle: string, label: string): void {
  const detail = `output ${JSON.stringify(r.output)}; summary ${JSON.stringify(r.summary)}; stderr ${JSON.stringify(r.stderr)}`;
  assert(r.status === 0, `${label}: expected exit 0, got ${String(r.status)}; ${detail}`);
  assert(r.output === `kind=${kind}\n`, `${label}: expected exactly kind=${kind} in GITHUB_OUTPUT; ${detail}`);
  assert(r.summary.includes(`\`${kind}\``), `${label}: the step summary does not state the verdict; ${detail}`);
  assert(r.summary.includes(summaryNeedle), `${label}: the step summary does not name ${JSON.stringify(summaryNeedle)}; ${detail}`);
}

function pullRequest(base: string, head: string): Record<string, string> {
  return { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge', CLASSIFY_BASE_SHA: base, CLASSIFY_HEAD_SHA: head };
}

function push(ref: string, before: string, after: string): Record<string, string> {
  return { GITHUB_EVENT_NAME: 'push', GITHUB_REF: ref, CLASSIFY_BEFORE: before, CLASSIFY_AFTER: after };
}

const KNOWN_ANSWERS: { paths: string[]; kind: 'prose' | 'code'; why: string }[] = [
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
  { paths: ['openspec/changes/x/handoff/a.json'], kind: 'prose', why: 'anything under openspec' },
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
      assert(isProsePath(sample, { exceptions: [] }), `${sample} is not prose even with no exceptions: the exception ${glob} covers no prose path`);
    }
  });

  await test('change classification: every exception names a reader that exists', () => {
    assert(PROSE_EXCEPTIONS.length > 0, 'the exception list is empty');
    for (const { glob, readBy } of PROSE_EXCEPTIONS) {
      assert(fs.existsSync(path.join(ROOT, readBy)), `exception ${glob} names reader ${readBy}, which does not exist`);
    }
  });

  const fixture = makeFixture();
  const [c0, c1, c2, c3, c4] = fixture.commits;
  try {
    await test('classify-change: a prose-only pull request is prose', () => {
      assertVerdict(classify(fixture, pullRequest(c0, c1)), 'prose', 'Changed paths: 3', 'prose PR');
    });

    await test('classify-change: a pull request touching code is code, naming the path', () => {
      assertVerdict(classify(fixture, pullRequest(c1, c2)), 'code', 'scripts/gate.sh', 'code PR');
    });

    await test('classify-change: a prose-only push to an integration branch is prose', () => {
      assertVerdict(classify(fixture, push('refs/heads/integration/x', c0, c1)), 'prose', 'Changed paths: 3', 'prose push');
    });

    await test('classify-change: renaming an exception into prose is code, judged on the deleted path', () => {
      assertVerdict(classify(fixture, push('refs/heads/integration/x', c2, c3)), 'code', 'docs/deploy.md', 'rename');
    });

    await test('classify-change: a push whose before is all zeros is code, reason "no base"', () => {
      assertVerdict(classify(fixture, push('refs/heads/integration/x', ZEROS, c1)), 'code', 'no base', 'all-zero before');
    });

    await test('classify-change: a base commit not in the fetched history is code', () => {
      assertVerdict(classify(fixture, pullRequest(UNKNOWN_SHA, c1)), 'code', `${UNKNOWN_SHA} is not in the fetched history`, 'unknown base');
    });

    await test('classify-change: an empty diff is code', () => {
      assertVerdict(classify(fixture, push('refs/heads/integration/x', c3, c4)), 'code', 'empty', 'empty diff');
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
  } finally {
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  }
}
