/**
 * One Node major across the repo. `.nvmrc` states it, and code that can read that file does (CI's
 * `node-version-file`, the release preflight, the server's esbuild target). What cannot has to
 * state it again, and this check holds each such place to `.nvmrc`: every workspace's `engines`,
 * every Dockerfile's `node:` image, and `deploy/deploy.sh`'s refusal of other majors. It also
 * fails a literal put back into a workflow or a server bundle. The scenarios run against temp
 * repos so each site is driven through the real file reading.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { test, assert } from '../harness';
import { readWorkspaces } from '../../../scripts/lib/dependency-pins.mjs';
import { nodeMajor } from '../../../scripts/lib/node-major.mjs';

const ROOT = process.cwd();

/** Where a file of one kind states a Node major, as regexes whose first group is the major. */
interface Site {
  files: RegExp;
  statements: RegExp[];
}

const DEPLOY_SCRIPT = 'deploy/deploy.sh';
const DEPLOY_COMPARISON = /%%\.\*\}" = (\d+)/g;

const SITES: Site[] = [
  { files: /(^|\/)(Dockerfile|[^/]+\.Dockerfile)$/, statements: [/^FROM\s+(?:--platform=\S+\s+)?node:(\d+)/gm] },
  { files: /^\.github\/workflows\/[^/]+\.ya?ml$/, statements: [/node-version:\s*['"]?(\d+)/g] },
  { files: /^deploy\/deploy\.sh$/, statements: [DEPLOY_COMPARISON, /needs Node (\d+)/g, /major other than (\d+)/g] },
  { files: /^server\/.+\.(mjs|ts)$/, statements: [/target:\s*['"]node(\d+)/g, /--target=node(\d+)/g] },
];

const differs = (file: string, major: string, expected: number): string[] =>
  Number(major) === expected ? [] : [`${file} states Node ${major}, .nvmrc states ${expected}`];

function enginesFindings(root: string, expected: number): string[] {
  return readWorkspaces(root).flatMap(({ dir, manifest }) => {
    const file = path.posix.join(dir, 'package.json');
    const major = /\d+/.exec((manifest as { engines?: { node?: string } }).engines?.node ?? '');
    return major ? differs(file, major[0], expected) : [`${file} states no engines.node`];
  });
}

function fileFindings(root: string, file: string, site: Site, expected: number): string[] {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  const findings = site.statements.flatMap((statement) => [...text.matchAll(statement)].flatMap((match) => differs(file, match[1], expected)));
  if (file === DEPLOY_SCRIPT && !text.match(DEPLOY_COMPARISON)) findings.push(`${file} no longer compares the Node major where this check reads it`);
  return findings;
}

/** `file states Node n` for every statement in `files` that differs from `.nvmrc`, plus one for
 *  each place this check expects a statement and finds none. */
function nodeMajorFindings(root: string, files: string[]): string[] {
  const expected = nodeMajor(root);
  const stated = files.flatMap((file) => SITES.filter((site) => site.files.test(file)).flatMap((site) => fileFindings(root, file, site, expected)));
  return [...enginesFindings(root, expected), ...stated];
}

/** A repo stating 26 at every site. */
const AGREEING: Record<string, string> = {
  '.nvmrc': '26\n',
  'package.json': JSON.stringify({ name: 'root', workspaces: ['contract', 'server'], engines: { node: '>=26' } }),
  'contract/package.json': JSON.stringify({ name: '@x/contract', engines: { node: '>=26' } }),
  'server/package.json': JSON.stringify({ name: '@x/server', engines: { node: '>=26' } }),
  '.github/workflows/ci.yml': 'steps:\n  - uses: actions/setup-node@v5\n    with:\n      node-version: 26\n',
  'deploy/Dockerfile': 'FROM node:26.13.1-bookworm-slim@sha256:abc AS build\nFROM node:26.13.1-bookworm-slim@sha256:abc AS runtime\n',
  'deploy/loadtest/Dockerfile': 'ARG SERVER_IMAGE\nFROM --platform=linux/amd64 node:26-bookworm AS build\nFROM ${SERVER_IMAGE}\n',
  'deploy/cloudrun/site.Dockerfile': 'FROM node:26-bookworm\n',
  'deploy/deploy.sh': '# refuses a Node major other than 26\n[ "${version%%.*}" = 26 ] || whim_fail "deploy needs Node 26"\n',
  'server/dev.mjs': "build({ target: 'node26' });\n",
};

function findingsFor(changes: Record<string, string>): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-node-major-'));
  try {
    const repo = { ...AGREEING, ...changes };
    for (const [file, text] of Object.entries(repo)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    return nodeMajorFindings(dir, Object.keys(repo));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function run(): Promise<void> {
  await test('node major: every place the repo states it agrees with .nvmrc', () => {
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the suite runs inside the repo's own toolchain, which has git on PATH
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
    for (const file of ['deploy/Dockerfile', DEPLOY_SCRIPT]) assert(tracked.includes(file), `${file} is not tracked: the check read nothing there`);
    const findings = nodeMajorFindings(ROOT, tracked);
    assert(findings.length === 0, findings.join('; '));
  });

  await test('node major: a repo that agrees draws no finding (the scenarios below change one place each)', () => {
    const findings = findingsFor({});
    assert(findings.length === 0, `expected no finding, got ${JSON.stringify(findings)}`);
  });

  await test('node major: one stated major changed at any one site is found, naming that file', () => {
    const sites = Object.keys(AGREEING).filter((file) => file !== '.nvmrc');
    for (const file of sites) {
      // Each statement on its own: the first 26 changed, then the second, and so on.
      const parts = AGREEING[file].split(/(?<=node:|node-version: |Node |other than |" = |>=|'node)26/);
      assert(parts.length > 1, `${file}: the fixture states no major`);
      for (let changed = 1; changed < parts.length; changed++) {
        const text = parts.reduce((out, part, i) => out + (i === changed ? '22' : '26') + part);
        const findings = findingsFor({ [file]: text });
        assert(
          findings.length === 1 && findings[0] === `${file} states Node 22, .nvmrc states 26`,
          `${file}, statement ${changed}: expected one finding naming it, got ${JSON.stringify(findings)}`,
        );
      }
    }
  });

  await test('node major: moving .nvmrc alone names every site', () => {
    const findings = findingsFor({ '.nvmrc': '28\n' });
    for (const file of Object.keys(AGREEING).filter((f) => f !== '.nvmrc')) {
      assert(findings.some((f) => f.startsWith(`${file} states Node 26, .nvmrc states 28`)), `${file} not named: ${JSON.stringify(findings)}`);
    }
  });

  await test('node major: a manifest without engines, or a deploy script whose comparison moved, fails', () => {
    const bare = findingsFor({ 'server/package.json': JSON.stringify({ name: '@x/server' }) });
    assert(bare.join() === 'server/package.json states no engines.node', JSON.stringify(bare));
    const moved = findingsFor({ 'deploy/deploy.sh': 'require_node "needs Node 26"\n' });
    assert(moved.join() === 'deploy/deploy.sh no longer compares the Node major where this check reads it', JSON.stringify(moved));
  });

  await test('node major: it is read from the checkout, whatever folder the command was started in', () => {
    const file = pathToFileURL(path.join(ROOT, 'scripts/lib/node-major.mjs')).href;
    const code = `const m = await import(${JSON.stringify(file)}); console.log(m.nodeTarget());`;
    const elsewhere = execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: os.tmpdir(), encoding: 'utf8' });
    assert(elsewhere.trim() === `node${nodeMajor(ROOT)}`, `got ${JSON.stringify(elsewhere)}`);
  });
}
