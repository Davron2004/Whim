#!/usr/bin/env node
/**
 * CI's change classifier (spec `ci-change-classification`): writes `kind=prose` or `kind=code` and
 * `count=<changed paths>` to `$GITHUB_OUTPUT` and the verdict, its deciding path or reason and the
 * path count to `$GITHUB_STEP_SUMMARY`; to stdout when either is unset. Run with the repo root of a
 * checkout that holds the full history as the working directory. CI runs the copy of this file at
 * the diff's base commit, so a change that breaks it cannot classify itself.
 *
 * Inputs (environment):
 *   GITHUB_EVENT_NAME                      `pull_request` or `push`; anything else is `code`.
 *   GITHUB_REF                             push: `refs/heads/main` is always `code`; only
 *                                          `refs/heads/integration/**` is diffed.
 *   CLASSIFY_BASE_SHA, CLASSIFY_HEAD_SHA   pull_request: diffed as `base...head` (from the merge base).
 *   CLASSIFY_BEFORE, CLASSIFY_AFTER        push: `after` is diffed from `git merge-base origin/main
 *                                          after`, the same range the PR run on that commit diffs.
 *
 * Whatever it cannot establish is `code`: an all-zero or missing SHA, a commit not in the fetched
 * history, a merge base it cannot compute, a failing git, an empty diff, and anything thrown. A
 * rename is judged as the deletion of the old path and the addition of the new one. It exits 0 once
 * a verdict is written, 1 when it cannot write `$GITHUB_OUTPUT`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { classifyPaths, exceptionFor } from '../lib/change-classification.mjs';

const SHA = /^[0-9a-f]{7,64}$/;
const ALL_ZEROS = /^0+$/;
const INTEGRATION_REF = 'refs/heads/integration/';
const MAIN = 'origin/main';

function git(args) {
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- intentional: runs in CI's own checkout toolchain, whose `git` on PATH is the one actions/checkout used
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

/** Whether `sha` names a commit in this clone. A git that cannot start is an error, not a "no". */
function commitExists(sha) {
  try {
    git(['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch (error) {
    if (typeof error?.status === 'number') return false;
    throw error;
  }
}

function code(reason) {
  return { kind: 'code', reason, deciding: null, count: 0 };
}

/** The merge base of `origin/main` and `sha`, or null when git cannot compute one. */
function mergeBaseWithMain(sha) {
  try {
    const base = git(['merge-base', MAIN, sha]).trim();
    return SHA.test(base) ? base : null;
  } catch (error) {
    if (typeof error?.status === 'number') return null;
    throw error;
  }
}

/**
 * The diff range for this event, or a `code` verdict when there is none to trust. A null `from` is
 * the merge base with `origin/main`, computed once `to` is known to be a commit.
 */
function rangeFor(env) {
  const event = env.GITHUB_EVENT_NAME ?? '';
  if (event === 'push') {
    const ref = env.GITHUB_REF ?? '';
    if (ref === 'refs/heads/main') return { verdict: code('a push to main always runs the full pipeline') };
    if (!ref.startsWith(INTEGRATION_REF)) return { verdict: code(`push to \`${ref}\`, not an integration branch`) };
    const before = env.CLASSIFY_BEFORE ?? '';
    if (before === '' || ALL_ZEROS.test(before)) return { verdict: code('no base: the push has no `before` commit') };
    return { from: null, to: env.CLASSIFY_AFTER ?? '', separator: '..' };
  }
  if (event === 'pull_request') {
    return { from: env.CLASSIFY_BASE_SHA ?? '', to: env.CLASSIFY_HEAD_SHA ?? '', separator: '...' };
  }
  return { verdict: code(`event \`${event}\` is not a pull_request or a push`) };
}

/** Repo-relative paths from `git diff --name-status -z`: both paths of a two-path entry. */
function changedPaths(output) {
  const tokens = output.split('\0').filter((token) => token.length > 0);
  const paths = new Set();
  let at = 0;
  while (at < tokens.length) {
    const width = /^[RC]/.test(tokens[at]) ? 2 : 1;
    for (const path of tokens.slice(at + 1, at + 1 + width)) paths.add(path);
    at += 1 + width;
  }
  return [...paths];
}

function classify(env) {
  const range = rangeFor(env);
  if (range.verdict) return range.verdict;
  for (const sha of range.from === null ? [range.to] : [range.from, range.to]) {
    if (!SHA.test(sha)) return code(`\`${sha}\` is not a commit SHA`);
    if (!commitExists(sha)) return code(`commit ${sha} is not in the fetched history`);
  }
  const from = range.from ?? mergeBaseWithMain(range.to);
  if (from === null) return code(`no merge base of ${MAIN} and ${range.to}`);
  const paths = changedPaths(git(['diff', '--name-status', '--no-renames', '-z', `${from}${range.separator}${range.to}`]));
  if (paths.length === 0) return code('the diff is empty');
  const { kind, offending } = classifyPaths(paths);
  if (kind === 'prose') return { kind, reason: 'every changed path is allowlisted prose', deciding: null, count: paths.length };
  const exception = exceptionFor(offending);
  const reason = exception ? `an exception, read by \`${exception.readBy}\`` : 'not allowlisted prose';
  return { kind, reason, deciding: offending, count: paths.length };
}

function summary(verdict) {
  const lines = [`### Change classification: \`${verdict.kind}\``, ''];
  if (verdict.deciding !== null) lines.push(`- Deciding path: \`${verdict.deciding}\``);
  lines.push(`- Reason: ${verdict.reason}`, `- Changed paths: ${verdict.count}`, '');
  return lines.join('\n');
}

/** One line naming what failed: the error's first line, plus git's own first stderr line. */
function describe(error) {
  const message = (error instanceof Error ? error.message : String(error)).split('\n')[0];
  const stderr = typeof error?.stderr === 'string' ? error.stderr.trim().split('\n')[0] : '';
  return stderr ? `${message} (${stderr})` : message;
}

let verdict;
try {
  verdict = classify(process.env);
} catch (error) {
  verdict = code(`classifier error: ${describe(error)}`);
}

const outputFile = process.env.GITHUB_OUTPUT;
const outputLine = `kind=${verdict.kind}\ncount=${verdict.count}\n`;
try {
  if (outputFile) fs.appendFileSync(outputFile, outputLine);
  else process.stdout.write(outputLine);
} catch (error) {
  process.stderr.write(`classify-change: cannot write GITHUB_OUTPUT: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

const summaryFile = process.env.GITHUB_STEP_SUMMARY;
try {
  if (summaryFile) fs.appendFileSync(summaryFile, summary(verdict));
  else process.stdout.write(summary(verdict));
} catch (error) {
  process.stderr.write(`classify-change: cannot write the step summary: ${error instanceof Error ? error.message : String(error)}\n`);
}
