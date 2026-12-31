/**
 * Deploy artifacts acceptance (public-generation-server chain-12, tasks 13.5 and 13.6). Scaffolded by
 * chain-1 (task 2.5); chain-15 added the web-site sub-suite call; chain-12 fills the module.
 *
 * Static tripwires over deploy/, the root ignore files and server/src/ hold the invariants of
 * specs/server-deployment: the pinned, non-root, secret-free image; the hardened server service
 * (cap_drop ALL plus exactly SYS_CHROOT); the stream-safe API proxy and the pages host route table;
 * hostnames only in config; the capacity profiles. Each checker is a pure function over file text,
 * and each also runs against a planted weakening, so none can pass vacuously.
 *
 * The operator scripts run for real under bash, in a throwaway git checkout, with PATH stubs for
 * gcloud, node, dig and curl: no GCP call, no network, no real secret.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import { APP_VERSION_HEADER, BUILD_HEADER, CONSENT_HEADER, PLATFORM_HEADER, PROTOCOL_HEADER, PROTOCOL_LEVEL } from '@whim/contract';
import { caught, check, eq, section } from './harness';
import { captureLogs } from './log-capture';
import { ROOT_FILES } from '../src/site/build';
import { runWebSiteTests } from './web-site.suite';
import { runLoadTestTests } from './loadtest.suite';
import { PROTOCOL_HEADERS, REFUSED, TIMED_OUT, creditsResponse, healthyCredits, machinePipeline, refusedResponse, within } from './route-doubles';
import { ScriptedModelClient } from './scripted-model';
import { readSseResponse } from './sse-reader';
import { createApp } from '../src/app';
import { benchEnvelopeHeaders } from '../src/bench-envelope';
import { createServerLogger, log as serverLog } from '../src/logger';
import { KEEP_PERIOD_VARIABLES, loadServerConfig, ServerConfigError } from '../src/config';
import { createStubPipeline } from '../src/pipeline';
import { InMemoryUsageStore } from '../src/usage-store';
import { InMemoryWaitlistStore } from '../src/waitlist/store';
import { TRAP_FIELD } from '../src/routes/beta-signup';
import { BALANCE_LOW_MESSAGE, BALANCE_UNREADABLE_MESSAGE, BALANCE_UNREADABLE_MS, checkCredit, invalidateCreditCache, type CreditTransport } from '../src/admission/credit';
import { createProviderBreaker, PROVIDER_BREAKER_OPEN_MESSAGE } from '../src/admission/provider-breaker';
import { modelFailureOf } from '../src/model-failure';
import { OpenRouterClient, OpenRouterNetworkError } from '../src/openrouter';
import { cachedPolicy, ModelContentPolicy, PolicyUnavailableError, type ContentPolicy, type PolicyCheckResult } from '../src/policy';
import { defaultModelRoster, openRouterModelClient } from '../src/generation/model';
import type { Clock } from '../src/generation/machine';
import * as releaseConfig from '../../src/host/launcher/release-config';
import { MANIFESTS, keepLimit, latestVersion } from '../../contract/src/disclosure-manifest';
import { declaredRuntimePackages } from '../build.mjs';

const ROOT = process.cwd();
/** The ceiling on every script this suite runs. The scripts never wait on a clock (sleep and the
 *  network are stubbed), so this only bounds a hang. A run is CPU-bound and stretches with load: the
 *  slowest took about 1 s idle and 24 s at background QoS beside a busy CPU, how a background
 *  agent's gate runs, where the old fixed 10 s and 60 s timeouts killed scripts mid-run (#144). */
const SPAWN_HANG_MS = 180_000;

function readRepoFile(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function listFilesUnder(rel: string): string[] {
  return fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true }).flatMap((entry) => {
    const child = `${rel}/${entry.name}`;
    return entry.isDirectory() ? listFilesUnder(child) : [child];
  });
}

function readFiles(rels: readonly string[]): Map<string, string> {
  return new Map(rels.map((rel) => [rel, readRepoFile(rel)]));
}

/** Every deploy artifact: deploy/** plus the root ignore files that shape the image and the upload. */
function deployFiles(): Map<string, string> {
  return readFiles([...listFilesUnder('deploy'), '.dockerignore', '.gcloudignore']);
}

/** Replaces `from` with `to`, and throws when `from` is absent so a planted weakening can't miss. */
function plant(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`setup: planted weakening did not apply: ${JSON.stringify(from)}`);
  return text.replace(from, to);
}

function withFile(files: ReadonlyMap<string, string>, rel: string, text: string): Map<string, string> {
  return new Map([...files, [rel, text]]);
}

function checkClean(name: string, problems: readonly string[]): void {
  check(name, problems.length === 0, problems.join(' | '));
}

function checkCaught(name: string, problems: readonly string[], needle: string): void {
  check(name, problems.some((problem) => problem.includes(needle)), `problems: ${JSON.stringify(problems)}`);
}

function lockfileVersion(pkg: string): string {
  const lock = JSON.parse(readRepoFile('package-lock.json')) as { packages: Record<string, { version?: string }> };
  const version = lock.packages[`node_modules/${pkg}`]?.version;
  if (!version) throw new Error(`setup: ${pkg} is not resolved in package-lock.json`);
  return version;
}

function envEntries(text: string): Array<[string, string]> {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('#'))
    .map((line): [string, string] => {
      const at = line.indexOf('=');
      return at > 0 ? [line.slice(0, at), line.slice(at + 1)] : [line, ''];
    });
}

// ---------------------------------------------------------------------------------------------
// Secrets

const SECRET_NAME = /(?:^|_)(?:API_?KEY|KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?)$/i;
const KEY_SHAPED_VALUE = /\bsk-(?:or-)?(?:v1-)?[A-Za-z0-9]{16,}/;

/** Names that end like a secret but hold no secret, per file: fluent-bit's `time_key` names the
 *  JSON field that carries the record's timestamp. */
const NON_SECRET_NAMES: ReadonlyMap<string, ReadonlySet<string>> = new Map([['deploy/vm/ops-agent.yaml', new Set(['time_key'])]]);

function isLiteralValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed !== '' && !trimmed.startsWith('$') && !trimmed.startsWith('"$');
}

/** NAME=value tokens (shell, env files, Dockerfile ENV/ARG, compose list form), the Dockerfile's
 *  legacy `ENV NAME value`, and YAML `NAME: value` mappings. */
function assignmentsOnLine(line: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  const tokens = line.trim().split(/\s+/);
  for (const token of tokens) {
    const at = token.indexOf('=');
    if (at > 0 && /^[A-Za-z_]\w*$/.test(token.slice(0, at))) found.push([token.slice(0, at), token.slice(at + 1)]);
  }
  if (tokens[0] === 'ENV' && tokens.length >= 3 && !tokens[1]!.includes('=')) {
    found.push([tokens[1]!, tokens.slice(2).join(' ')]);
  }
  const yaml = /^-?\s*([A-Za-z_]\w*):\s+(\S.*)$/.exec(line.trim());
  if (yaml) found.push([yaml[1]!, yaml[2]!]);
  return found;
}

function secretProblems(files: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [rel, text] of files) {
    if (KEY_SHAPED_VALUE.test(text)) problems.push(`${rel} holds a key-shaped value`);
    text.split('\n').forEach((line, index) => {
      for (const [name, value] of assignmentsOnLine(line)) {
        if (SECRET_NAME.test(name) && isLiteralValue(value) && !NON_SECRET_NAMES.get(rel)?.has(name)) {
          problems.push(`${rel}:${index + 1} sets secret-named ${name} to a value`);
        }
      }
    });
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Dockerfile

interface DockerInstruction {
  readonly keyword: string;
  readonly args: string;
  readonly line: number;
}

function dockerInstructions(text: string): DockerInstruction[] {
  const instructions: DockerInstruction[] = [];
  let pending = '';
  let startLine = 0;
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim();
    if (pending === '' && (line === '' || line.startsWith('#'))) return;
    if (pending === '') startLine = index + 1;
    if (line.endsWith('\\')) {
      pending += `${line.slice(0, -1)} `;
      return;
    }
    const full = `${pending}${line}`;
    pending = '';
    const space = full.indexOf(' ');
    const keyword = space < 0 ? full : full.slice(0, space);
    instructions.push({ keyword: keyword.toUpperCase(), args: space < 0 ? '' : full.slice(space + 1).trim(), line: startLine });
  });
  return instructions;
}

const PINNED_IMAGE = /^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/;

/** `externalArgs` are the build args an image reference may name instead of a digest: a global ARG with
 *  no default is supplied by the caller, so it is not itself a registry pin to check. */
function fromProblems(instructions: readonly DockerInstruction[], externalArgs: ReadonlySet<string> = new Set()): string[] {
  const problems: string[] = [];
  const stages = new Set<string>();
  for (const instruction of instructions.filter((i) => i.keyword === 'FROM')) {
    const parts = instruction.args.split(/\s+/).filter((part) => !part.startsWith('--platform'));
    const image = parts[0] ?? '';
    const argName = /^\$\{(\w+)\}$/.exec(image)?.[1] ?? '';
    if (!stages.has(image) && !externalArgs.has(argName) && !PINNED_IMAGE.test(image)) {
      problems.push(`FROM ${image} (line ${instruction.line}) is not pinned by digest`);
    }
    if (parts[1]?.toUpperCase() === 'AS' && parts[2]) stages.add(parts[2]);
  }
  return problems;
}

/** The load-test image: its build stage is pinned like the server's, its runtime stage builds on the
 *  `${SERVER_IMAGE}` build arg the replay script passes (declared without a default). */
function loadtestDockerfileProblems(text: string): string[] {
  const instructions = dockerInstructions(text);
  const external = new Set(instructions.filter((i) => i.keyword === 'ARG' && !i.args.includes('=')).map((i) => i.args));
  return fromProblems(instructions, external);
}

function playwrightPinProblems(text: string, version: string): string[] {
  const pins = [...text.matchAll(/playwright@([\w.-]+)/g)].map((match) => match[1]!);
  const problems = pins.filter((pin) => pin !== version).map((pin) => `the image pins playwright@${pin}, the lockfile resolves ${version}`);
  if (pins.length === 0) problems.push('the image installs no pinned playwright@<version>');
  return problems;
}

/** A tooling file (devcontainer, CI) that must carry the lockfile's Playwright version in `pattern`'s
 *  first capture group: every match must equal it, and a file with no match fails closed. */
function playwrightSiteProblems(site: string, text: string, pattern: RegExp, what: string, version: string): string[] {
  const found = [...text.matchAll(pattern)].map((match) => match[1]!);
  const problems = found.filter((pin) => pin !== version).map((pin) => `${site}: ${what} is ${pin}, the lockfile resolves ${version}`);
  if (found.length === 0) problems.push(`${site}: no ${what} found`);
  return problems;
}

const SECCOMP_PATH = /deploy\/seccomp\/chromium-playwright-(\d+(?:\.\d+)+)\.json/g;

function seccompSiteProblems(site: string, text: string, version: string, seccompFiles: readonly string[]): string[] {
  const problems = playwrightSiteProblems(site, text, SECCOMP_PATH, 'seccomp profile version', version);
  const file = `chromium-playwright-${version}.json`;
  if (!seccompFiles.includes(file)) problems.push(`${site}: deploy/seccomp/${file} is not vendored`);
  return problems;
}

function devcontainerPlaywrightProblems(files: ReadonlyMap<string, string>, version: string, seccompFiles: readonly string[]): string[] {
  const text = (rel: string): string => files.get(rel) ?? '';
  return [
    ...seccompSiteProblems('.devcontainer/devcontainer.json', text('.devcontainer/devcontainer.json'), version, seccompFiles),
    ...seccompSiteProblems('.devcontainer/run-loop.sh', text('.devcontainer/run-loop.sh'), version, seccompFiles),
    ...playwrightPinProblems(text('.devcontainer/Dockerfile'), version).map((problem) => `.devcontainer/Dockerfile: ${problem}`),
    ...playwrightPinProblems(text('.github/workflows/invariants.yml'), version).map((problem) => `.github/workflows/invariants.yml: ${problem}`),
    ...playwrightSiteProblems('.github/workflows/invariants.yml', text('.github/workflows/invariants.yml'), /playwright-\$\{\{ runner\.os \}\}-(\d+(?:\.\d+)+)/g, 'browser cache key version', version),
  ];
}

function finalStageProblems(stage: readonly DockerInstruction[]): string[] {
  const problems: string[] = [];
  const user = stage.filter((i) => i.keyword === 'USER').at(-1)?.args ?? '';
  const uid = user.split(':')[0] ?? '';
  if (!/^\d+$/.test(uid) || Number(uid) === 0) problems.push(`the final user is ${user || 'unset'}, not a fixed non-root uid`);
  for (const instruction of stage) {
    if ((instruction.keyword === 'COPY' || instruction.keyword === 'ADD') && !instruction.args.startsWith('--from=')) {
      problems.push(`the runtime stage copies from the build context (line ${instruction.line})`);
    }
  }
  return problems;
}

function envCopyProblems(instructions: readonly DockerInstruction[]): string[] {
  return instructions
    .filter((i) => (i.keyword === 'COPY' || i.keyword === 'ADD') && /\.env(?:$|[\s.])/.test(i.args))
    .map((i) => `line ${i.line} copies an env file: ${i.keyword} ${i.args}`);
}

function dockerfileProblems(text: string, playwrightVersion: string): string[] {
  const instructions = dockerInstructions(text);
  const lastFrom = instructions.map((i) => i.keyword).lastIndexOf('FROM');
  if (lastFrom < 0) return ['the Dockerfile has no FROM'];
  return [
    ...fromProblems(instructions),
    ...playwrightPinProblems(text, playwrightVersion),
    ...finalStageProblems(instructions.slice(lastFrom)),
    ...envCopyProblems(instructions),
    ...secretProblems(new Map([['deploy/Dockerfile', text]])),
  ];
}

/** The runtime stage's resolve check: the command of its `RUN` that resolves every dependency of
 *  server/package.json, which must run as the non-root user, and the WORKDIR it runs in; or why there
 *  is none. */
function resolveStep(dockerfile: string): { command: string; workdir: string } | string {
  const runtime = dockerStages(dockerInstructions(dockerfile)).at(-1)?.body ?? [];
  const at = runtime.findIndex((i) => i.keyword === 'RUN' && i.args.includes('import.meta.resolve'));
  if (at < 0) return 'the runtime stage has no RUN that resolves the server dependencies';
  const user = runtime.slice(0, at).filter((i) => i.keyword === 'USER').at(-1)?.args.split(':')[0] ?? '';
  if (!/^[1-9]\d*$/.test(user)) return 'the resolve check does not run as the non-root user';
  const workdir = runtime.slice(0, at).filter((i) => i.keyword === 'WORKDIR').reduce((dir, i) => absoluteIn(dir, i.args), '/');
  return { command: runtime[at]!.args, workdir };
}

/** Runs the step's command as `docker build` does, with `/bin/sh -c` in its WORKDIR; `appDir` stands
 *  for the image's `/app`. */
function runResolveStep(step: { command: string; workdir: string }, appDir: string): SpawnSyncReturns<string> {
  const cwd = path.join(appDir, path.posix.relative('app', step.workdir));
  const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` };
  return spawnSync('/bin/sh', ['-c', step.command], { cwd, env, encoding: 'utf8', timeout: SPAWN_HANG_MS });
}

/** A temp `/app` with `server/package.json` declaring `declared`, and in each `installed` directory
 *  (relative to `/app`) an empty package named by its last path segment. */
function withImageApp(declared: readonly string[], installed: readonly string[], body: (appDir: string) => void): void {
  const appDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'whim-image-app-')));
  try {
    fs.mkdirSync(path.join(appDir, 'server'));
    fs.writeFileSync(path.join(appDir, 'server', 'package.json'), JSON.stringify({ dependencies: Object.fromEntries(declared.map((name) => [name, '1.0.0'])) }));
    for (const dir of installed) {
      fs.mkdirSync(path.join(appDir, dir), { recursive: true });
      fs.writeFileSync(path.join(appDir, dir, 'package.json'), JSON.stringify({ name: path.basename(dir), exports: './index.js' }));
      fs.writeFileSync(path.join(appDir, dir, 'index.js'), '');
    }
    body(appDir);
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
}

function imageResolveStepTests(files: ReadonlyMap<string, string>): void {
  section("Deploy artifacts: the image build resolves the server's dependencies (the RUN step's own command, run here)");
  const dockerfile = files.get('deploy/Dockerfile') ?? '';
  const step = resolveStep(dockerfile);
  check('the runtime stage resolves them as the non-root user', typeof step !== 'string', String(step));
  if (typeof step === 'string') return;
  check('... reading the server/package.json the build stage carries', dockerfile.includes('COPY --from=build /src/server/package.json ./server/package.json\n'));
  checkCaught('  red: a runtime stage without the step fails', [String(resolveStep(plant(dockerfile, 'import.meta.resolve(name)', 'name')))], 'no RUN that resolves');
  checkCaught('  red: the step run as root fails', [String(resolveStep(plant(dockerfile, 'USER 10001:10001\n', '')))], 'non-root user');

  withImageApp(['at-root', 'nested', '@whim/contract'], ['node_modules/at-root', 'server/node_modules/nested'], (appDir) => {
    const run = runResolveStep(step, appDir);
    check('every dependency resolving, from either tree, passes (the bundled @whim packages are not looked for)', run.status === 0, `${run.status}: ${run.stderr}`);
  });
  // `elsewhere` is installed, but in a directory Node does not search from /app/server.
  withImageApp(['at-root', 'elsewhere', 'absent'], ['node_modules/at-root', 'node_modules/server/elsewhere'], (appDir) => {
    const run = runResolveStep(step, appDir);
    const named = `do not resolve from ${path.join(appDir, 'server')}: elsewhere, absent`;
    check('  red: dependencies that do not resolve from /app/server fail the build, each named', run.status === 1 && run.stderr.includes(named), `${run.status}: ${run.stderr}`);
  });
  const here = runResolveStep(step, ROOT);
  check('every dependency server/package.json declares today resolves from server/', here.status === 0, `${here.status}: ${here.stderr}`);
}

/** The runtime stage turns the build arg into the environment the server reads, defaulting to
 *  `"unknown"` for any build the release pipeline didn't make (developer-observability D13). */
function commitBakeProblems(text: string): string[] {
  const instructions = dockerInstructions(text);
  const runtime = instructions.slice(instructions.map((i) => i.keyword).lastIndexOf('FROM'));
  const has = (keyword: string, args: string): boolean => runtime.some((i) => i.keyword === keyword && i.args === args);
  const problems: string[] = [];
  if (!has('ARG', 'WHIM_COMMIT=unknown')) problems.push('the runtime stage lacks ARG WHIM_COMMIT=unknown');
  if (!has('ENV', 'WHIM_COMMIT=$WHIM_COMMIT')) problems.push('the runtime stage lacks ENV WHIM_COMMIT=$WHIM_COMMIT');
  return problems;
}

/** The commit describes the image's bytes, never what the deploy step believed: nothing outside the
 *  image build may name WHIM_COMMIT, since a compose, env or profile value would override the baked one. */
function runtimeCommitProblems(files: ReadonlyMap<string, string>): string[] {
  return [...files]
    .filter(([rel, text]) => rel !== 'deploy/Dockerfile' && rel !== 'deploy/cloudbuild.yaml' && text.includes('WHIM_COMMIT'))
    .map(([rel]) => `${rel} names WHIM_COMMIT outside the image build`);
}

function imageUidOf(dockerfile: string): string {
  const instructions = dockerInstructions(dockerfile);
  return (instructions.filter((i) => i.keyword === 'USER').at(-1)?.args ?? '').split(':')[0] ?? '';
}

// ---------------------------------------------------------------------------------------------
// The image's production dependency closure: where npm puts each package (package-lock.json),
// which of those directories the runtime stage copies and to where (deploy/Dockerfile), and whether
// Node, resolving from the server entry inside the image, finds every package the server needs.

interface LockEntry {
  readonly link?: boolean;
  readonly dev?: boolean;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

type LockPackages = Readonly<Record<string, LockEntry>>;

/** One resolution npm's layout must keep working: `from` (a lockfile location, `server` for the
 *  workspace) imports `name`, which Node finds at the lockfile location `to`. */
interface ClosureEdge {
  readonly from: string;
  readonly name: string;
  readonly to: string;
}

/** Node's bare-specifier lookup over a set of package directories (`/`-separated, no leading slash):
 *  `<dir>/node_modules/<name>` for `dir` and each ancestor not itself named `node_modules`. */
function nodeResolve(fromDir: string, name: string, has: (dir: string) => boolean): string | undefined {
  const parts = fromDir === '' ? [] : fromDir.split('/');
  for (let i = parts.length; i >= 0; i--) {
    if (i > 0 && parts[i - 1] === 'node_modules') continue;
    const base = parts.slice(0, i).join('/');
    const candidate = base === '' ? `node_modules/${name}` : `${base}/node_modules/${name}`;
    if (has(candidate)) return candidate;
  }
  return undefined;
}

function packageNameOf(location: string): string {
  return location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length);
}

/** The production closure `npm ci --omit=dev --workspace <workspace>` installs for the runtime
 *  packages, walked through the lockfile the way Node resolves: every location and every edge. */
function productionClosure(lock: LockPackages, workspace: string, roots: readonly string[]): { locations: Set<string>; edges: ClosureEdge[]; problems: string[] } {
  const locations = new Set<string>();
  const edges: ClosureEdge[] = [];
  const problems: string[] = [];
  const has = (dir: string): boolean => dir in lock && lock[dir]?.dev !== true;
  const pending: ImportRequest[] = roots.map((name) => ({ from: workspace, name, optional: false }));
  for (let next = pending.shift(); next; next = pending.shift()) {
    const to = nodeResolve(next.from, next.name, has);
    if (!to) {
      if (!next.optional) problems.push(`${next.name}, imported from ${next.from}, is not a production package in package-lock.json`);
      continue;
    }
    edges.push({ from: next.from, name: next.name, to });
    if (!locations.has(to)) pending.push(...importsOf(to, lock[to] ?? {}));
    locations.add(to);
  }
  return { locations, edges, problems };
}

interface ImportRequest {
  readonly from: string;
  readonly name: string;
  readonly optional: boolean;
}

/** What npm installs for a lockfile entry: its dependencies, its optional dependencies (absent on
 *  another platform) and its peers (unless marked optional). A workspace link installs nothing here. */
function importsOf(location: string, entry: LockEntry): ImportRequest[] {
  if (entry.link) return [];
  const request = (optional: (name: string) => boolean) => (name: string): ImportRequest => ({ from: location, name, optional: optional(name) });
  return [
    ...Object.keys(entry.dependencies ?? {}).map(request(() => false)),
    ...Object.keys(entry.optionalDependencies ?? {}).map(request(() => true)),
    ...Object.keys(entry.peerDependencies ?? {}).map(request((name) => entry.peerDependenciesMeta?.[name]?.optional === true)),
  ];
}

function absoluteIn(workdir: string, target: string): string {
  return path.posix.resolve('/', workdir, target).slice(1);
}

interface ImageModel {
  /** The workspace the deps stage installs (`--workspace <name>`), a lockfile location. */
  readonly workspace: string;
  /** The deps stage's WORKDIR, where the lockfile's locations are installed. */
  readonly depsRoot: string;
  /** The runtime stage's `COPY --from=<deps stage>` pairs, in order: absolute source, absolute destination. */
  readonly copies: ReadonlyArray<{ readonly from: string; readonly to: string; readonly line: number }>;
  /** Directories the deps stage's RUN creates with `mkdir -p`, absolute. */
  readonly made: readonly string[];
  /** The deps stage's RUN text, for its guards. */
  readonly depsRun: string;
  /** The directory of the script the runtime CMD starts, absolute. */
  readonly entryDir: string;
}

/** Splits a Dockerfile into stages: each FROM's name (`AS x`) and its instructions. */
function dockerStages(instructions: readonly DockerInstruction[]): Array<{ name: string; body: DockerInstruction[] }> {
  const stages: Array<{ name: string; body: DockerInstruction[] }> = [];
  for (const instruction of instructions) {
    if (instruction.keyword === 'FROM') {
      const parts = instruction.args.split(/\s+/);
      stages.push({ name: parts[1]?.toUpperCase() === 'AS' ? (parts[2] ?? '') : '', body: [] });
    } else {
      stages.at(-1)?.body.push(instruction);
    }
  }
  return stages;
}

function imageModel(dockerfile: string): ImageModel | string {
  const stages = dockerStages(dockerInstructions(dockerfile));
  const deps = stages.find((stage) => stage.body.some((i) => i.keyword === 'RUN' && /\bnpm ci\b/.test(i.args) && i.args.includes('--omit=dev')));
  const runtime = stages.at(-1);
  if (!deps || !runtime || deps === runtime) return 'the Dockerfile has no deps stage (npm ci --omit=dev) before its runtime stage';
  const workspace = /--workspace[= ](\S+)/.exec(deps.body.map((i) => i.args).join('\n'))?.[1];
  if (!workspace) return 'the deps stage installs no --workspace';
  const runtimeStage = runtimeStageModel(runtime.body, deps.name);
  if (runtimeStage.entryDir === '') return 'the runtime stage has no exec-form CMD naming the server entry';
  return { workspace, ...depsStageModel(deps.body), ...runtimeStage };
}

/** The deps stage's install root (its WORKDIR), its RUN text and the directories `mkdir -p` makes. */
function depsStageModel(body: readonly DockerInstruction[]): Pick<ImageModel, 'depsRoot' | 'depsRun' | 'made'> {
  let depsRoot = '';
  const runs: string[] = [];
  const made: string[] = [];
  for (const instruction of body) {
    if (instruction.keyword === 'WORKDIR') depsRoot = absoluteIn(depsRoot, instruction.args);
    if (instruction.keyword !== 'RUN') continue;
    runs.push(instruction.args);
    const root = depsRoot;
    for (const match of instruction.args.matchAll(/\bmkdir -p ((?:[^\s&;|]+\s*)+)/g)) {
      made.push(...match[1]!.trim().split(/\s+/).map((dir) => absoluteIn(root, dir)));
    }
  }
  return { depsRoot, depsRun: runs.join('\n'), made };
}

/** The script an exec-form `CMD ["node", …, "<script>"]` starts, or undefined for any other form:
 *  a shell line, or arguments for an ENTRYPOINT. */
function execFormScript(args: string): string | undefined {
  try {
    const words = JSON.parse(args) as unknown;
    return Array.isArray(words) && words[0] === 'node' && words.length > 1 ? String(words.at(-1)) : undefined;
    // eslint-disable-next-line no-restricted-syntax -- intentional: a shell-form CMD is not JSON, and the caller reports it by name
  } catch {
    return undefined;
  }
}

/** The runtime stage's copies out of the deps stage (each resolved against the WORKDIR in force) and
 *  the directory of the script its CMD starts. */
function runtimeStageModel(body: readonly DockerInstruction[], depsStage: string): Pick<ImageModel, 'copies' | 'entryDir'> {
  let workdir = '';
  let entryDir = '';
  const copies: Array<{ from: string; to: string; line: number }> = [];
  for (const instruction of body) {
    if (instruction.keyword === 'WORKDIR') workdir = absoluteIn(workdir, instruction.args);
    if (instruction.keyword === 'CMD') {
      const script = execFormScript(instruction.args);
      entryDir = script === undefined ? '' : path.posix.dirname(absoluteIn(workdir, script));
    }
    if (instruction.keyword !== 'COPY' || !instruction.args.startsWith(`--from=${depsStage} `)) continue;
    const operands = instruction.args.split(/\s+/).filter((part) => !part.startsWith('--'));
    const destination = absoluteIn(workdir, operands.at(-1) ?? '');
    copies.push(...operands.slice(0, -1).map((source) => ({ from: absoluteIn('/', source), to: destination, line: instruction.line })));
  }
  return { copies, entryDir };
}

function under(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(`${root}/`);
}

/** Where a deps-stage directory ends up in the runtime image: the last COPY whose source holds it. */
function imagePathOf(model: ImageModel, depsDir: string): string | undefined {
  const copy = model.copies.filter((c) => under(depsDir, c.from)).at(-1);
  return copy ? `${copy.to}${depsDir.slice(copy.from.length)}` : undefined;
}

/**
 * Every problem with the image's dependency tree: a closure package the runtime stage doesn't copy,
 * two packages copied onto one path, a package the server (or a dependency) imports that Node, run
 * from the image's entry directory, wouldn't find at the copy npm installed for it, a copied
 * directory the deps stage may not create, a copied directory the React / workspace guards skip, or
 * React / React Native anywhere in the closure (the guards only look at the top of each tree).
 */
function imageClosureProblems(dockerfile: string, lock: LockPackages, runtimePackages: readonly string[]): string[] {
  const model = imageModel(dockerfile);
  if (typeof model === 'string') return [model];
  const closure = productionClosure(lock, model.workspace, runtimePackages);
  const depsDirOf = (location: string): string => path.posix.join(model.depsRoot, location);
  const placed = placeInImage(model, [...closure.locations].sort((a, b) => a.localeCompare(b)), depsDirOf);
  return [
    ...closure.problems,
    ...placed.problems,
    ...resolutionProblems(model, closure.edges, placed.imageOf, placed.occupant),
    ...copySourceProblems(model, [...closure.locations].map(depsDirOf)),
    ...appOnlyProblems(closure.locations),
  ];
}

/** Packages of the mobile app that have no place in the server image, at any depth. */
const APP_ONLY_PACKAGES: ReadonlySet<string> = new Set(['react', 'react-native']);

function appOnlyProblems(locations: ReadonlySet<string>): string[] {
  return [...locations]
    .filter((location) => APP_ONLY_PACKAGES.has(packageNameOf(location)))
    .map((location) => `${packageNameOf(location)} is in the server's production closure (${location})`);
}

/** Each closure package's path in the image, the package occupying each image path, and the packages
 *  left behind or copied onto another's path. */
function placeInImage(model: ImageModel, locations: readonly string[], depsDirOf: (location: string) => string): { imageOf: Map<string, string>; occupant: Map<string, string>; problems: string[] } {
  const imageOf = new Map<string, string>();
  const occupant = new Map<string, string>();
  const problems: string[] = [];
  for (const location of locations) {
    const target = imagePathOf(model, depsDirOf(location));
    if (!target) {
      problems.push(`${packageNameOf(location)} (${location}) is not copied into the runtime image`);
      continue;
    }
    const other = occupant.get(target);
    if (other) problems.push(`${other} and ${location} are both copied to /${target}`);
    occupant.set(target, location);
    imageOf.set(location, target);
  }
  return { imageOf, occupant, problems };
}

/** Node, resolving each closure import from the importer's place in the image (the entry directory for
 *  the server's own imports), must land on the copy npm installed for it. */
function resolutionProblems(model: ImageModel, edges: readonly ClosureEdge[], imageOf: ReadonlyMap<string, string>, occupant: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const edge of edges) {
    const fromServer = edge.from === model.workspace;
    const fromImage = fromServer ? model.entryDir : imageOf.get(edge.from);
    if (fromImage === undefined) continue;
    const found = nodeResolve(fromImage, edge.name, (dir) => occupant.has(dir));
    const importer = fromServer ? `the server entry (/${model.entryDir})` : `/${fromImage}`;
    if (!found) problems.push(`${edge.name}, imported from ${importer}, resolves to nothing in the image`);
    else if (found !== imageOf.get(edge.to)) problems.push(`${edge.name}, imported from ${importer}, resolves to /${found} (${occupant.get(found) ?? ''}), not to npm's ${edge.to}`);
  }
  return problems;
}

/** Every directory the runtime stage copies from the deps stage must exist there whatever npm hoists,
 *  and carry the deps stage's workspace-link removal and React / React Native refusal. */
function copySourceProblems(model: ImageModel, installed: readonly string[]): string[] {
  const commands = model.depsRun.split(/&&|\n/).map((command) => command.trim().split(/\s+/));
  const ran = (words: readonly string[]): boolean => commands.some((command) => words.every((word, i) => command[i] === word));
  const removed = (dir: string): boolean => commands.some((command) => command[0] === 'rm' && command[1] === '-rf' && command.slice(2).includes(dir));
  const problems: string[] = [];
  for (const copy of model.copies) {
    if (![...installed, ...model.made].some((dir) => under(dir, copy.from))) {
      problems.push(`line ${copy.line} copies /${copy.from}, which the deps stage may not create: nothing the lockfile installs lands under it and no mkdir -p makes it`);
    }
    const relative = path.posix.relative(`/${model.depsRoot}`, `/${copy.from}`);
    if (!removed(`${relative}/@whim`)) problems.push(`the deps stage copies /${copy.from} without rm -rf ${relative}/@whim`);
    for (const name of APP_ONLY_PACKAGES) {
      if (!ran(['test', '!', '-e', `${relative}/${name}`])) problems.push(`the deps stage copies /${copy.from} without test ! -e ${relative}/${name}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// compose.yaml (the subset deploy/compose.yaml is written in: block mappings, block or flow lists)

interface YamlEntry {
  readonly key: string;
  readonly inline: string;
  readonly body: string[];
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function yamlEntries(lines: readonly string[]): Map<string, YamlEntry> {
  const content = lines.filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'));
  const entries = new Map<string, YamlEntry>();
  const base = content.length > 0 ? indentOf(content[0]!) : 0;
  let current: YamlEntry | undefined;
  for (const line of content) {
    if (current && indentOf(line) > base) {
      current.body.push(line);
      continue;
    }
    const trimmed = line.trim();
    const colon = trimmed.indexOf(':');
    const key = trimmed.slice(0, Math.max(colon, 0));
    const rest = trimmed.slice(colon + 1);
    if (indentOf(line) !== base || !/^[\w.-]+$/.test(key) || (rest !== '' && !rest.startsWith(' '))) {
      throw new Error(`unexpected line ${JSON.stringify(line)}`);
    }
    if (entries.has(key)) throw new Error(`duplicate key ${key}`);
    current = { key, inline: rest.trim(), body: [] };
    entries.set(key, current);
  }
  return entries;
}

function unquote(value: string): string {
  return /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
}

function yamlList(entry: YamlEntry | undefined): string[] {
  if (!entry) return [];
  if (entry.inline.startsWith('[') && entry.inline.endsWith(']')) {
    return entry.inline
      .slice(1, -1)
      .split(',')
      .map((value) => unquote(value.trim()))
      .filter((value) => value !== '');
  }
  return entry.body
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => unquote(line.slice(2).trim()));
}

function yamlScalar(entries: ReadonlyMap<string, YamlEntry>, key: string): string {
  return unquote(entries.get(key)?.inline ?? '');
}

function yamlChild(entries: ReadonlyMap<string, YamlEntry>, key: string): Map<string, YamlEntry> {
  return yamlEntries(entries.get(key)?.body ?? []);
}

function durationMs(value: string): number | undefined {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!match || value === '') return undefined;
  return (Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) * 1000;
}

interface ComposeContext {
  readonly playwrightVersion: string;
  readonly minStopGraceMs: number;
  readonly egressSubnet: string;
  readonly imageUid: string;
  readonly seccompFiles: readonly string[];
}

const SERVER_FORBIDDEN_KEYS = ['privileged', 'ports', 'network_mode', 'pid', 'ipc', 'userns_mode', 'devices', 'cgroup_parent'];
const CADDY_FORBIDDEN_KEYS = ['privileged', 'network_mode', 'pid', 'cap_add', 'security_opt'];

function sameList(actual: readonly string[], expected: readonly string[]): boolean {
  const sorted = (list: readonly string[]): string => JSON.stringify([...list].sort((a, b) => a.localeCompare(b)));
  return sorted(actual) === sorted(expected);
}

function interpolationProblems(text: string): string[] {
  const problems: string[] = [];
  let at = text.indexOf('$');
  while (at !== -1) {
    const rest = text.slice(at);
    if (rest.startsWith('$$')) {
      at = text.indexOf('$', at + 2);
      continue;
    }
    if (!/^\$\{[A-Z][A-Z0-9_]*:\?[^}]*\}/.test(rest)) {
      problems.push(`compose.yaml interpolates ${rest.split('\n')[0]!.slice(0, 32)} without the \${NAME:?} form`);
    }
    at = text.indexOf('$', at + 1);
  }
  return problems;
}

function serverHardeningProblems(server: ReadonlyMap<string, YamlEntry>, ctx: ComposeContext): string[] {
  const problems: string[] = [];
  const expectScalar = (key: string, expected: string): void => {
    const actual = yamlScalar(server, key);
    if (actual !== expected) problems.push(`whim-server ${key} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  };
  const expectExactList = (key: string, expected: readonly string[]): void => {
    const actual = yamlList(server.get(key));
    if (!sameList(actual, expected)) problems.push(`whim-server ${key} is [${actual.join(', ')}], expected exactly [${expected.join(', ')}]`);
  };
  if (!/^\d+$/.test(ctx.imageUid) || ctx.imageUid === '0') problems.push(`the image uid ${ctx.imageUid} is not a fixed non-root uid`);
  expectScalar('user', `${ctx.imageUid}:${ctx.imageUid}`);
  expectScalar('read_only', 'true');
  expectScalar('init', 'true');
  expectScalar('restart', 'unless-stopped');
  expectExactList('cap_drop', ['ALL']);
  expectExactList('cap_add', ['SYS_CHROOT']);
  const seccompFile = `chromium-playwright-${ctx.playwrightVersion}.json`;
  expectExactList('security_opt', ['no-new-privileges:true', `seccomp=/opt/whim/seccomp/${seccompFile}`]);
  if (!ctx.seccompFiles.includes(seccompFile)) problems.push(`deploy/seccomp/${seccompFile} (the lockfile's Playwright) is not vendored`);
  if (!yamlList(server.get('tmpfs')).some((mount) => /^\/tmp:size=\d+[kmg]?$/.test(mount))) problems.push('whim-server has no size-bounded /tmp tmpfs');
  if (!/^[1-9]\d*$/.test(yamlScalar(server, 'pids_limit'))) problems.push('whim-server has no pids_limit');
  for (const key of SERVER_FORBIDDEN_KEYS) if (server.has(key)) problems.push(`whim-server sets ${key}`);
  return problems;
}

function serverRuntimeProblems(server: ReadonlyMap<string, YamlEntry>, ctx: ComposeContext): string[] {
  const problems: string[] = [];
  const expectScalar = (key: string, expected: string): void => {
    const actual = yamlScalar(server, key);
    if (actual !== expected) problems.push(`whim-server ${key} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  };
  expectScalar('image', '${WHIM_IMAGE:?}');
  expectScalar('shm_size', '${WHIM_SERVER_SHM_SIZE:?}');
  expectScalar('mem_limit', '${WHIM_SERVER_MEM_LIMIT:?}');
  const grace = durationMs(yamlScalar(server, 'stop_grace_period'));
  if (grace === undefined || grace < ctx.minStopGraceMs) {
    problems.push(`whim-server stop_grace_period ${yamlScalar(server, 'stop_grace_period') || 'unset'} is under the drain timeout plus 30 s (${ctx.minStopGraceMs} ms)`);
  }
  const envFiles = yamlList(server.get('env_file'));
  if (JSON.stringify(envFiles) !== JSON.stringify(['/etc/whim/config.env', '/etc/whim/server.env'])) {
    problems.push(`whim-server env_file is [${envFiles.join(', ')}]`);
  }
  if (!yamlList(server.get('volumes')).includes('/mnt/disks/whim-data/server:/data')) problems.push('whim-server does not mount the data disk at /data');
  if (yamlScalar(yamlChild(server, 'environment'), 'WHIM_DATA_DIR') !== '/data') problems.push('whim-server WHIM_DATA_DIR is not /data');
  if (!yamlList(server.get('networks')).includes('whim')) problems.push('whim-server is not on the whim network');
  return problems;
}

function caddyServiceProblems(caddy: ReadonlyMap<string, YamlEntry>): string[] {
  const problems: string[] = [];
  if (!/^caddy:[\w.-]+@sha256:[0-9a-f]{64}$/.test(yamlScalar(caddy, 'image'))) problems.push('caddy image is not pinned by digest');
  const volumes = yamlList(caddy.get('volumes'));
  for (const mount of ['/opt/whim/Caddyfile:/etc/caddy/Caddyfile:ro', '/mnt/disks/whim-data/caddy:/data', '/mnt/disks/whim-data/site:/srv/site:ro']) {
    if (!volumes.includes(mount)) problems.push(`caddy lacks the volume ${mount}`);
  }
  const environment = yamlChild(caddy, 'environment');
  for (const name of ['WHIM_API_HOST', 'WHIM_WEB_HOST']) {
    if (yamlScalar(environment, name) !== `\${${name}:?}`) problems.push(`caddy ${name} is not \${${name}:?}`);
  }
  for (const key of CADDY_FORBIDDEN_KEYS) if (caddy.has(key)) problems.push(`caddy sets ${key}`);
  return problems;
}

function composeProblems(text: string, ctx: ComposeContext): string[] {
  try {
    const top = yamlEntries(text.split('\n'));
    const services = yamlChild(top, 'services');
    const server = yamlChild(services, 'whim-server');
    const names = [...services.keys()].sort((a, b) => a.localeCompare(b)).join(', ');
    const subnet = /subnet:\s*(\S+)/.exec((top.get('networks')?.body ?? []).join('\n'))?.[1];
    return [
      ...interpolationProblems(text),
      ...(names === 'caddy, whim-server' ? [] : [`compose services are ${names}, expected caddy and whim-server`]),
      ...serverHardeningProblems(server, ctx),
      ...serverRuntimeProblems(server, ctx),
      ...caddyServiceProblems(yamlChild(services, 'caddy')),
      ...(subnet === ctx.egressSubnet ? [] : [`the whim network subnet ${subnet} differs from whim-egress.sh's ${ctx.egressSubnet}`]),
      ...(/unconfined/.test(text) ? ['compose.yaml disables a security profile (unconfined)'] : []),
    ];
  } catch (error) {
    return [`compose.yaml does not parse: ${(error as Error).message}`];
  }
}

// ---------------------------------------------------------------------------------------------
// Caddyfile

interface CaddyNode {
  readonly tokens: readonly string[];
  readonly children: CaddyNode[];
  readonly line: number;
}

function caddyTokens(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quoted = false;
  const flush = (): void => {
    if (current !== '') tokens.push(current);
    current = '';
  };
  for (const ch of line) {
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && ch === '#' && current === '') break;
    if (!quoted && (ch === ' ' || ch === '\t')) flush();
    else current += ch;
  }
  flush();
  return tokens;
}

function parseCaddyfile(text: string): CaddyNode[] {
  const root: CaddyNode[] = [];
  const stack: CaddyNode[][] = [root];
  text.split('\n').forEach((raw, index) => {
    const tokens = caddyTokens(raw);
    if (tokens.length === 0) return;
    if (tokens.length === 1 && tokens[0] === '}') {
      if (stack.length === 1) throw new Error(`Caddyfile line ${index + 1}: unmatched }`);
      stack.pop();
      return;
    }
    const opens = tokens.at(-1) === '{';
    const inner = opens ? tokens.slice(0, -1) : tokens;
    if (inner.includes('{') || inner.includes('}')) throw new Error(`Caddyfile line ${index + 1}: a brace must end the line or stand alone`);
    const node: CaddyNode = { tokens: inner, children: [], line: index + 1 };
    stack.at(-1)!.push(node);
    if (opens) stack.push(node.children);
  });
  if (stack.length !== 1) throw new Error('Caddyfile: a block is never closed');
  return root;
}

function walkCaddy(nodes: readonly CaddyNode[]): CaddyNode[] {
  return nodes.flatMap((node) => [node, ...walkCaddy(node.children)]);
}

function directiveOf(node: CaddyNode): string {
  return node.tokens[0] ?? '';
}

function lineOf(node: CaddyNode): string {
  return node.tokens.join(' ');
}

function childLines(node: CaddyNode | undefined): string[] {
  return (node?.children ?? []).map(lineOf);
}

const BYTE_UNITS: Readonly<Record<string, number>> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3 };

function byteSize(value: string): number | undefined {
  const match = /^(\d+)([A-Za-z]*)$/.exec(value);
  if (!match) return undefined;
  const unit = BYTE_UNITS[(match[2] === '' ? 'B' : match[2]!).toUpperCase()];
  return unit === undefined ? undefined : Number(match[1]) * unit;
}

const API_FORBIDDEN = ['encode', 'log', 'file_server', 'root', 'try_files', 'templates', 'php_fastcgi'];
const PAGES_FORBIDDEN = ['reverse_proxy', 'templates', 'encode', 'log', 'respond', 'redir', 'php_fastcgi', 'browse'];
const PAGES_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; font-src 'self'";
const PAGES_REFERRER_POLICY = 'strict-origin-when-cross-origin';
const ASSOCIATION_ROUTES = ['/.well-known/apple-app-site-association', '/.well-known/assetlinks.json'];
/** Published at the root under their own names, never rewritten. */
const ROOT_FILE_ROUTES = ROOT_FILES.map((file) => `/${file}`);
/** Served straight from the published files, never rewritten (the pages' pictures and icons). */
const ASSET_ROUTES = ['/assets/*'];
/** The one header an asset route sets: browsers keep a picture for a day. */
const ASSET_CACHE_HEADER = 'header Cache-Control public, max-age=86400';
const PAGE_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['/', 'index.html'],
  ['/privacy', 'privacy.html'],
  ['/privacy/v1', 'privacy-v1.html'],
  ['/terms', 'terms.html'],
  ['/fr/privacy', 'fr/privacy.html'],
  ['/fr/terms', 'fr/terms.html'],
  ['/support', 'support.html'],
  ['/beta', 'beta.html'],
  ['/beta/thanks', 'beta-thanks.html'],
  ['/beta/retry', 'beta-retry.html'],
  ['/a/*', 'app-link.html'],
  ['', 'not-found.html'],
];

function apiSiteProblems(site: readonly CaddyNode[], maxBodyBytes: number): string[] {
  const problems: string[] = [];
  for (const node of walkCaddy(site)) {
    if (API_FORBIDDEN.includes(directiveOf(node))) problems.push(`the API site uses ${directiveOf(node)} (line ${node.line})`);
  }
  const proxy = site.find((node) => directiveOf(node) === 'reverse_proxy');
  if (proxy?.tokens[1] !== 'whim-server:8787') problems.push('the API site does not reverse_proxy whim-server:8787');
  if (!childLines(proxy).includes('flush_interval -1')) problems.push('the API reverse_proxy lacks flush_interval -1');
  const maxSize = site.find((node) => directiveOf(node) === 'request_body')?.children.find((node) => directiveOf(node) === 'max_size')?.tokens[1];
  const bytes = maxSize === undefined ? undefined : byteSize(maxSize);
  if (bytes === undefined || bytes < maxBodyBytes) {
    problems.push(`the API request_body max_size ${maxSize ?? 'unset'} is below the server's largest body cap (${maxBodyBytes} bytes)`);
  }
  return problems;
}

/** Each root-file and asset route serves the published files as they are: no rewrite, and no header
 *  but the asset routes' one Cache-Control. */
function assetRouteProblems(handles: ReadonlyMap<string, CaddyNode>, siteFiles: readonly string[]): string[] {
  const problems: string[] = [];
  for (const route of [...ROOT_FILE_ROUTES, ...ASSET_ROUTES]) {
    const lines = childLines(handles.get(route));
    if (!lines.includes('file_server') || lines.some((line) => line.startsWith('rewrite'))) problems.push(`${route} is not served straight from the published files`);
    const headers = lines.filter((line) => line.startsWith('header'));
    const expected = ASSET_ROUTES.includes(route) ? [ASSET_CACHE_HEADER] : [];
    if (!sameList(headers, expected)) problems.push(`${route} sets the headers [${headers.join(', ')}], not [${expected.join(', ')}]`);
    const published = route.endsWith('/*') ? siteFiles.some((file) => file.startsWith(route.slice(1, -1))) : siteFiles.includes(route.slice(1));
    if (!published) problems.push(`${route} serves nothing the site publishes`);
  }
  return problems;
}

function pagesRouteProblems(site: readonly CaddyNode[], siteFiles: readonly string[]): string[] {
  const problems: string[] = [];
  const handles = new Map(site.filter((node) => directiveOf(node) === 'handle').map((node) => [node.tokens.slice(1).join(' '), node]));
  const expected = [...ASSOCIATION_ROUTES, ...PAGE_ROUTES.slice(0, -2).map(([route]) => route), ...ROOT_FILE_ROUTES, ...ASSET_ROUTES, ...PAGE_ROUTES.slice(-2).map(([route]) => route)];
  if (!sameList([...handles.keys()], expected)) {
    problems.push(`the pages routes are [${[...handles.keys()].map((route) => route || '(catch-all)').join(', ')}], not the D21 route table`);
  }
  for (const route of ASSOCIATION_ROUTES) {
    const lines = childLines(handles.get(route));
    if (!lines.includes('header Content-Type application/json')) problems.push(`${route} is not served with Content-Type: application/json`);
    if (!lines.includes('file_server') || lines.some((line) => line.startsWith('rewrite'))) problems.push(`${route} is not served straight from the published file`);
  }
  problems.push(...assetRouteProblems(handles, siteFiles));
  for (const [route, file] of PAGE_ROUTES) {
    const lines = childLines(handles.get(route));
    if (!lines.includes(`rewrite * /${file}`) || !lines.includes('file_server')) problems.push(`${route || 'the catch-all'} does not rewrite to /${file}`);
    if (!siteFiles.includes(file)) problems.push(`${file} is not a page the site build renders`);
  }
  const notFound = handles.get('')?.children.find((node) => directiveOf(node) === 'file_server');
  if (!childLines(notFound).includes('status 404')) problems.push('the catch-all does not answer 404');
  return problems;
}

/** The pages site, as either Caddyfile holds it: the published files under `root`, the D21 route table
 *  and headers, and nothing that proxies, templates or logs. */
function pagesSiteProblems(site: readonly CaddyNode[], siteFiles: readonly string[], root: string): string[] {
  const problems: string[] = [];
  for (const node of walkCaddy(site)) {
    if (PAGES_FORBIDDEN.includes(directiveOf(node))) problems.push(`the pages site uses ${directiveOf(node)} (line ${node.line})`);
    if (directiveOf(node) === 'file_server' && !childLines(node).includes('disable_canonical_uris')) {
      problems.push(`a pages file_server (line ${node.line}) can redirect: it lacks disable_canonical_uris`);
    }
  }
  for (const node of site) {
    if (!['root', 'header', 'handle'].includes(directiveOf(node))) problems.push(`the pages site has a top-level ${directiveOf(node)} (line ${node.line})`);
  }
  if (!site.some((node) => lineOf(node) === `root * ${root}`)) problems.push(`the pages site root is not ${root}`);
  return [...problems, ...pagesHeaderProblems(site), ...pagesRouteProblems(site, siteFiles)];
}

/** The pages site's response headers. A no-referrer or same-origin policy would make a browser
 *  post the signup form with `Origin: null`, which the signup route refuses (waitlist-hardening D4). */
function pagesHeaderProblems(site: readonly CaddyNode[]): string[] {
  const problems: string[] = [];
  const headers = childLines(site.find((node) => lineOf(node) === 'header'));
  if (!headers.includes(`Content-Security-Policy ${PAGES_CSP}`)) problems.push('the pages site lacks the D21 Content-Security-Policy');
  if (!headers.includes('X-Content-Type-Options nosniff')) problems.push('the pages site lacks X-Content-Type-Options nosniff');
  if (!headers.includes(`Referrer-Policy ${PAGES_REFERRER_POLICY}`)) problems.push(`the pages site lacks Referrer-Policy ${PAGES_REFERRER_POLICY}`);
  return problems;
}

/** deploy/cloudrun/Caddyfile, the one production runs: its one site is the pages host, with the same
 *  route table and headers as deploy/Caddyfile's, over the files site.Dockerfile copies in. */
function cloudRunCaddyfileProblems(text: string, siteFiles: readonly string[]): string[] {
  let nodes: CaddyNode[];
  try {
    nodes = parseCaddyfile(text);
  } catch (error) {
    return [(error as Error).message];
  }
  const sites = nodes.filter((node) => node !== globalOptionsOf(nodes));
  if (sites.length !== 1) return [`the Cloud Run Caddyfile has ${sites.length} sites, not the pages site alone`];
  return pagesSiteProblems(sites[0]!.children, siteFiles, '/srv/site');
}

/** The address-less first block: Caddy's global options. */
function globalOptionsOf(nodes: readonly CaddyNode[]): CaddyNode | undefined {
  return nodes[0]?.tokens.length === 0 ? nodes[0] : undefined;
}

/** A real Caddy 2.11.4 line (the pinned image's version) for a reverse-proxy stream the upstream cut
 *  short: the live Cloud Logging shape with the header and address values swapped for markers. */
const CADDY_DEVICE_MARKER = 'e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7';
const CADDY_CLIENT_IP = '203.0.113.7';
const CADDY_PROXY_ABORT_LINE = JSON.stringify({
  level: 'warn',
  ts: 1790258739.854872,
  logger: 'http.handlers.reverse_proxy',
  msg: 'aborting with incomplete response',
  upstream: 'whim-server:8787',
  duration: 0.003840542,
  request: {
    remote_ip: CADDY_CLIENT_IP,
    remote_port: '55055',
    client_ip: CADDY_CLIENT_IP,
    proto: 'HTTP/1.1',
    method: 'POST',
    host: 'api.example.test',
    uri: '/v1/generate',
    headers: {
      Accept: ['*/*'],
      'X-Whim-Device': [CADDY_DEVICE_MARKER],
      'X-Forwarded-For': [CADDY_CLIENT_IP],
      'X-Forwarded-Proto': ['https'],
      'X-Forwarded-Host': ['api.example.test'],
      Via: ['1.1 Caddy'],
      'User-Agent': ['okhttp/4.12.0'],
    },
  },
  error: 'reading: unexpected EOF',
});

/** The fields a shipped line still carries that identify the device or the client. */
function clientDataLeaks(payload: Readonly<Record<string, unknown>>): string[] {
  const text = JSON.stringify(payload);
  const request = payload.request as Record<string, unknown> | undefined;
  return [
    ...(text.includes(CADDY_DEVICE_MARKER) ? ['the X-Whim-Device value'] : []),
    ...(text.includes(CADDY_CLIENT_IP) ? ['the client IP'] : []),
    ...['remote_ip', 'client_ip', 'remote_port', 'headers'].filter((name) => request !== undefined && name in request).map((name) => `request.${name}`),
  ];
}

/** Caddy's default logger, which writes `http.log.error` and the reverse proxy's lines, runs the
 *  committed `format filter`: its `delete` paths are applied to the real line, which must keep its
 *  level and message but lose everything naming the device or the client. */
function caddyLogProblems(text: string, line: string): string[] {
  let nodes: CaddyNode[];
  try {
    nodes = parseCaddyfile(text);
  } catch (error) {
    return [(error as Error).message];
  }
  const logs = globalOptionsOf(nodes)?.children.filter((node) => directiveOf(node) === 'log') ?? [];
  const logger = logs.find((node) => node.tokens.length === 1 || node.tokens[1] === 'default');
  if (!logger) return ['the global options configure no log for the default logger'];
  const format = logger.children.find((node) => lineOf(node) === 'format filter');
  if (!format) return ['the default logger has no format filter'];
  const problems: string[] = [];
  if (!childLines(format).includes('wrap json')) problems.push('the default logger\'s filter does not wrap json, which the Ops Agent parses');
  const deletes = (format.children.find((node) => lineOf(node) === 'fields')?.children ?? [])
    .filter((node) => node.tokens[1] === 'delete')
    .map((node) => node.tokens[0]!.split('>'));
  const payload = JSON.parse(line) as Record<string, unknown>;
  for (const keys of deletes) {
    const parent = keys.slice(0, -1).reduce<Record<string, unknown> | undefined>((at, key) => at?.[key] as Record<string, unknown> | undefined, payload);
    if (parent) delete parent[keys.at(-1)!];
  }
  if (payload.level !== 'warn' || payload.msg !== 'aborting with incomplete response') problems.push('the filter drops the line\'s level or message');
  return [...problems, ...clientDataLeaks(payload).map((leak) => `Caddy still writes ${leak}`)];
}

function caddyfileProblems(text: string, maxBodyBytes: number, siteFiles: readonly string[]): string[] {
  let sites: CaddyNode[];
  try {
    sites = parseCaddyfile(text);
  } catch (error) {
    return [(error as Error).message];
  }
  const addresses = sites.filter((node) => node !== globalOptionsOf(sites)).map(lineOf);
  const api = sites.find((node) => lineOf(node) === '{$WHIM_API_HOST}');
  const pages = sites.find((node) => lineOf(node) === '{$WHIM_WEB_HOST}');
  return [
    ...(addresses.join(', ') === '{$WHIM_API_HOST}, {$WHIM_WEB_HOST}' ? [] : [`the Caddyfile's sites are ${addresses.join(', ')}`]),
    ...apiSiteProblems(api?.children ?? [], maxBodyBytes),
    ...pagesSiteProblems(pages?.children ?? [], siteFiles, '/srv/site/current'),
  ];
}

// ---------------------------------------------------------------------------------------------
// Repository scans

const SANDBOX_DISABLING = [/--no-sandbox\b/, /--disable-setuid-sandbox\b/, /chromiumSandbox\s*:\s*false/];
const PRODUCTION_DEPLOY_FILES = ['deploy/Dockerfile', 'deploy/cloudbuild.yaml', 'deploy/compose.yaml', 'deploy/deploy.sh', 'deploy/resize.sh'];
const ASSOCIATION_MARKERS = ['delegate_permission', 'sha256_cert_fingerprints', 'applinks', 'webcredentials', 'appIDs'];
const KEY_SETTING_COMMANDS = ['versions add', '--data-file', 'addresses create'];

function sandboxFlagProblems(files: ReadonlyMap<string, string>): string[] {
  return [...files].filter(([, text]) => SANDBOX_DISABLING.some((flag) => flag.test(text))).map(([rel]) => `${rel} disables the Chromium sandbox`);
}

/** The registrable (apex) domain from `deploy/defaults.env`'s own `WHIM_WEB_HOST` (e.g.
 *  `whim.anycognition.ca` → `anycognition.ca`) — the single-source rule this checker enforces
 *  reads its OWN comparison value from that file too, so a domain migration changes one line, not
 *  two (this checker included). */
function apexDomainOf(webHost: string): string {
  const labels = webHost.split('.');
  return labels.slice(-2).join('.');
}

/** The domain lives ONLY in `deploy/defaults.env` (spec: single source) — `server/src` and every
 *  other deploy file must never hardcode it, so a domain migration is one edit, not a hunt. */
function hostnameProblems(serverSources: ReadonlyMap<string, string>, deploy: ReadonlyMap<string, string>, apexDomain: string): string[] {
  const problems: string[] = [];
  for (const [rel, text] of serverSources) {
    if (text.includes(apexDomain)) problems.push(`${rel} names a public hostname`);
  }
  for (const [rel, text] of deploy) {
    const hostnameIsConfig = rel === 'deploy/defaults.env' || rel.startsWith('deploy/site/');
    if (!hostnameIsConfig && text.includes(apexDomain)) problems.push(`${rel} names a hostname outside deploy/defaults.env`);
  }
  return problems;
}

function loadtestProblems(files: ReadonlyMap<string, string>): string[] {
  return PRODUCTION_DEPLOY_FILES.filter((rel) => /loadtest/i.test(files.get(rel) ?? '')).map((rel) => `${rel} references the load test`);
}

function associationWriteProblems(files: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [rel, text] of files) {
    for (const marker of ASSOCIATION_MARKERS) if (text.includes(marker)) problems.push(`${rel} contains association file content (${marker})`);
    if (!rel.endsWith('.sh')) continue;
    text.split('\n').forEach((line, index) => {
      if (line.includes('.well-known') && /(?:>|\btee\b|^\s*(?:sudo\s+)?(?:cp|install|mv|ln)\s)/.test(line)) {
        problems.push(`${rel}:${index + 1} writes into a .well-known path`);
      }
    });
  }
  return problems;
}

function retentionProblems(files: ReadonlyMap<string, string>): string[] {
  return [...files].filter(([, text]) => text.includes('RETENTION_DAYS')).map(([rel]) => `${rel} sets a retention variable`);
}

/** Deleted records outlive a deletion inside the disk snapshots, so each privacy page states the
 *  snapshot schedule's own retention (`SNAPSHOT_KEEP_DAYS` in provision.sh). */
const BACKUP_SENTENCES: ReadonlyArray<readonly [string, RegExp]> = [
  ['deploy/site/privacy.html', /encrypted disk backups for up to (\d+) days/],
  ['deploy/site/fr/privacy.html', /sauvegardes chiffrées du disque jusqu’à (\d+) jours/],
];

function backupWordingProblems(provisionText: string, pages: ReadonlyMap<string, string>): string[] {
  const keepDays = /\bSNAPSHOT_KEEP_DAYS=(\d+)\b/.exec(provisionText)?.[1];
  if (keepDays === undefined) return ['provision.sh sets no SNAPSHOT_KEEP_DAYS'];
  return BACKUP_SENTENCES.flatMap(([rel, sentence]) => {
    const stated = sentence.exec(pages.get(rel) ?? '')?.[1];
    return stated === keepDays ? [] : [`${rel} says backups keep deleted records ${stated ?? 'for an unstated time'}, but snapshots are kept ${keepDays} days`];
  });
}

function keySettingProblems(files: ReadonlyMap<string, string>): string[] {
  return [...files].flatMap(([rel, text]) => KEY_SETTING_COMMANDS.filter((command) => text.includes(command)).map((command) => `${rel} runs ${command}`));
}

function requiredLineProblems(rel: string, text: string, required: readonly string[]): string[] {
  const lines = new Set(text.split('\n').map((line) => line.trim()));
  return required.filter((line) => !lines.has(line)).map((line) => `${rel} lacks ${line}`);
}

/** The one build argument the image takes: the commit it is built from, from the same substitution
 *  that tags it (developer-observability D13). */
const COMMIT_BUILD_ARG = '--build-arg=WHIM_COMMIT=$COMMIT_SHA';

function cloudbuildProblems(text: string): string[] {
  const problems: string[] = [];
  for (const needle of ['--platform=linux/amd64', '-docker.pkg.dev/$PROJECT_ID/whim/server:$COMMIT_SHA', COMMIT_BUILD_ARG]) {
    if (!text.includes(needle)) problems.push(`cloudbuild.yaml lacks ${needle}`);
  }
  for (const forbidden of ['secretEnv', 'availableSecrets']) {
    if (text.includes(forbidden)) problems.push(`cloudbuild.yaml uses ${forbidden}`);
  }
  const buildArgs = text.split('\n').filter((line) => line.includes('--build-arg'));
  for (const line of buildArgs) {
    if (line.trim().replace(/^- /, '') !== COMMIT_BUILD_ARG) problems.push(`cloudbuild.yaml uses --build-arg other than ${COMMIT_BUILD_ARG}: ${line.trim()}`);
  }
  if (buildArgs.length > 1) problems.push(`cloudbuild.yaml passes ${buildArgs.length} --build-arg lines`);
  const stepImages = text
    .split('\n')
    .map((line) => line.trim().replace(/^- /, ''))
    .filter((line) => line.startsWith('name:'))
    .map((line) => line.slice('name:'.length).trim());
  if (stepImages.length === 0) problems.push('cloudbuild.yaml has no build step');
  for (const image of stepImages) {
    if (!/@sha256:[0-9a-f]{64}$/.test(image)) problems.push(`cloudbuild step image ${image} is not pinned by digest`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Capacity profiles (design D25)

const PROFILE_HOST_KEYS = ['WHIM_PROFILE_MACHINE_TYPE', 'WHIM_SERVER_MEM_LIMIT', 'WHIM_SERVER_SHM_SIZE'];
const PROFILE_FORBIDDEN_NAMES = new Set(['NODE_ENV', 'WHIM_PIPELINE', 'WHIM_DEV_LOG_SINK', 'OPENROUTER_API_KEY']);

/** Every environment variable `loadServerConfig` reads, observed rather than listed by hand. */
function keysReadByLoadServerConfig(): Set<string> {
  const read = new Set<string>();
  const recorder = new Proxy({} as NodeJS.ProcessEnv, {
    get(_target, property) {
      if (typeof property === 'string') read.add(property);
      return undefined;
    },
  });
  loadServerConfig(recorder);
  return read;
}

/** A minimum build is an operator value: in a profile it would reach config.env beside the
 *  operator's own line, and a resize would silently move it (app-update-gate). So is a keep-period,
 *  which deploy.sh's preflight checks against the disclosure manifest before any profile is read.
 *  So is every limit (`_LIMIT_` anywhere in the key, the beta signup limits included). */
function isForbiddenProfileKey(key: string): boolean {
  return (
    PROFILE_FORBIDDEN_NAMES.has(key) ||
    key.includes('_LIMIT_') ||
    key.startsWith('WHIM_MIN_BUILD_') ||
    key.includes('RETENTION') ||
    (KEEP_PERIOD_VARIABLES as readonly string[]).includes(key) ||
    SECRET_NAME.test(key)
  );
}

function profileKeyProblems(name: string, keys: readonly string[], readKeys: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  for (const key of keys) {
    if (!PROFILE_HOST_KEYS.includes(key) && !readKeys.has(key)) problems.push(`profile ${name} sets ${key}, neither a profile key nor a server variable`);
    if (isForbiddenProfileKey(key)) problems.push(`profile ${name} sets ${key}, which no profile may set`);
  }
  if (new Set(keys).size !== keys.length) problems.push(`profile ${name} repeats a key`);
  for (const key of PROFILE_HOST_KEYS) if (!keys.includes(key)) problems.push(`profile ${name} lacks ${key}`);
  return problems;
}

function profileProblems(name: string, text: string, readKeys: ReadonlySet<string>): string[] {
  const entries = envEntries(text);
  const problems = profileKeyProblems(name, entries.map(([key]) => key), readKeys);
  let config: ReturnType<typeof loadServerConfig>;
  try {
    config = loadServerConfig(Object.fromEntries(entries.filter(([key]) => !PROFILE_HOST_KEYS.includes(key))));
  } catch (error) {
    return [...problems, `profile ${name}'s server keys don't load: ${(error as Error).message}`];
  }
  const machineType = Object.fromEntries(entries).WHIM_PROFILE_MACHINE_TYPE ?? '';
  // The standard profile runs on the server's own limits.
  if (name === 'standard' && entries.some(([key]) => readKeys.has(key))) problems.push('standard must not override server limits');
  const vcpus = Number(/-(\d+)$/.exec(machineType)?.[1] ?? Number.NaN);
  if (Number.isNaN(vcpus) || config.synthrunConcurrency > vcpus) {
    problems.push(`profile ${name}: WHIM_SYNTHRUN_CONCURRENCY ${config.synthrunConcurrency} exceeds ${machineType}'s vCPU count`);
  }
  if (config.synthrunConcurrency > config.maxConcurrentGenerations) {
    problems.push(`profile ${name}: WHIM_SYNTHRUN_CONCURRENCY ${config.synthrunConcurrency} exceeds the generation cap ${config.maxConcurrentGenerations}`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Operator scripts under PATH stubs

interface Sandbox {
  readonly dir: string;
  readonly repo: string;
  readonly home: string;
  readonly bin: string;
  readonly stubs: string;
}

interface ScriptRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** [glob over the stub's arguments, exit code, stdout (printf %b escapes), body for curl -o]. */
type StubRule = readonly [string, number, string?, string?];

const RULE_SEPARATOR = '\x1f';
const STATIC_IP = '203.0.113.7';
const WEB_HOST = 'pages.example.test';
const API_HOST = `api.${WEB_HOST}`;
const FAKE_KEY = 'sk-or-v1-0000000000000000stubvalue0000000000000000';
const TAG = 'a'.repeat(40);

/** How long a readiness probe hangs under STUB_READINESS_HANG=1. */
const READINESS_HANG_MS = 20_000;

/** One stub body for every tool: logs its arguments, answers from <tool>.rules (first glob wins),
 *  and otherwise keeps a little state (the VM's machine type, the last upload, the site build). */
const STUB_SCRIPT = [
  '#!/usr/bin/env bash',
  'set -u',
  'tool="$(basename "$0")"',
  'all="$*"',
  "newline=$'\\n'",
  'printf \'%s\\n\' "${all//$newline/ }" >>"$STUB_DIR/$tool.log"',
  'case "$tool $*" in',
  '  gcloud*compute\\ ssh*--command\\ :*)',
  `  [ "\${STUB_READINESS_HANG:-0}" = 1 ] && sleep ${READINESS_HANG_MS / 1000}`,
  '  readiness_count_file="$STUB_DIR/readiness-count"',
  '  readiness_count=0; [ -f "$readiness_count_file" ] && readiness_count=$(cat "$readiness_count_file")',
  '  readiness_count=$((readiness_count + 1)); printf "%s" "$readiness_count" >"$readiness_count_file"',
  '  if [ "$readiness_count" -le "${STUB_READINESS_FAILS:-0}" ]; then printf "ERROR: (gcloud.compute.ssh) Could not connect to port 22: IAP 4003\\n" >>"$STUB_DIR/gcloud.log"; printf "ERROR: (gcloud.compute.ssh) Could not connect to port 22: IAP 4003\\n" >&2; exit 1; fi',
  ';;',
  'esac',
  'case "$tool $*" in',
  '  "gcloud "*" compute ssh "*server.env*) cat >"$STUB_DIR/server-env-stdin" ;;',
  'esac',
  // Keeps each file a gcloud call reads (--policy-from-file=... and the like) as from-file/<n>-<name>,
  // and the last --env-vars-file as env-vars-file.
  'if [ "$tool" = gcloud ]; then',
  '  previous_arg=""',
  '  for arg in "$@"; do',
  '    case "$arg" in --*-from-file=*) mkdir -p "$STUB_DIR/from-file"; n=$(ls "$STUB_DIR/from-file" | wc -l); cp "${arg#*=}" "$STUB_DIR/from-file/$((n + 1))-${arg##*/}" ;; esac',
  '    [ "$previous_arg" != --env-vars-file ] || cp "$arg" "$STUB_DIR/env-vars-file"',
  '    previous_arg="$arg"',
  '  done',
  'fi',
  'out_file=""',
  'previous=""',
  'for arg in "$@"; do',
  '  if [ "$previous" = -o ]; then out_file="$arg"; fi',
  '  previous="$arg"',
  'done',
  'if [ -f "$STUB_DIR/$tool.rules" ]; then',
  "  while IFS=$'\\x1f' read -r pattern code output body; do",
  '    [[ "$*" == $pattern ]] || continue',
  '    printf \'%b\' "$output"',
  '    if [ -n "$out_file" ]; then printf \'%b\' "$body" >"$out_file"; fi',
  '    exit "$code"',
  '  done <"$STUB_DIR/$tool.rules"',
  'fi',
  'case "$tool $*" in',
  '  "gcloud "*" compute scp "*) rm -rf "$STUB_DIR/upload"; cp -R "${@: -2:1}" "$STUB_DIR/upload" ;;',
  '  "gcloud "*" compute instances set-machine-type "*) printf \'%s\' "${@: -1}" >"$STUB_DIR/machine-type" ;;',
  '  "gcloud "*" compute instances describe "*) cat "$STUB_DIR/machine-type"; echo ;;',
  '  "node -p "*) echo "${STUB_NODE_VERSION:-26.13.1}" ;;',
  '  "node -e const { spawnSync }"*) exec "$STUB_REAL_NODE" "$@" ;;',
  '  "node -e let healthText"*) exec "$STUB_REAL_NODE" "$@" ;;',
  '  "node -e const indexFile"*) exec "$STUB_REAL_NODE" "$@" ;;',
  '  "node -e const mapping"*) exec "$STUB_REAL_NODE" "$@" ;;',
  '  "node -e const service"*) exec "$STUB_REAL_NODE" "$@" ;;',
  '  "node server/config-check.mjs"*) cd "$STUB_REAL_ROOT" && exec "$STUB_REAL_NODE" "$@" ;;',
  '  "node server/site.mjs "*)',
  '    printf \'%s\\n\' "${WHIM_BETA_SIGNUP_URL:-}" >"$STUB_DIR/site-signup-url"',
  '    mkdir -p "${@: -1}"',
  '    for page in privacy support app-link not-found; do echo "<!doctype html><title>$page</title>" >"${@: -1}/$page.html"; done',
  '    echo "association files: absent (release/android-upload-cert.sha256); app link verification stays PENDING" ;;',
  '  "node -e "*) cat >/dev/null; echo "3 frames over 2001 ms" ;;',
  'esac',
  'exit 0',
  '',
].join('\n');

const DEPLOY_STUB_SCRIPT = ['#!/usr/bin/env bash', 'printf \'%s\\n\' "$*" >>"$STUB_DIR/deploy.log"', 'exit "${STUB_DEPLOY_EXIT:-0}"', ''].join('\n');

/** Runs bash or git from PATH. The suite runs inside the repo's own dev and CI toolchain, and the
 *  scripts under test resolve gcloud, node, dig and curl from PATH by design: the stubs rely on it. */
function runFromPath(command: 'bash' | 'git', args: readonly string[], options: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string> {
  return spawnSync(command, args, options);
}

function git(cwd: string, home: string, args: readonly string[]): void {
  const result = runFromPath('git', ['-c', 'user.name=whim-test', '-c', 'user.email=whim-test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (result.status !== 0) throw new Error(`setup: git ${args.join(' ')} failed: ${result.stderr}`);
}

/** A pushed git checkout holding this repo's deploy/, with stubbed tools on PATH. */
function makeSandbox(): Sandbox {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-deploy-'));
  const sandbox: Sandbox = { dir, repo: path.join(dir, 'repo'), home: path.join(dir, 'home'), bin: path.join(dir, 'bin'), stubs: path.join(dir, 'stubs') };
  for (const directory of [sandbox.repo, sandbox.home, sandbox.bin, sandbox.stubs]) fs.mkdirSync(directory, { recursive: true });
  fs.cpSync(path.join(ROOT, 'deploy'), path.join(sandbox.repo, 'deploy'), { recursive: true });
  for (const tool of ['gcloud', 'node', 'dig', 'curl']) fs.writeFileSync(path.join(sandbox.bin, tool), STUB_SCRIPT, { mode: 0o755 });
  fs.writeFileSync(path.join(sandbox.stubs, 'machine-type'), 'e2-standard-2');
  // Every git command here and in the scripts runs with this HOME. Git otherwise starts a detached
  // `git maintenance run --auto` after a commit and after a push, which can create a lock file in
  // the sandbox while withSandbox removes it (rmSync then throws ENOTEMPTY, oftener under load).
  fs.writeFileSync(path.join(sandbox.home, '.gitconfig'), '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n');
  git(dir, sandbox.home, ['init', '-q', '--bare', 'remote.git']);
  git(sandbox.repo, sandbox.home, ['init', '-q']);
  git(sandbox.repo, sandbox.home, ['add', '-A']);
  git(sandbox.repo, sandbox.home, ['commit', '-q', '-m', 'deploy']);
  git(sandbox.repo, sandbox.home, ['remote', 'add', 'origin', path.join(dir, 'remote.git')]);
  git(sandbox.repo, sandbox.home, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
  return sandbox;
}

/** Commits and pushes every change in the sandbox checkout, so deploy.sh's clean-tree check passes. */
function commitAndPush(sandbox: Sandbox, message: string): void {
  git(sandbox.repo, sandbox.home, ['commit', '-q', '-am', message]);
  git(sandbox.repo, sandbox.home, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
}

function withSandbox(body: (sandbox: Sandbox) => void): void {
  const sandbox = makeSandbox();
  try {
    body(sandbox);
  } finally {
    fs.rmSync(sandbox.dir, { recursive: true, force: true });
  }
}

function writeOperatorFile(sandbox: Sandbox, values: Readonly<Record<string, string>> = {}): void {
  fs.mkdirSync(path.join(sandbox.home, '.config', 'whim'), { recursive: true });
  const optionalValues = Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n');
  fs.writeFileSync(
    path.join(sandbox.home, '.config', 'whim', 'deploy.env'),
    ['WHIM_SUPPORT_EMAIL=ops@example.test', 'WHIM_ENGINEER_MODEL=vendor/engineer-1', 'WHIM_REWRITE_MODEL=vendor/rewrite-1', optionalValues]
      .filter((line) => line !== '')
      .join('\n') + '\n',
  );
}

function writeRules(sandbox: Sandbox, tool: string, rules: readonly StubRule[]): void {
  const lines = rules.map(([pattern, code, output = '', body = '']) => [pattern, String(code), output, body].join(RULE_SEPARATOR));
  fs.writeFileSync(path.join(sandbox.stubs, `${tool}.rules`), `${lines.join('\n')}\n`);
}

/** Runs a deploy script in the sandbox. An `env` entry set to undefined leaves that variable unset. */
function runScript(sandbox: Sandbox, script: string, args: readonly string[], env: Readonly<Record<string, string | undefined>> = {}): ScriptRun {
  const result = runFromPath('bash', [path.join(sandbox.repo, 'deploy', script), ...args], {
    cwd: sandbox.repo,
    encoding: 'utf8',
    input: '',
    timeout: SPAWN_HANG_MS,
    env: definedOnly({
      PATH: `${sandbox.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: sandbox.home,
      TMPDIR: os.tmpdir(),
      STUB_DIR: sandbox.stubs,
      STUB_REAL_NODE: process.execPath,
      // The sandbox checkout holds deploy/ only; the server's config parse runs from this repo.
      STUB_REAL_ROOT: ROOT,
      WHIM_WEB_HOST: WEB_HOST,
      WHIM_API_HOST: API_HOST,
      WHIM_STATIC_IP: STATIC_IP,
      ...env,
    }),
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function definedOnly(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

function toolLog(sandbox: Sandbox, tool: string): string[] {
  const file = path.join(sandbox.stubs, `${tool}.log`);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '') : [];
}

function stubFile(sandbox: Sandbox, rel: string): string {
  const file = path.join(sandbox.stubs, rel);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function indexOfCall(lines: readonly string[], needle: string): number {
  return lines.findIndex((line) => line.includes(needle));
}

const SECRET_READABLE: readonly StubRule[] = [
  ['*secrets describe*', 0, 'projects/anycognition-whim/secrets/whim-openrouter-api-key\\n'],
  ['*secrets versions list*', 0, '7\\n'],
  ['*secrets versions access*', 0, FAKE_KEY],
];
const DNS_READY: readonly StubRule[] = [
  [`+short A ${API_HOST}`, 0, `${STATIC_IP}\\n`],
  [`+short A ${WEB_HOST}`, 0, `${STATIC_IP}\\n`],
];
const HTML = 'text/html; charset=utf-8';
const PAGES_UP: readonly StubRule[] = [
  [`*https://${WEB_HOST}/`, 0, `200|${HTML}|`, '<html>'],
  [`*https://${WEB_HOST}/privacy`, 0, `200|${HTML}|`, '<html>'],
  [`*https://${WEB_HOST}/privacy/v1`, 0, `200|${HTML}|`, '<html>'],
  [`*https://${WEB_HOST}/terms`, 0, `200|${HTML}|`, '<html>'],
  [`*https://${WEB_HOST}/fr/privacy`, 0, `200|${HTML}|`, '<html>'],
  [`*https://${WEB_HOST}/fr/terms`, 0, `200|${HTML}|`, '<html>'],
  [`*https://${WEB_HOST}/support`, 0, `200|${HTML}|`, '<html>'],
  [`*https://${WEB_HOST}/a/x`, 0, `200|${HTML}|`, '<html>'],
  [`*https://${WEB_HOST}/beta`, 0, `200|${HTML}||${PAGES_CSP}`, '<html>'],
  [`*https://${WEB_HOST}/beta/thanks`, 0, `200|${HTML}|`, '<html>'],
  [`*https://${WEB_HOST}/beta/retry`, 0, `200|${HTML}|`, '<html>'],
  [`*https://${WEB_HOST}/robots.txt`, 0, '200|text/plain; charset=utf-8|', 'User-agent: *'],
  [`*https://${WEB_HOST}/sitemap.xml`, 0, '200|text/xml; charset=utf-8|', '<urlset>'],
  [`*https://${WEB_HOST}/favicon.ico`, 0, '200|image/vnd.microsoft.icon|', 'icon'],
  [`*https://${WEB_HOST}/assets/share.png`, 0, '200|image/png|', 'png'],
  [`*https://${WEB_HOST}/nope`, 0, `404|${HTML}|`, '<html>'],
  [`*https://${WEB_HOST}/.well-known/*`, 0, '404|application/json|', ''],
];
/** The commit the fixture server's image reports: any full SHA, since smoke run standalone accepts any. */
const HEALTH_COMMIT = '0123456789abcdef0123456789abcdef01234567';
/** The default-configuration `/health` body of an image built at HEALTH_COMMIT; `smokeTests` checks
 *  it against the real server's. */
const DEFAULT_HEALTH = `{"ok":true,"service":"whim-server","commit":"${HEALTH_COMMIT}","minBuild":{"ios":0,"android":0}}`;
/** The 426 body a pre-protocol build's /v1/generate probe gets: matched by the `x-whim-build:
 *  382511` header the check sends, ahead of the generic 400 rule below (first glob wins). */
const PRE_PROTOCOL_GENERATE: StubRule = [`*x-whim-build: 382511*`, 0, '426|application/json|', '{"error":"update_required","hint":"stub"}'];
const API_UP: readonly StubRule[] = [
  [`*https://${API_HOST}/health`, 0, '200|application/json|', DEFAULT_HEALTH],
  PRE_PROTOCOL_GENERATE,
  [`*https://${API_HOST}/v1/generate`, 0, '400|application/json|', '{}'],
  [`*https://${API_HOST}/healthz/sse`, 0, ': whim-healthz-probe\\n\\n'],
  [`*https://${API_HOST}/beta/signup`, 0, `303|text/plain|https://${WEB_HOST}/beta/thanks`, ''],
];
const VM_ANSWERS: readonly StubRule[] = [
  ['*compute ssh*169.254.169.254*', 0, 'blocked'],
  ['*compute ssh*react-native*', 0, 'absent'],
  ['*compute ssh*test -f*', 0, 'absent\\n'],
];

function deployPreflightTests(): void {
  section('Deploy scripts: deploy.sh preflight');

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    const run = runScript(sandbox, 'deploy.sh', ['--profile', 'event']);
    eq('deploy.sh --profile is refused as an unknown argument (the profile follows the VM)', run.status, 2);
    check('  ... naming --profile, before any gcloud call', run.stderr.includes('unknown argument: --profile') && toolLog(sandbox, 'gcloud').length === 0, run.stderr);
  });

  withSandbox((sandbox) => {
    const run = runScript(sandbox, 'deploy.sh', []);
    eq('deploy.sh without the operator values exits 1', run.status, 1);
    for (const name of ['WHIM_SUPPORT_EMAIL', 'WHIM_ENGINEER_MODEL', 'WHIM_REWRITE_MODEL']) {
      check(`  ... naming ${name}`, run.stderr.includes(`missing required value ${name}`), run.stderr);
    }
    eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    const run = runScript(sandbox, 'deploy.sh', [], { WHIM_API_HOST: 'api.elsewhere.example.test' });
    check('deploy.sh refuses a WHIM_API_HOST that is not api.<WHIM_WEB_HOST>', run.status === 1 && run.stderr.includes(`WHIM_API_HOST must be api.${WEB_HOST}`), run.stderr);
    eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox, { WHIM_PLAN_REASONING: 'fast' });
    const run = runScript(sandbox, 'deploy.sh', []);
    check('deploy.sh refuses an invalid reasoning setting and names its variable', run.status === 1 && run.stderr.includes('WHIM_PLAN_REASONING') && run.stderr.includes('default'), run.stderr);
    eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox, { WHIM_REPAIR_REASONING: 'fast' });
    const run = runScript(sandbox, 'deploy.sh', []);
    check('deploy.sh refuses invalid repair reasoning and names its variable', run.status === 1 && run.stderr.includes('WHIM_REPAIR_REASONING') && run.stderr.includes('default'), run.stderr);
    eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
  });

  // deploy.sh must refuse exactly what would stop the server booting, and nothing it would accept:
  // a value that slipped through here takes the API down mid-deploy.
  for (const value of ['0', '382000', '123456789012345', '-1', '0382000', '38200O', '1e5', '1234567890123456']) {
    const bootAccepts = !configRefuses({ WHIM_MIN_BUILD_ANDROID: value }, 'WHIM_MIN_BUILD_ANDROID');
    withSandbox((sandbox) => {
      writeOperatorFile(sandbox, { WHIM_MIN_BUILD_ANDROID: value });
      const run = runScript(sandbox, 'deploy.sh', []);
      const refused = run.stderr.includes('WHIM_MIN_BUILD_ANDROID must be');
      // The first gcloud call is the secret lookup, right after the value checks.
      const pastValueChecks = toolLog(sandbox, 'gcloud').length > 0;
      if (bootAccepts) {
        check(`deploy.sh accepts WHIM_MIN_BUILD_ANDROID=${value}, as server boot does`, !refused && pastValueChecks, run.stderr);
      } else {
        check(`deploy.sh refuses WHIM_MIN_BUILD_ANDROID=${value}, naming it before any gcloud call, as server boot does`, run.status === 1 && refused && !pastValueChecks, run.stderr);
      }
    });
  }

  // The keep-period preflight is the server's own boot parse (server/config-check.mjs), so deploy.sh
  // refuses exactly what boot would (specs/device-records).
  const idleMaximum = keepLimit(MANIFESTS[latestVersion()], 'usage-records')?.days ?? 0;
  for (const value of [String(idleMaximum), String(idleMaximum + 1), '0']) {
    const bootAccepts = !configRefuses({ WHIM_USAGE_IDLE_DAYS: value }, 'WHIM_USAGE_IDLE_DAYS');
    withSandbox((sandbox) => {
      writeOperatorFile(sandbox, { WHIM_USAGE_IDLE_DAYS: value });
      const run = runScript(sandbox, 'deploy.sh', []);
      const refused = run.status === 1 && run.stderr.includes('WHIM_USAGE_IDLE_DAYS') && run.stderr.includes('would refuse these values at boot');
      const pastValueChecks = toolLog(sandbox, 'gcloud').length > 0;
      if (bootAccepts) {
        check(`deploy.sh accepts WHIM_USAGE_IDLE_DAYS=${value}, as server boot does`, !refused && pastValueChecks, run.stderr);
      } else {
        check(`deploy.sh refuses WHIM_USAGE_IDLE_DAYS=${value}, naming it before any gcloud call, as server boot does`, refused && !pastValueChecks, run.stderr);
      }
    });
  }
  withSandbox((sandbox) => {
    writeOperatorFile(sandbox, { WHIM_USAGE_IDLE_DAYS: '400' });
    const run = runScript(sandbox, 'deploy.sh', []);
    check(
      `red: deploy.sh refuses WHIM_USAGE_IDLE_DAYS=400, naming the variable and the ${idleMaximum}-day manifest maximum`,
      run.status === 1 && run.stderr.includes('WHIM_USAGE_IDLE_DAYS') && new RegExp(String.raw`\b${idleMaximum}\b`).test(run.stderr),
      run.stderr,
    );
    eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
  });

  // The beta signup limits are operator values (beta-waitlist D3's lever for a shared venue network):
  // a value boot refuses is refused here first, before it could take the API down mid-deploy.
  for (const variable of ['WHIM_BETA_LIMIT_PER_CLIENT_HOUR', 'WHIM_BETA_LIMIT_PER_DAY']) {
    check(`setup: server boot refuses ${variable}=0`, configRefuses({ [variable]: '0' }, variable));
    withSandbox((sandbox) => {
      writeOperatorFile(sandbox, { [variable]: '0' });
      const run = runScript(sandbox, 'deploy.sh', []);
      check(`deploy.sh refuses ${variable}=0, naming it, as server boot does`, run.status === 1 && run.stderr.includes(variable) && run.stderr.includes('would refuse these values at boot'), run.stderr);
      eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
    });
  }

  // The provider quantizations and the generation line are operator values too (beta-1 D8/D12).
  for (const [variable, bad] of [['WHIM_PROVIDER_QUANTIZATIONS', 'fp9'], ['WHIM_QUEUE_MAX', '-1'], ['WHIM_QUEUE_MAX_WAIT_MS', '0']] as const) {
    check(`setup: server boot refuses ${variable}=${bad}`, configRefuses({ [variable]: bad }, variable));
    withSandbox((sandbox) => {
      writeOperatorFile(sandbox, { [variable]: bad });
      const run = runScript(sandbox, 'deploy.sh', []);
      check(`deploy.sh refuses ${variable}=${bad}, naming it, as server boot does`, run.status === 1 && run.stderr.includes(variable) && run.stderr.includes('would refuse these values at boot'), run.stderr);
      eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
    });
  }

  // A profile's server lines reach config.env too, so the same boot parse covers them: every
  // profile, since a resize can move the VM to any of them (legal-surface-v2 review L4).
  for (const variable of KEEP_PERIOD_VARIABLES) {
    const tooLong = '4000';
    check(`setup: server boot refuses ${variable}=${tooLong}`, configRefuses({ [variable]: tooLong }, variable));
    withSandbox((sandbox) => {
      writeOperatorFile(sandbox);
      fs.appendFileSync(path.join(sandbox.repo, 'deploy', 'profiles', 'event.env'), `${variable}=${tooLong}\n`);
      commitAndPush(sandbox, 'profile keep-period');
      const run = runScript(sandbox, 'deploy.sh', []);
      check(
        `deploy.sh refuses ${variable}=${tooLong} set by a machine profile, naming it and the profile`,
        run.status === 1 && run.stderr.includes(variable) && run.stderr.includes('would refuse these values at boot') && run.stderr.includes('profile event'),
        run.stderr,
      );
      eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
    });
  }
  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    fs.appendFileSync(path.join(sandbox.repo, 'deploy', 'profiles', 'standard.env'), 'WHIM_USAGE_IDLE_DAYS=180\n');
    commitAndPush(sandbox, 'profile keep-period');
    const run = runScript(sandbox, 'deploy.sh', []);
    check(
      'deploy.sh accepts a keep-period within the maximum set by a machine profile, and goes on to gcloud',
      !run.stderr.includes('would refuse these values at boot') && toolLog(sandbox, 'gcloud').length > 0,
      run.stderr,
    );
  });

  for (const wrong of ['24.1.0', '22.23.5']) {
    withSandbox((sandbox) => {
      writeOperatorFile(sandbox);
      const run = runScript(sandbox, 'deploy.sh', [], { STUB_NODE_VERSION: wrong });
      check(`deploy.sh refuses Node ${wrong}, naming the Node 26 requirement`, run.status === 1 && run.stderr.includes(`Node ${wrong} is running`) && run.stderr.includes('needs Node 26'), run.stderr);
      eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
    });
  }

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    writeRules(sandbox, 'node', [['scripts/release/run.mjs disclosure-check', 1, 'disclosure-check: version 2 was released and has widened\\n']]);
    const run = runScript(sandbox, 'deploy.sh', []);
    check('deploy.sh refuses when the disclosure release check fails', run.status === 1 && run.stderr.includes('disclosure release check failed'), run.stderr);
    eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    runScript(sandbox, 'deploy.sh', []);
    check('deploy.sh runs the disclosure release check on a deploy that goes ahead', toolLog(sandbox, 'node').includes('scripts/release/run.mjs disclosure-check'));
    check('  ... and gets past it to the secret lookup', toolLog(sandbox, 'gcloud').length > 0);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    fs.writeFileSync(path.join(sandbox.repo, 'deploy', 'stray.txt'), 'uncommitted');
    const run = runScript(sandbox, 'deploy.sh', []);
    check('deploy.sh refuses a dirty tree', run.status === 1 && run.stderr.includes('uncommitted or untracked'), run.stderr);
    eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    fs.writeFileSync(path.join(sandbox.repo, 'deploy', 'stray.txt'), 'committed, never pushed');
    git(sandbox.repo, sandbox.home, ['add', '-A']);
    git(sandbox.repo, sandbox.home, ['commit', '-q', '-m', 'local only']);
    const run = runScript(sandbox, 'deploy.sh', []);
    check('deploy.sh refuses an unpushed commit', run.status === 1 && run.stderr.includes('not on any remote branch'), run.stderr);
    eq('  ... before any gcloud call', toolLog(sandbox, 'gcloud'), []);
  });
}

function configRefuses(env: NodeJS.ProcessEnv, variable: string): boolean {
  try {
    loadServerConfig(env);
    return false;
  } catch (error) {
    if (error instanceof ServerConfigError && error.variable === variable) return true;
    throw error;
  }
}

function missingKeyCase(name: string, rules: readonly StubRule[], needle: string): void {
  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    writeRules(sandbox, 'gcloud', rules);
    const run = runScript(sandbox, 'deploy.sh', []);
    const calls = toolLog(sandbox, 'gcloud');
    check(`deploy.sh stops when the OpenRouter secret ${name}, naming the secret`, run.status === 1 && run.stderr.includes('whim-openrouter-api-key') && run.stderr.includes(needle), run.stderr);
    check('  ... before Cloud Build, any upload, any VM command or the site build', ['builds submit', 'compute scp', 'compute ssh'].every((call) => indexOfCall(calls, call) === -1) && toolLog(sandbox, 'node').every((line) => !line.includes('site.mjs')), calls.join(' / '));
  });
}

function deploySecretTests(): void {
  section('Deploy scripts: deploy.sh missing-key preflight');
  missingKeyCase('does not exist', [['*secrets describe*', 1, '']], 'does not exist');
  missingKeyCase('has no enabled version', [['*secrets describe*', 0, 'x\\n'], ['*secrets versions list*', 0, '']], 'no enabled version');
  missingKeyCase('is empty', [['*secrets describe*', 0, 'x\\n'], ['*secrets versions list*', 0, '7\\n'], ['*secrets versions access*', 0, '']], 'is empty');

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    writeRules(sandbox, 'gcloud', SECRET_READABLE);
    fs.writeFileSync(path.join(sandbox.stubs, 'machine-type'), 'e2-highcpu-4');
    const run = runScript(sandbox, 'deploy.sh', []);
    const calls = toolLog(sandbox, 'gcloud');
    check('deploy.sh refuses a VM machine type no profile names, naming e2-highcpu-4', run.status === 1 && run.stderr.includes('machine type e2-highcpu-4'), run.stderr);
    check('  ... before Cloud Build or any VM change', ['builds submit', 'compute scp', 'compute ssh'].every((call) => indexOfCall(calls, call) === -1), calls.join(' / '));
    check('  ... and never prints the key or passes it as an argument', ![run.stdout, run.stderr, ...calls].some((text) => text.includes(FAKE_KEY)));
  });
}

function deploySiteOnlyTests(): void {
  section('Deploy scripts: deploy.sh --site-only');
  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    writeRules(sandbox, 'gcloud', [['*secrets*', 1, 'a site-only publish must not read the secret\\n'], ...VM_ANSWERS]);
    writeRules(sandbox, 'dig', DNS_READY);
    writeRules(sandbox, 'curl', PAGES_UP);
    const run = runScript(sandbox, 'deploy.sh', ['--site-only']);
    const calls = toolLog(sandbox, 'gcloud');
    const ssh = calls.filter((line) => line.includes('compute ssh'));
    eq('a site-only publish before the key exists succeeds', run.status, 0);
    check('  ... reading no secret, building and resolving no image, reading no machine type', ['secrets', 'builds', 'artifacts', 'instances describe'].every((call) => indexOfCall(calls, call) === -1), calls.join(' / '));
    check('  ... never touching the server container or its env files', ssh.length > 0 && ssh.every((line) => !/whim-server|server\.env|config\.env|--wait/.test(line)), ssh.join(' / '));
    check('  ... and starting or reloading only Caddy', ssh.some((line) => line.includes('up -d --no-deps caddy') && line.includes('caddy reload')), ssh.join(' / '));
    check('  ... publishing the rendered site and the Caddyfile only', fs.existsSync(path.join(sandbox.stubs, 'upload', 'site', 'privacy.html')) && fs.existsSync(path.join(sandbox.stubs, 'upload', 'Caddyfile')) && !fs.existsSync(path.join(sandbox.stubs, 'upload', 'config.env')));
    check('  ... as a release swapped in with mv -T', ssh.some((line) => line.includes('mv -T')));
    eq('  ... building the /beta form to post to the API host\'s signup route', stubFile(sandbox, 'site-signup-url'), `https://${API_HOST}/beta/signup\n`);
    const curls = toolLog(sandbox, 'curl');
    check('  ... then running the pages smoke checks only', curls.some((line) => line.includes(`${WEB_HOST}/privacy`)) && curls.every((line) => !line.includes(API_HOST)), curls.join(' / '));
  });
}

/** What the real server's `/health` answers, taken from the producer rather than written beside
 *  smoke.sh: an image built at HEALTH_COMMIT under the default configuration, and with the Android
 *  minimum at 382000. `preGate` is the default body without `minBuild`: what a server from before
 *  the minimum-build gate answers. `unbuilt` is a server outside the release image (no WHIM_COMMIT). */
interface HealthBodies {
  readonly defaults: string;
  readonly androidRaised: string;
  readonly preGate: string;
  readonly unbuilt: string;
}

function withoutMinBuild(body: string): string {
  const health = JSON.parse(body) as Record<string, unknown>;
  delete health.minBuild;
  return JSON.stringify(health);
}

/** The same body from an image built at another commit (or reporting another value). */
function withCommit(body: string, commit: unknown): string {
  return JSON.stringify({ ...(JSON.parse(body) as Record<string, unknown>), commit });
}

function withoutCommit(body: string): string {
  const health = JSON.parse(body) as Record<string, unknown>;
  delete health.commit;
  return JSON.stringify(health);
}

async function realHealthBody(env: NodeJS.ProcessEnv): Promise<string> {
  const app = createApp({ pipeline: createStubPipeline(0), usageStore: new InMemoryUsageStore(), config: loadServerConfig(env) });
  const body = await within(Promise.resolve(app.request('/health')).then((res) => res.text()));
  if (body === TIMED_OUT) throw new Error('setup: /health did not answer in time');
  return body;
}

function healthRule(body: string): StubRule {
  return [`*https://${API_HOST}/health`, 0, '200|application/json|', body];
}

function fullDeployRules(sandbox: Sandbox, imageExists: boolean): void {
  writeRules(sandbox, 'gcloud', [...SECRET_READABLE, ['*artifacts docker images describe*', imageExists ? 0 : 1, ''], ...VM_ANSWERS]);
  writeRules(sandbox, 'dig', DNS_READY);
  writeRules(sandbox, 'curl', [...API_UP, ...PAGES_UP]);
}

function headOf(sandbox: Sandbox): string {
  return runFromPath('git', ['rev-parse', 'HEAD'], { cwd: sandbox.repo, encoding: 'utf8' }).stdout.trim();
}

interface WantedIndex {
  readonly collectionGroup: string;
  readonly queryScope: string;
  readonly fields: readonly { readonly fieldPath: string; readonly order: string }[];
}

/** The composite indexes deploy/firestore/indexes.json asks for, in this repo. */
function wantedIndexes(): readonly WantedIndex[] {
  return (JSON.parse(readRepoFile('deploy/firestore/indexes.json')) as { indexes: WantedIndex[] }).indexes;
}

/** An index as `gcloud firestore indexes composite list --format=json` reports it: the collection
 *  group inside the resource name, and `__name__` appended to the fields. */
function listedIndex(index: WantedIndex, id: string): unknown {
  return {
    name: `projects/anycognition-whim/databases/(default)/collectionGroups/${index.collectionGroup}/indexes/${id}`,
    queryScope: index.queryScope,
    fields: [...index.fields, { fieldPath: '__name__', order: index.fields.at(-1)?.order ?? 'ASCENDING' }],
    state: 'READY',
  };
}

/** The create call's arguments for an index, in gcloud's flag vocabulary. */
function createArgsFor(index: WantedIndex): string {
  const fields = index.fields.map((field) => `--field-config=field-path=${field.fieldPath},order=${field.order.toLowerCase()}`);
  return [`--collection-group=${index.collectionGroup}`, `--query-scope=${index.queryScope.toLowerCase()}`, ...fields].join(' ');
}

/** The values of a Cloud Run --env-vars-file, as cloudrun/deploy.sh writes it: `KEY: 'value'`. */
/** The `NAME=secret:version` pairs a logged `gcloud run … --set-secrets` call mounts. */
function mountedSecrets(call: string): Record<string, string> {
  const value = /--set-secrets (\S+)/.exec(call)?.[1] ?? '';
  return Object.fromEntries(value.split(',').filter((entry) => entry !== '').map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
}

/** What the server process sees on Cloud Run: the image's `NODE_ENV=production`, its env file, and a
 *  stand-in value for each mounted secret. */
function productionEnvOf(serverEnv: string, mounted: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const secrets = Object.fromEntries(Object.entries(mounted).map(([name, secret]) => [name, `stand-in-for-${secret}-0123456789abcdef`]));
  return { NODE_ENV: 'production', ...envVarsFileValues(serverEnv), ...secrets };
}

function envVarsFileValues(text: string): Record<string, string> {
  return Object.fromEntries([...text.matchAll(/^([A-Z0-9_]+): '(.*)'$/gm)].map(([, key, value]) => [key, value.replaceAll("''", "'")]));
}

/** A `sleep` on the sandbox PATH that returns at once, logs its argument, and on its first call
 *  swaps `gcloud.after-sleep.rules` in as the gcloud rules: the database as it is after the wait. */
const SLEEP_STUB_SCRIPT = [
  '#!/usr/bin/env bash',
  'printf \'%s\\n\' "$*" >>"$STUB_DIR/sleep.log"',
  '[ ! -f "$STUB_DIR/gcloud.after-sleep.rules" ] || mv "$STUB_DIR/gcloud.after-sleep.rules" "$STUB_DIR/gcloud.rules"',
  'exit 0',
  '',
].join('\n');

// ---------------------------------------------------------------------------------------------
// The Cloud Run smoke (server-ops-hardening D6): fixtures and helpers

/** The smoke's fixed device id and prompt (docs/deploy.md): the one production write a smoke makes. */
const SMOKE_DEVICE_ID = '5e0ce000-0000-4000-8000-00000000c1a1';
const SMOKE_PROMPT = 'smoke: a checklist with one item';
const SERVING_REVISION = 'whim-server-00042-new';
/** The revision serving before a deploy, and the commit its image is tagged with. */
const PREVIOUS_REVISION = 'whim-server-00041-old';
const PREVIOUS_COMMIT = 'b'.repeat(40);
const PREVIOUS_SITE_IMAGE = `northamerica-northeast1-docker.pkg.dev/anycognition-whim/whim/site:${'c'.repeat(40)}`;
const CLOUD_RUN_ADDRESS = '198.51.100.20';

/** `gcloud beta run domain-mappings describe --format=json` (GA has no --region) for a mapping to `route`. */
function domainMapping(route: string, ready = 'True'): string {
  return JSON.stringify({
    apiVersion: 'domains.cloudrun.com/v1',
    kind: 'DomainMapping',
    spec: { routeName: route, certificateMode: 'AUTOMATIC' },
    status: { conditions: [{ type: 'Ready', status: ready }, { type: 'CertificateProvisioned', status: ready }] },
  });
}

interface ServiceShape {
  readonly commit: string;
  readonly latestCreated?: string;
  readonly traffic?: ReadonlyArray<{ readonly revisionName: string; readonly percent: number }>;
  readonly cpuThrottling?: string;
  /** The revision's `autoscaling.knative.dev/minScale`; absent by default, as gcloud leaves it for 0. */
  readonly minScale?: string;
  /** The revision's `autoscaling.knative.dev/maxScale`, `'1'` by default; `null` leaves it out. */
  readonly maxScale?: string | null;
  /** The service-level `run.googleapis.com/minScale`; absent by default. */
  readonly serviceMinScale?: string;
}

/** `gcloud run services describe whim-server --format=json` for a service serving `commit`. */
function servedService({ commit, latestCreated = SERVING_REVISION, traffic = [{ revisionName: SERVING_REVISION, percent: 100 }], cpuThrottling, minScale, maxScale = '1', serviceMinScale }: ServiceShape): string {
  const annotations: Record<string, string> = { 'run.googleapis.com/execution-environment': 'gen2', 'run.googleapis.com/startup-cpu-boost': 'true' };
  if (cpuThrottling !== undefined) annotations['run.googleapis.com/cpu-throttling'] = cpuThrottling;
  if (minScale !== undefined) annotations['autoscaling.knative.dev/minScale'] = minScale;
  if (maxScale !== null) annotations['autoscaling.knative.dev/maxScale'] = maxScale;
  return JSON.stringify({
    metadata: { annotations: serviceMinScale === undefined ? {} : { 'run.googleapis.com/minScale': serviceMinScale } },
    spec: { template: { metadata: { annotations }, spec: { containers: [{ image: `northamerica-northeast1-docker.pkg.dev/anycognition-whim/whim/server:${commit}` }] } } },
    status: { latestCreatedRevisionName: latestCreated, latestReadyRevisionName: SERVING_REVISION, traffic: traffic.map((target) => ({ ...target, latestRevision: true })) },
  });
}

/** What Cloud Run answers once `commit` is deployed and serving, the purge job and its trigger in
 *  place, and what served before: the read-only calls the smoke and deploy.sh's rollback lookup make. */
function cloudRunServing(service: ServiceShape): StubRule[] {
  return [
    purgeScheduleRule('ENABLED'),
    [`*beta run domain-mappings describe --domain ${API_HOST} *`, 0, domainMapping('whim-server')],
    [`*beta run domain-mappings describe --domain ${WEB_HOST} *`, 0, domainMapping('whim-site')],
    ['*run services describe whim-server *--format=json*', 0, servedService(service)],
    ['*run services describe whim-server *latestReadyRevisionName*', 0, `${PREVIOUS_REVISION}\\n`],
    [`*run revisions describe ${PREVIOUS_REVISION} *`, 0, `northamerica-northeast1-docker.pkg.dev/anycognition-whim/whim/server:${PREVIOUS_COMMIT}\\n`],
    ['*run services describe whim-site *', 0, `${PREVIOUS_SITE_IMAGE}\\n`],
  ];
}
/** The smoke's read of the purge trigger, whose state is `state`. Deploy.sh's own lookup reads no
 *  fields, so it falls through to the rules after this one. */
function purgeScheduleRule(state: string): StubRule {
  return ['*scheduler jobs describe whim-purge-hourly *schedule,state*', 0, `0 * * * *\\t${state}\\n`];
}
/** The stub rules that answer a monitoring or log-metric call. */
function isMonitoringRule(rule: StubRule): boolean {
  return /monitoring|logging metrics/.test(rule[0]);
}

const PURGE_JOB_PRESENT: StubRule = ['*run jobs describe whim-purge *', 0, 'projects/anycognition-whim/locations/us-east4/jobs/whim-purge\\n'];
const CLOUD_RUN_DNS: readonly StubRule[] = [
  [`+short A ${API_HOST}`, 0, `${CLOUD_RUN_ADDRESS}\\n`],
  [`+short A ${WEB_HOST}`, 0, `${CLOUD_RUN_ADDRESS}\\n`],
];
const CLARIFY_OK: StubRule = [`*https://${API_HOST}/v1/clarify`, 0, '200|application/json|', '{"questions":[]}'];

/** The hosts as a healthy Cloud Run deploy of `commit` answers them. */
function cloudRunHosts(commit: string): StubRule[] {
  return [healthRule(withCommit(DEFAULT_HEALTH, commit)), CLARIFY_OK, ...API_UP, ...PAGES_UP];
}

interface CloudRunRules {
  /** gcloud rules ahead of the healthy service's (the first glob wins), and after it. */
  readonly gcloud?: readonly StubRule[];
  readonly gcloudAfter?: readonly StubRule[];
  readonly curl?: readonly StubRule[];
  readonly service?: Partial<ServiceShape>;
  /** The purge trigger's state as the smoke reads it (ENABLED unless given). */
  readonly schedule?: string;
}

/** Writes the stubs for a healthy Cloud Run serving `commit`: `gcloud`, `curl` and `dig` rules, with
 *  the given rules ahead of the healthy ones (the first glob wins). */
function writeCloudRunRules(sandbox: Sandbox, commit: string, first: CloudRunRules = {}): void {
  const [schedule, ...serving] = cloudRunServing({ commit, ...first.service });
  writeRules(sandbox, 'gcloud', [first.schedule ? purgeScheduleRule(first.schedule) : schedule!, ...(first.gcloud ?? []), ...serving, ...(first.gcloudAfter ?? []), PURGE_JOB_PRESENT]);
  writeRules(sandbox, 'dig', CLOUD_RUN_DNS);
  writeRules(sandbox, 'curl', [...(first.curl ?? []), ...cloudRunHosts(commit)]);
}

interface CloudRunSmokeRun {
  readonly run: ScriptRun;
  readonly curls: string[];
  readonly gclouds: string[];
}

/** Runs deploy/cloudrun/smoke.sh standalone against a healthy Cloud Run serving HEALTH_COMMIT. */
function cloudRunSmoke(args: readonly string[] = [], first: CloudRunRules = {}, prepare?: (sandbox: Sandbox) => Readonly<Record<string, string | undefined>>): CloudRunSmokeRun {
  let result: CloudRunSmokeRun = { run: { status: null, stdout: '', stderr: '' }, curls: [], gclouds: [] };
  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    writeCloudRunRules(sandbox, HEALTH_COMMIT, first);
    const env = prepare?.(sandbox) ?? {};
    result = { run: runScript(sandbox, 'cloudrun/smoke.sh', args, env), curls: toolLog(sandbox, 'curl'), gclouds: toolLog(sandbox, 'gcloud') };
  });
  return result;
}

/** One logged curl call, read back into the request it made. */
interface LoggedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

function loggedRequest(line: string): LoggedRequest {
  const url = /(https:\/\/\S+)$/.exec(line)?.[1] ?? '';
  const headers = Object.fromEntries([...line.matchAll(/ -H ([A-Za-z-]+): (\S+)/g)].map(([, name, value]) => [name!.toLowerCase(), value!]));
  return { method: /-X (\S+)/.exec(line)?.[1] ?? 'GET', path: new URL(url).pathname, headers, body: / --data (.*) https:\/\/\S+$/.exec(line)?.[1] };
}

/** Replays a logged request against the real server (stub models) and returns its status and the
 *  ledger rows then held for the device it carried. */
async function replayAgainstRealServer(request: LoggedRequest): Promise<readonly [number, number] | 'timed out'> {
  const usageStore = new InMemoryUsageStore();
  const app = createApp({ pipeline: createStubPipeline(0), usageStore, stub: true, config: loadServerConfig({}) });
  const capture = captureLogs();
  let res: Response | typeof TIMED_OUT;
  try {
    res = await within(Promise.resolve(app.request(request.path, { method: request.method, headers: request.headers, body: request.body })));
  } finally {
    capture.stop();
  }
  if (res === TIMED_OUT) return 'timed out';
  const device = request.headers['x-whim-device'];
  return [res.status, device === undefined ? 0 : (await usageStore.deviceRecords(device)).ledger.length];
}

async function cloudRunSmokeTests(): Promise<void> {
  section('Deploy scripts: cloudrun/smoke.sh');
  const full = cloudRunSmoke();
  eq('the Cloud Run smoke passes against a healthy service, run standalone', full.run.status, 0);
  check(
    '  ... checking both domain mappings, the serving revision, /health, the device gate, the 426, the stream, the trap, the purge job and its trigger, the live clarify, the pages and the association files',
    [
      `domain mapping ${API_HOST} -> ready, routing to whim-server`,
      `domain mapping ${WEB_HOST} -> ready, routing to whim-site`,
      `cloud run whim-server -> ${SERVING_REVISION} takes all traffic, CPU only during requests`,
      `api https://${API_HOST}/health -> `,
      'without a device header -> 400',
      'pre-protocol build (no x-whim-protocol) -> 426 update_required',
      `api https://${API_HOST}/healthz/sse -> 3 frames`,
      'with the trap field filled -> 303',
      'cloud run job whim-purge exists',
      'cloud scheduler whim-purge-hourly -> hourly, enabled',
      `api https://${API_HOST}/v1/clarify from the smoke device -> 200`,
      'pages /privacy -> 200 HTML',
      'association assetlinks.json -> 404',
      'cloudrun/smoke.sh: all checks passed',
    ].every((line) => full.run.stdout.includes(line)),
    `${full.run.stdout}\n${full.run.stderr}`,
  );
  const smokeDeviceRequests = full.curls.filter((line) => line.includes(SMOKE_DEVICE_ID));
  eq('  ... exactly one request carries the smoke device id, and it is POST /v1/clarify', smokeDeviceRequests.map((line) => [loggedRequest(line).method, loggedRequest(line).path]), [['POST', '/v1/clarify']]);
  const clarify = loggedRequest(smokeDeviceRequests[0] ?? `-X GET https://${API_HOST}/`);
  eq('  ... with the documented prompt', clarify.body, JSON.stringify({ prompt: SMOKE_PROMPT }));
  const bench = benchEnvelopeHeaders();
  const envelope = Object.fromEntries(Object.keys(bench).map((name) => [name, clarify.headers[name]]));
  check(
    "  ... and the envelope the server's own drivers send (bench-envelope.ts), its build number within a minute of theirs",
    Object.entries(bench).every(([name, value]) => (name === BUILD_HEADER ? Math.abs(Number(envelope[name]) - Number(value)) <= 1 : envelope[name] === value)),
    `${JSON.stringify(envelope)} vs ${JSON.stringify(bench)}`,
  );
  eq('  ... which the real server answers 200, writing one ledger row under the smoke device', await replayAgainstRealServer(clarify), [200, 1]);
  const trap = full.curls.find((line) => line.endsWith(`https://${API_HOST}/beta/signup`)) ?? '';
  eq('  ... and whose signup trap post the real route answers 303 to /beta/thanks, storing nothing', await realSignupAnswer(/--data (\S+)/.exec(trap)?.[1] ?? ''), [303, `https://${WEB_HOST}/beta/thanks`, 0]);

  const noLive = cloudRunSmoke(['--no-live']);
  eq('--no-live passes', noLive.run.status, 0);
  eq('  ... sending no request that carries the smoke device id', noLive.curls.filter((line) => line.includes(SMOKE_DEVICE_ID)), []);
  const deviceRequests = noLive.curls.filter((line) => / -H x-whim-device: /.test(line)).map(loggedRequest);
  eq('  ... the only request carrying any device id being the pre-protocol probe', deviceRequests.map((request) => [request.path, request.headers['x-whim-build']]), [['/v1/generate', '382511']]);
  eq('  ... which the real server refuses 426 before admitting, crediting or storing anything', await replayAgainstRealServer(deviceRequests[0]!), [426, 0]);
  const missingDevice = noLive.curls.map(loggedRequest).filter((request) => request.path === '/v1/generate' && request.headers['x-whim-device'] === undefined);
  eq("  ... and the missing-device probe declaring the contract's protocol level, which the real server answers 400", [missingDevice.map((request) => request.headers[PROTOCOL_HEADER]), await replayAgainstRealServer(missingDevice[0]!)], [[String(PROTOCOL_LEVEL)], [400, 0]]);

  const vmFree = cloudRunSmoke([], {}, (sandbox) => {
    const defaultsFile = path.join(sandbox.repo, 'deploy', 'defaults.env');
    fs.writeFileSync(defaultsFile, fs.readFileSync(defaultsFile, 'utf8').split('\n').filter((line) => !/^WHIM_(?:STATIC_IP|GCP_ZONE)=/.test(line)).join('\n'));
    return { WHIM_STATIC_IP: undefined, WHIM_GCP_ZONE: undefined };
  });
  eq('the smoke passes with WHIM_STATIC_IP and WHIM_GCP_ZONE unset, in the environment and the defaults', vmFree.run.status, 0);
  eq('  ... making no SSH or VM call', vmFree.gclouds.filter((line) => / compute /.test(line)), []);

  const stale = cloudRunSmoke(['--commit', TAG]);
  check(
    'smoke --commit fails when /health and the serving revision report another commit, naming both',
    stale.run.status === 1 && stale.run.stderr.includes(`commit is ${HEALTH_COMMIT}, but this deploy rolled out ${TAG}`) && stale.run.stderr.includes(`runs northamerica-northeast1-docker.pkg.dev/anycognition-whim/whim/server:${HEALTH_COMMIT}, not the image for ${TAG}`),
    stale.run.stderr,
  );
  for (const [what, service, needle] of [
    ['a newest revision that is not ready', { latestCreated: 'whim-server-00043-bad' }, `newest revision whim-server-00043-bad is not ready; ${SERVING_REVISION} still serves`],
    ['traffic split with an older revision', { traffic: [{ revisionName: SERVING_REVISION, percent: 50 }, { revisionName: PREVIOUS_REVISION, percent: 50 }] }, `not 100% to ${SERVING_REVISION}`],
    ['CPU always allocated (instance-based billing)', { cpuThrottling: 'false' }, 'instance-based billing'],
    ['a revision keeping one instance warm', { minScale: '1' }, `revision ${SERVING_REVISION} keeps 1 instance(s) warm, not 0`],
    ['a service-level minimum of one instance', { serviceMinScale: '1' }, 'has a service-level minimum of 1 instance(s), not 0'],
    ['a revision allowed five instances', { maxScale: '5' }, `revision ${SERVING_REVISION} may scale to 5 instance(s), not 1`],
    ['a revision with no instance cap', { maxScale: null }, `revision ${SERVING_REVISION} may scale to an uncapped number of instance(s), not 1`],
  ] as const) {
    const run = cloudRunSmoke([], { service });
    check(`the smoke fails on ${what}, naming it`, run.run.status === 1 && run.run.stderr.includes(needle) && run.run.stderr.includes('1 smoke check(s) failed'), run.run.stderr);
  }
  eq('the smoke passes when the revision states request-based billing explicitly', cloudRunSmoke([], { service: { cpuThrottling: 'true' } }).run.status, 0);
  const explicitBounds = cloudRunSmoke([], { service: { minScale: '0', serviceMinScale: '0' } });
  check('the smoke passes when the revision states a minimum of 0 instances explicitly, naming the bounds', explicitBounds.run.status === 0 && explicitBounds.run.stdout.includes('CPU only during requests, 0-1 instances'), explicitBounds.run.stdout);

  const unmapped = cloudRunSmoke([], { gcloud: [[`*beta run domain-mappings describe --domain ${WEB_HOST} *`, 0, domainMapping('whim-site', 'Unknown')]] });
  check('a domain mapping that is not ready stops the smoke, naming it', unmapped.run.status === 1 && unmapped.run.stderr.includes(`domain mapping ${WEB_HOST} is not ready: Unknown`), unmapped.run.stderr);
  eq('  ... before any HTTPS request', unmapped.curls, []);
  const misrouted = cloudRunSmoke([], { gcloud: [[`*beta run domain-mappings describe --domain ${API_HOST} *`, 0, domainMapping('whim-site')]] });
  check('a domain mapping routed to the wrong service stops the smoke, naming both', misrouted.run.status === 1 && misrouted.run.stderr.includes(`domain mapping ${API_HOST} routes to whim-site, not whim-server`), misrouted.run.stderr);

  const noJob = cloudRunSmoke([], { gcloud: [['*run jobs describe whim-purge *', 1, 'ERROR: (gcloud.run.jobs.describe) Cannot find job [whim-purge].\\n']] });
  check('the smoke fails without the purge job, saying retention is not enforced', noJob.run.status === 1 && noJob.run.stderr.includes('cloud run job whim-purge') && noJob.run.stderr.includes('retention is not enforced'), noJob.run.stderr);
  const paused = cloudRunSmoke([], { schedule: 'PAUSED' });
  check('the smoke fails when the purge trigger is paused', paused.run.status === 1 && paused.run.stderr.includes('cloud scheduler whim-purge-hourly is'), paused.run.stderr);
  const clarifyDown = cloudRunSmoke([], { curl: [[`*https://${API_HOST}/v1/clarify`, 0, '503|application/json|', '{"error":"policy_unavailable"}']] });
  check('the smoke fails when the live clarify answers anything but 200, showing the answer', clarifyDown.run.status === 1 && clarifyDown.run.stderr.includes(`/v1/clarify from the smoke device answered 503 '{"error":"policy_unavailable"}', expected 200`), clarifyDown.run.stderr);

  const pagesOnly = cloudRunSmoke(['--pages-only']);
  eq('--pages-only passes', pagesOnly.run.status, 0);
  check('  ... requesting only the pages host, and calling no gcloud', pagesOnly.curls.length > 0 && pagesOnly.curls.every((line) => line.includes(`https://${WEB_HOST}/`)) && pagesOnly.gclouds.length === 0, `${pagesOnly.curls.join(' / ')} | ${pagesOnly.gclouds.join(' / ')}`);

  const assetlinks = '[{"relation":["x"]}]';
  const published = (bytes: string): CloudRunSmokeRun => cloudRunSmoke(['--pages-only', '--site-dir', 'site-build'], { curl: [[`*https://${WEB_HOST}/.well-known/assetlinks.json`, 0, '200|application/json|', bytes]] }, (sandbox) => {
    fs.mkdirSync(path.join(sandbox.repo, 'site-build', '.well-known'), { recursive: true });
    fs.writeFileSync(path.join(sandbox.repo, 'site-build', '.well-known', 'assetlinks.json'), assetlinks);
    return {};
  });
  const same = published(assetlinks);
  check('an association file the site build publishes passes when the pages host serves the same bytes', same.run.status === 0 && same.run.stdout.includes('association assetlinks.json -> 200 application/json, bytes equal the published file'), `${same.run.stdout}\n${same.run.stderr}`);
  const drifted = published('[]');
  check('  ... and fails when the bytes differ', drifted.run.status === 1 && drifted.run.stderr.includes('assetlinks.json answered 200 (application/json); expected 200 application/json with the published bytes'), drifted.run.stderr);
}

function cloudRunStoreTests(): void {
  section('Deploy scripts: cloudrun/deploy.sh store backend and Firestore indexes');
  const wanted = wantedIndexes();
  check('deploy/firestore/indexes.json asks for at least one composite index', wanted.length > 0);
  /** A rollback (--tag) to TAG, whose smoke finds TAG serving. */
  const deployTagged = (sandbox: Sandbox, listed: readonly unknown[], env: Readonly<Record<string, string>> = {}, extra: readonly StubRule[] = []): { run: ScriptRun; calls: string[]; serverEnv: string } => {
    writeOperatorFile(sandbox);
    writeCloudRunRules(sandbox, TAG, { gcloud: extra, gcloudAfter: [['*artifacts docker images describe*', 0, ''], ['*firestore indexes composite list*', 0, JSON.stringify(listed)]] });
    const run = runScript(sandbox, 'cloudrun/deploy.sh', ['--tag', TAG], env);
    return { run, calls: toolLog(sandbox, 'gcloud'), serverEnv: stubFile(sandbox, 'env-vars-file') };
  };
  const creates = (calls: readonly string[]): string[] => calls.filter((line) => line.includes('firestore indexes composite create'));
  const serverDeploy = (calls: readonly string[]): number => indexOfCall(calls, 'run deploy whim-server');

  withSandbox((sandbox) => {
    const { run, calls, serverEnv } = deployTagged(sandbox, []);
    eq('a deploy against a database with no composite indexes succeeds', run.status, 0);
    const created = creates(calls);
    eq('  ... creating each index the file asks for, once', created.length, wanted.length);
    check('  ... with its collection group, scope and fields in order, in the (default) database', wanted.every((index) => created.some((line) => line.includes('--database=(default)') && line.includes(createArgsFor(index)))), created.join(' / '));
    check('  ... before the server deploy', serverDeploy(calls) !== -1 && calls.every((line, i) => !line.includes('firestore indexes composite create') || i < serverDeploy(calls)), calls.join(' / '));
    const mounted = mountedSecrets(calls[serverDeploy(calls)] ?? '');
    eq(
      '  ... mounting the OpenRouter key and the waitlist fingerprint key, each the latest version of its secret',
      mounted,
      { OPENROUTER_API_KEY: 'whim-openrouter-api-key:latest', WHIM_WAITLIST_FINGERPRINT_KEY: 'whim-waitlist-fingerprint-key:latest' },
    );
    eq('  ... and the server, in production as its image runs, loads from its env file and those secrets on the firestore backend', loadServerConfig(productionEnvOf(serverEnv, mounted)).storeBackend, 'firestore');
    const without = (name: string): Record<string, string> => Object.fromEntries(Object.entries(mounted).filter(([key]) => key !== name));
    check('  red: without the mounted fingerprint key that config refuses to load, naming it', configRefuses(productionEnvOf(serverEnv, without('WHIM_WAITLIST_FINGERPRINT_KEY')), 'WHIM_WAITLIST_FINGERPRINT_KEY'));
    check('  red: without the mounted OpenRouter key it refuses too', configRefuses(productionEnvOf(serverEnv, without('OPENROUTER_API_KEY')), 'OPENROUTER_API_KEY'));
  });

  withSandbox((sandbox) => {
    const { run, calls } = deployTagged(sandbox, [], { WHIM_WAITLIST_FINGERPRINT_SECRET: 'other-fingerprint-secret' });
    eq('WHIM_WAITLIST_FINGERPRINT_SECRET names the secret the fingerprint key is mounted from', [run.status, mountedSecrets(calls[serverDeploy(calls)] ?? '').WHIM_WAITLIST_FINGERPRINT_KEY], [0, 'other-fingerprint-secret:latest']);
    const job = calls.find((line) => line.includes('run jobs update whim-purge')) ?? '';
    eq('  ... on the purge job too', mountedSecrets(job).WHIM_WAITLIST_FINGERPRINT_KEY, 'other-fingerprint-secret:latest');
  });

  withSandbox((sandbox) => {
    const { run, calls } = deployTagged(sandbox, [], { WHIM_WAITLIST_FINGERPRINT_SECRET: 'two,secrets' });
    check('a WHIM_WAITLIST_FINGERPRINT_SECRET that is not a secret id is refused, naming it', run.status === 1 && run.stderr.includes('WHIM_WAITLIST_FINGERPRINT_SECRET must be a Secret Manager secret id'), run.stderr);
    eq('  ... before any gcloud call', calls, []);
  });

  withSandbox((sandbox) => {
    const listed = [
      ...wanted.map((index, i) => listedIndex(index, `present${i}`)),
      listedIndex({ collectionGroup: 'reports', queryScope: 'COLLECTION', fields: [{ fieldPath: 'receivedAt', order: 'DESCENDING' }, { fieldPath: 'deviceId', order: 'ASCENDING' }] }, 'other'),
    ];
    const { run, calls } = deployTagged(sandbox, listed);
    eq('a deploy against a database that already has every index succeeds', run.status, 0);
    eq('  ... creating nothing and leaving the extra index alone', calls.filter((line) => /firestore indexes composite (create|delete|update)/.test(line)), []);
    check('  ... and deploys the server', serverDeploy(calls) !== -1, calls.join(' / '));
  });

  withSandbox((sandbox) => {
    const reversed = wanted.map((index) => ({ ...index, fields: index.fields.map((field) => ({ ...field, order: field.order === 'ASCENDING' ? 'DESCENDING' : 'ASCENDING' })) }));
    const { run, calls } = deployTagged(sandbox, reversed.map((index, i) => listedIndex(index, `reversed${i}`)));
    eq('an index on the same fields in the other order does not count as present', creates(calls).length, wanted.length);
    eq('  ... and the deploy succeeds', run.status, 0);
  });

  withSandbox((sandbox) => {
    fs.writeFileSync(path.join(sandbox.repo, 'deploy/firestore/indexes.json'), '{ "indexes": [], "fieldOverrides": [] }\n');
    const { run, calls } = deployTagged(sandbox, []);
    eq('an index file with no composite indexes deploys the server', run.status, 0);
    eq('  ... creating nothing', creates(calls), []);
  });

  withSandbox((sandbox) => {
    const { run, calls } = deployTagged(sandbox, [], {}, [['*firestore indexes composite create*', 1, 'ERROR: (gcloud.firestore.indexes.composite.create) PERMISSION_DENIED\n']]);
    check('a failed index create stops the deploy, naming the step', run.status === 1 && run.stderr.includes('creating a Firestore index failed'), run.stderr);
    eq('  ... before the server deploy', serverDeploy(calls), -1);
  });

  const listedIn = (state: string): unknown[] => wanted.map((index, i) => ({ ...(listedIndex(index, `s${i}`) as object), state }));
  const readyListing = JSON.stringify(wanted.map((index, i) => listedIndex(index, `r${i}`)));
  const withSleepStub = (sandbox: Sandbox, afterSleep?: readonly StubRule[]): void => {
    fs.writeFileSync(path.join(sandbox.bin, 'sleep'), SLEEP_STUB_SCRIPT, { mode: 0o755 });
    if (!afterSleep) return;
    const lines = afterSleep.map(([pattern, code, output = '', body = '']) => [pattern, String(code), output, body].join(RULE_SEPARATOR));
    fs.writeFileSync(path.join(sandbox.stubs, 'gcloud.after-sleep.rules'), `${lines.join('\n')}\n`);
  };

  withSandbox((sandbox) => {
    withSleepStub(sandbox, [...cloudRunServing({ commit: TAG }), ['*artifacts docker images describe*', 0, ''], ['*firestore indexes composite list*', 0, readyListing], PURGE_JOB_PRESENT]);
    const { run, calls } = deployTagged(sandbox, listedIn('CREATING'));
    eq('a deploy that finds its indexes still building succeeds once they are READY', run.status, 0);
    check('  ... saying it waits for them, by name', wanted.every((index) => run.stdout.includes(`waiting for ${index.collectionGroup} (`)), run.stdout);
    eq('  ... listing them again after one wait', [toolLog(sandbox, 'sleep').length, calls.filter((line) => line.includes('firestore indexes composite list')).length], [1, 2]);
    eq('  ... creating none of them', creates(calls), []);
    check('  ... and deploys the server after', serverDeploy(calls) > calls.map((line) => line.includes('firestore indexes composite list')).lastIndexOf(true), calls.join(' / '));
  });

  withSandbox((sandbox) => {
    withSleepStub(sandbox);
    const { run, calls } = deployTagged(sandbox, listedIn('CREATING'));
    check('an index that stays CREATING stops the deploy after the bounded wait, naming it', run.status === 1 && run.stderr.includes(`Firestore index ${wanted[0]!.collectionGroup} (`) && run.stderr.includes('still building after 20 minutes'), run.stderr);
    eq('  ... after 60 waits', toolLog(sandbox, 'sleep').length, 60);
    eq('  ... before the server deploy, creating nothing', [serverDeploy(calls), creates(calls)], [-1, []]);
  });

  withSandbox((sandbox) => {
    withSleepStub(sandbox);
    const { run, calls } = deployTagged(sandbox, listedIn('NEEDS_REPAIR'));
    check('an index in NEEDS_REPAIR stops the deploy, naming it and its state', run.status === 1 && run.stderr.includes(`Firestore index ${wanted[0]!.collectionGroup} (`) && run.stderr.includes('is NEEDS_REPAIR'), run.stderr);
    eq('  ... at once, before the server deploy, creating nothing', [toolLog(sandbox, 'sleep').length, serverDeploy(calls), creates(calls)], [0, -1, []]);
  });

  const purgeJobDeploy = (calls: readonly string[]): number => indexOfCall(calls, 'run jobs deploy whim-purge');
  const serviceAccount = 'whim-run@anycognition-whim.iam.gserviceaccount.com';
  const alertDisplay = String((JSON.parse(readRepoFile('deploy/monitoring/policy-purge-failed.json')) as { displayName: string }).displayName);
  const provisioned = provisionAgainst(NOTHING_PROVISIONED);
  /** Monitoring with nothing in place yet, and as provision.sh left it. */
  const monitoringNone = NOTHING_PROVISIONED.filter(isMonitoringRule);
  const monitoringProvisioned = stateAfter(provisioned).filter(isMonitoringRule);
  /** A plain (untagged) deploy: the server image for the sandbox's HEAD, which exists, then the site,
   *  its smoke finding HEAD serving. Monitoring is as `monitoring` says (nothing in place by default). */
  const deployFull = (sandbox: Sandbox, extra: readonly StubRule[] = [], monitoring: readonly StubRule[] = monitoringNone, operator: Readonly<Record<string, string>> = { WHIM_ALERT_EMAIL: PROVISION_VALUES.WHIM_ALERT_EMAIL }): { run: ScriptRun; calls: string[] } => {
    writeOperatorFile(sandbox, operator);
    writeCloudRunRules(sandbox, headOf(sandbox), { gcloud: extra, gcloudAfter: [...monitoring, ['*artifacts docker images describe*', 0, ''], ['*firestore indexes composite list*', 0, '[]']] });
    return { run: runScript(sandbox, 'cloudrun/deploy.sh', []), calls: toolLog(sandbox, 'gcloud') };
  };
  const provisionedAlert = provisioned.files.get('policy-purge-failed.json');
  const renderedPurgeAlert = (sandbox: Sandbox): Record<string, unknown> | undefined => {
    const captured = path.join(sandbox.stubs, 'from-file');
    const name = fs.existsSync(captured) ? fs.readdirSync(captured).find((file) => file.endsWith('-policy-purge-failed.json')) : undefined;
    return name ? (JSON.parse(fs.readFileSync(path.join(captured, name), 'utf8')) as Record<string, unknown>) : undefined;
  };
  withSandbox((sandbox) => {
    const { run, calls } = deployFull(sandbox, [['*scheduler jobs describe*', 1, '']]);
    eq('a firestore deploy succeeds with the purge job', run.status, 0);
    const job = calls[purgeJobDeploy(calls)] ?? '';
    const server = calls[serverDeploy(calls)] ?? '';
    check('  ... deploying the purge job after the server, in its region', serverDeploy(calls) !== -1 && purgeJobDeploy(calls) > serverDeploy(calls) && job.includes('--region us-east4'), calls.join(' / '));
    const flagValue = (line: string, flag: string): string => new RegExp(`${flag} (\\S+)`).exec(line)?.[1] ?? '';
    check('  ... from the server\'s image, environment, secret and service account', ['--image', '--env-vars-file', '--set-secrets', '--service-account'].every((flag) => flagValue(job, flag) !== '' && flagValue(job, flag) === flagValue(server, flag)), `${job} / ${server}`);
    const script = /--args=\S*?(server\/[\w-]+\.mjs),purge/.exec(job)?.[1];
    const buildSource = readRepoFile('server/build.mjs');
    check('  ... running `purge` through the operator command the image ships', job.includes('--command node') && script === 'server/whim-admin.mjs' && buildSource.includes("bundleServerEntry({ entry: 'server/src/admin/main.ts', outfile: path.join(target, 'server', 'whim-admin.mjs') })"), job);
    const binding = calls.find((line) => line.includes('run jobs add-iam-policy-binding whim-purge')) ?? '';
    check('  ... granting the service account run.invoker on the job', binding.includes(`--member serviceAccount:${serviceAccount}`) && binding.includes('--role roles/run.invoker') && binding.includes('--region us-east4'), binding);
    const create = calls.findIndex((line) => line.includes('scheduler jobs create http whim-purge-hourly'));
    const schedule = calls[create] ?? '';
    check('  ... then creating the hourly schedule that runs the job as that account', create > calls.indexOf(binding) && schedule.includes('--schedule 0 * * * *') && schedule.includes('--location us-east4') && schedule.includes('--uri https://run.googleapis.com/v2/projects/anycognition-whim/locations/us-east4/jobs/whim-purge:run') && schedule.includes('--http-method POST') && schedule.includes(`--oauth-service-account-email ${serviceAccount}`), schedule);
    eq('  ... and updating none', calls.filter((line) => line.includes('scheduler jobs update')), []);
    const alertCreate = indexOfCall(calls, 'monitoring policies create --policy-from-file=');
    check('  ... then creating the purge-failure alert policy', alertCreate > create, calls.join(' / '));
    const alert = renderedPurgeAlert(sandbox) as { notificationChannels?: unknown; conditions?: Array<{ conditionMatchedLog?: { filter?: string } }> } | undefined;
    eq('  ... emailing the alert channel', alert?.notificationChannels, [CHANNEL_NAME]);
    const filter = alert?.conditions?.[0]?.conditionMatchedLog?.filter ?? '';
    check('  ... on an error the whim-purge Cloud Run Job logs', filter.includes('resource.type="cloud_run_job"') && filter.includes('resource.labels.job_name="whim-purge"') && filter.includes('severity>=ERROR'), filter);
    eq('  ... rendered exactly as provision.sh renders it, so provision.sh finds it unchanged', alert, provisionedAlert);
  });

  const monitoringChanges = (calls: readonly string[]): string[] => calls.filter((line) => / (?:monitoring (?:channels|uptime|policies)|logging metrics) (?:create|update|delete) /.test(line));
  const policyFiles = fs.readdirSync(path.join(ROOT, 'deploy', 'monitoring')).filter((name) => /^policy-.*\.json$/.test(name));
  withSandbox((sandbox) => {
    const { run, calls } = deployFull(sandbox);
    eq('a plain deploy to a project with no monitoring yet succeeds', run.status, 0);
    const created = (pattern: RegExp): number => calls.filter((line) => pattern.test(line)).length;
    eq(
      '  ... creating the alert channel, the uptime check, the log metric and every committed policy-*.json',
      [created(/ beta monitoring channels create /), created(/ monitoring uptime create /), created(/ logging metrics create /), created(/ monitoring policies create /)],
      [1, 1, 1, policyFiles.length],
    );
    const capturedDir = path.join(sandbox.stubs, 'from-file');
    const captured = fs.existsSync(capturedDir) ? fs.readdirSync(capturedDir) : [];
    check('  ... applying each policy file, none left out', policyFiles.every((name) => captured.some((file) => file.endsWith(`-${name}`))), captured.join(', '));
    const channel = captured.find((name) => name.endsWith('-channel-email.json')) ?? '';
    eq('  ... the channel emailing WHIM_ALERT_EMAIL', channel ? (JSON.parse(stubFile(sandbox, `from-file/${channel}`)) as { labels: Record<string, string> }).labels.email_address : '', PROVISION_VALUES.WHIM_ALERT_EMAIL);
  });

  withSandbox((sandbox) => {
    const { run, calls } = deployFull(sandbox, [], monitoringProvisioned);
    eq('a plain deploy against the monitoring provision.sh left succeeds', run.status, 0);
    eq('  ... creating or updating none of it', monitoringChanges(calls), []);
    check('  ... and saying every policy is unchanged', (run.stdout.match(/^unchanged alert policy /gm) ?? []).length === policyFiles.length, run.stdout);
  });

  withSandbox((sandbox) => {
    const outdated = monitoringProvisioned.map((rule): StubRule => (rule[0] === '*monitoring policies list*' ? [rule[0], rule[1], (rule[2] ?? '').split('\\n').map((row) => (row.startsWith(`${alertDisplay}\\t`) ? row.replace(/[0-9a-f]{40}$/, '0'.repeat(40)) : row)).join('\\n')] : rule));
    const { run, calls } = deployFull(sandbox, [], outdated);
    eq('a plain deploy with an outdated purge-failure alert succeeds', run.status, 0);
    const changes = monitoringChanges(calls);
    check('  ... updating that one policy in place from the rendered file, and nothing else', changes.length === 1 && / monitoring policies update projects\/anycognition-whim\/alertPolicies\/\d+ --policy-from-file=/.test(changes[0]!), changes.join(' / '));
    eq('  ... to the definition provision.sh renders', renderedPurgeAlert(sandbox), provisionedAlert);
  });

  withSandbox((sandbox) => {
    const policyPath = path.join(sandbox.repo, 'deploy', 'monitoring', 'policy-purge-failed.json');
    fs.writeFileSync(policyPath, fs.readFileSync(policyPath, 'utf8').replace('"{{SPEC}}"', '"{{SPEC}}-{{REGION}}"'));
    commitAndPush(sandbox, 'unfilled placeholder');
    const { run, calls } = deployFull(sandbox);
    check('a purge-failure alert with a placeholder no value fills fails the deploy, naming the file', run.status === 1 && run.stderr.includes('policy-purge-failed.json: a {{placeholder}} is left unfilled'), run.stderr);
    eq('  ... changing no monitoring at all', monitoringChanges(calls), []);
  });

  withSandbox((sandbox) => {
    const { run, calls } = deployFull(sandbox, [], monitoringNone, {});
    check('a plain firestore deploy without WHIM_ALERT_EMAIL is refused, naming it', run.status === 1 && run.stderr.includes('missing required value WHIM_ALERT_EMAIL'), run.stderr);
    eq('  ... before any gcloud call', calls, []);
  });

  withSandbox((sandbox) => {
    const { run, calls, serverEnv } = deployTagged(sandbox, []);
    eq('a firestore rollback (--tag) deploys the server', [run.status, serverDeploy(calls) !== -1], [0, true]);
    const jobCalls = calls.filter((line) => / run jobs (?!describe)/.test(line));
    const update = jobCalls[0] ?? '';
    check(
      '  ... and points the existing purge job at the same environment and secret, leaving its image',
      jobCalls.length === 1 && update.includes('run jobs update whim-purge --region us-east4') && update.includes('--env-vars-file ') && update.includes('--set-secrets OPENROUTER_API_KEY=') && !update.includes('--image'),
      calls.join(' / '),
    );
    const envFileOf = (line: string): string => /--env-vars-file (\S+)/.exec(line)?.[1] ?? 'none';
    check(
      "  ... the server's own env file, so a keep period deployed with --tag reaches the job",
      envFileOf(update) === envFileOf(calls[serverDeploy(calls)] ?? '') && envVarsFileValues(serverEnv).WHIM_STORE_BACKEND === 'firestore',
      `${update} / ${calls[serverDeploy(calls)] ?? ''}`,
    );
    eq('  ... changing no schedule and applying no monitoring', calls.filter((line) => / scheduler jobs (?!describe)|monitoring|logging metrics/.test(line)), []);
  });

  withSandbox((sandbox) => {
    const { run, calls } = deployTagged(sandbox, [], {}, [['*run jobs describe*', 1, 'ERROR: (gcloud.run.jobs.describe) Cannot find job [whim-purge].\n']]);
    eq('a firestore rollback (--tag) with no purge job still deploys the server', serverDeploy(calls) !== -1, true);
    eq('  ... creating no job (the tagged image may lack `whim-admin purge`)', calls.filter((line) => / run jobs (?!describe)/.test(line)), []);
    check('  ... warning loudly that retention is not enforced and a plain deploy creates the job', run.stderr.includes('WARNING: no Cloud Run job whim-purge exists') && run.stderr.includes('retention is NOT enforced') && run.stderr.includes('plain deploy'), run.stderr);
    check('  ... and exits 1, its smoke failing on the missing job', run.status === 1 && run.stderr.includes('FAIL  cloud run job whim-purge') && run.stderr.includes('1 smoke check(s) failed'), run.stderr);
  });

  withSandbox((sandbox) => {
    const notFound = "ERROR: (gcloud.run.jobs.describe) NOT_FOUND: Resource 'whim-purge' of kind 'JOB' in region 'us-east4' in project 'anycognition-whim' does not exist.\n";
    const { run, calls } = deployTagged(sandbox, [], {}, [['*run jobs describe*', 1, notFound]]);
    eq('a firestore rollback (--tag) whose job lookup answers NOT_FOUND counts as no purge job, its smoke failing on it', [run.status, calls.filter((line) => / run jobs (?!describe)/.test(line)), run.stderr.includes('FAIL  cloud run job whim-purge')], [1, [], true]);
    check('  ... and warns that retention is not enforced', run.stderr.includes('WARNING: no Cloud Run job whim-purge exists'), run.stderr);
  });

  withSandbox((sandbox) => {
    const otherNotFound = 'ERROR: (gcloud.run.jobs.describe) NOT_FOUND: project [anycognition-whim] not found\n';
    const { run, calls } = deployTagged(sandbox, [], {}, [['*run jobs describe*', 1, otherNotFound]]);
    check(
      'a firestore rollback (--tag) whose job lookup answers NOT_FOUND about another resource stops, naming the error',
      run.status === 1 && run.stderr.includes('looking up the purge job whim-purge failed') && run.stderr.includes('project [anycognition-whim] not found'),
      run.stderr,
    );
    check('  ... without claiming the job does not exist', !run.stderr.includes('WARNING: no Cloud Run job'), run.stderr);
    eq('  ... touching the job no further', calls.filter((line) => / run jobs (?!describe)/.test(line)), []);
  });

  withSandbox((sandbox) => {
    const denied ="ERROR: (gcloud.run.jobs.describe) PERMISSION_DENIED: Permission 'run.jobs.get' denied on resource 'whim-purge'\n";
    const { run, calls } = deployTagged(sandbox, [], {}, [['*run jobs describe*', 1, denied]]);
    check(
      'a firestore rollback (--tag) whose job lookup fails otherwise stops, naming the lookup and its error',
      run.status === 1 && run.stderr.includes('looking up the purge job whim-purge failed') && run.stderr.includes('PERMISSION_DENIED') && run.stderr.includes('The server is deployed'),
      run.stderr,
    );
    check('  ... without claiming the job does not exist', !run.stderr.includes('WARNING: no Cloud Run job'), run.stderr);
    eq('  ... after the server deploy, touching the job no further', [serverDeploy(calls) !== -1, calls.filter((line) => / run jobs (?!describe)/.test(line))], [true, []]);
  });

  withSandbox((sandbox) => {
    const { run, calls } = deployFull(sandbox, [['*scheduler jobs describe*', 0, 'name: whim-purge-hourly\\n']]);
    eq('a redeploy with the schedule in place succeeds', run.status, 0);
    const update = calls.find((line) => line.includes('scheduler jobs update http whim-purge-hourly')) ?? '';
    check('  ... updating the schedule in place', update.includes('--schedule 0 * * * *') && update.includes('jobs/whim-purge:run'), update);
    eq('  ... creating no second one', calls.filter((line) => line.includes('scheduler jobs create')), []);
  });

  withSandbox((sandbox) => {
    const { run, calls } = deployFull(sandbox, [['*run jobs deploy*', 1, 'ERROR: (gcloud.run.jobs.deploy) PERMISSION_DENIED\n']]);
    check('a failed purge job deploy fails the deploy, naming the job and that the server is deployed', run.status === 1 && run.stderr.includes('deploying the purge job failed. The server is deployed'), run.stderr);
    eq('  ... touching no schedule', calls.filter((line) => line.includes('scheduler')), []);
  });

  withSandbox((sandbox) => {
    const { run, calls, serverEnv } = deployTagged(sandbox, [], { WHIM_STORE_BACKEND: 'sqlite' });
    eq('WHIM_STORE_BACKEND=sqlite deploys the server (the rollback)', run.status, 0);
    eq('  ... with the sqlite backend in its env file', loadServerConfig(envVarsFileValues(serverEnv)).storeBackend, 'sqlite');
    eq('  ... and no Firestore, purge job, Scheduler or Monitoring call', calls.filter((line) => /firestore|run jobs|scheduler|services enable|monitoring/.test(line)), []);
  });

  withSandbox((sandbox) => {
    const { run, calls } = deployTagged(sandbox, [], { WHIM_STORE_BACKEND: 'postgres' });
    check('an unknown WHIM_STORE_BACKEND is refused, naming it', run.status === 1 && run.stderr.includes('WHIM_STORE_BACKEND must be firestore or sqlite, got postgres'), run.stderr);
    eq('  ... before any gcloud call', calls, []);
  });
}

/** Every limit, credit amount, price cap and silence limit an operator can change for a launch day,
 *  each away from its default and unlike the others, so a value under the wrong name shows. */
const LAUNCH_DAY_VALUES = {
  WHIM_LIMIT_GENERATIONS_PER_DEVICE_DAY: '20',
  WHIM_LIMIT_GENERATIONS_PER_DAY: '1000',
  WHIM_LIMIT_CLARIFY_PER_DEVICE_DAY: '61',
  WHIM_LIMIT_REWRITE_PER_DEVICE_DAY: '62',
  WHIM_LIMIT_UNARY_PER_DAY: '5000',
  WHIM_MIN_CREDIT_USD: '0.25',
  WHIM_MIN_BALANCE_USD: '2',
  WHIM_LOW_BALANCE_ALERT_USD: '25',
  WHIM_MAX_PRICE_SHORT: '0.2/0.6',
  WHIM_MAX_PRICE_CODE: 'off',
  WHIM_FIRST_OUTPUT_SHORT_MS: '11000',
  WHIM_OUTPUT_GAP_SHORT_MS: '12000',
  WHIM_FIRST_OUTPUT_CODE_MS: '31000',
  WHIM_OUTPUT_GAP_CODE_MS: '32000',
};

function cloudRunDeploySmokeTests(): void {
  section('Deploy scripts: cloudrun/deploy.sh ends every mode with the Cloud Run smoke');
  const monitoringNone = NOTHING_PROVISIONED.filter(isMonitoringRule);
  const serverImage: readonly StubRule[] = [['*artifacts docker images describe*', 0, ''], ['*firestore indexes composite list*', 0, '[]']];
  const siteBuilds = (sandbox: Sandbox): number => toolLog(sandbox, 'node').filter((line) => line.startsWith('server/site.mjs build')).length;
  const apiRequests = (sandbox: Sandbox): string[] => toolLog(sandbox, 'curl').filter((line) => line.includes(`https://${API_HOST}/`));
  const liveClarifies = (sandbox: Sandbox): string[] => toolLog(sandbox, 'curl').filter((line) => line.includes(SMOKE_DEVICE_ID));
  const rollbackTo = (commit: string): string => `deploy/cloudrun/deploy.sh --tag ${commit}`;
  const siteRollback = `gcloud --project anycognition-whim run deploy whim-site --region us-east4 --image ${PREVIOUS_SITE_IMAGE}`;

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox, { WHIM_ALERT_EMAIL: PROVISION_VALUES.WHIM_ALERT_EMAIL, WHIM_POLICY_ATTEMPT_TIMEOUT_MS: '6000', WHIM_LIMIT_POLICY_CHECKS_PER_DEVICE_DAY: '13', WHIM_LIMIT_POLICY_CHECKS_PER_DAY: '300', ...LAUNCH_DAY_VALUES, WHIM_PROVIDER_BREAKER_FAILURES: '0', WHIM_PROVIDER_BREAKER_WINDOW_MS: '90000', WHIM_PROVIDER_BREAKER_COOLDOWN_MS: '30000' });
    const head = headOf(sandbox);
    writeCloudRunRules(sandbox, head, { gcloudAfter: [...monitoringNone, ...serverImage] });
    const run = runScript(sandbox, 'cloudrun/deploy.sh', []);
    eq('a plain deploy runs the full smoke and succeeds', [run.status, run.stdout.includes('cloudrun/smoke.sh: all checks passed'), run.stdout.trimEnd().endsWith('cloudrun/deploy.sh: done')], [0, true, true]);
    check('  ... the smoke holding /health and the serving revision to HEAD', run.stdout.includes(`${SERVING_REVISION} takes all traffic at ${head}`) && run.stdout.includes(`"commit":"${head}"`), run.stdout);
    eq('  ... sending its one live clarify', liveClarifies(sandbox).map((line) => loggedRequest(line).path), ['/v1/clarify']);
    eq('  ... comparing the association files with the site this deploy built, building no second one', siteBuilds(sandbox), 1);
    const serverDeploy = toolLog(sandbox, 'gcloud').find((line) => line.includes('run deploy whim-server')) ?? '';
    check('  ... the server deployed with request-based billing (CPU only during requests)', / --cpu-throttling(?: |$)/.test(serverDeploy) && !serverDeploy.includes('--no-cpu-throttling'), serverDeploy);
    check('  ... scaling to zero and to one instance at most, the bounds its smoke holds the revision to', serverDeploy.includes(' --min-instances 0 --max-instances 1 '), serverDeploy);
    const siteDeploy = toolLog(sandbox, 'gcloud').find((line) => line.includes('run deploy whim-site')) ?? '';
    check('  ... and the pages site to one instance at most', siteDeploy.includes(' --min-instances 0 --max-instances 1 '), siteDeploy);
    const served = loadServerConfig(productionEnvOf(stubFile(sandbox, 'env-vars-file'), mountedSecrets(serverDeploy)));
    eq(
      "  ... and the operator's content-policy attempt timeout and policy-check limits forwarded, as the server reads them",
      [served.policyAttemptTimeoutMs, served.limitPolicyChecksPerDeviceDay, served.limitPolicyChecksPerDay],
      [6000, 13, 300],
    );
    eq("  ... the operator's daily limits, credit amounts, price caps and silence limits, so a launch day is a deploy and no code edit", {
      generations: [served.limitGenerationsPerDeviceDay, served.limitGenerationsPerDay],
      unary: [served.limitClarifyPerDeviceDay, served.limitRewritePerDeviceDay, served.limitUnaryPerDay],
      credit: [served.minCreditUsd, served.minBalanceUsd, served.lowBalanceAlertUsd],
      prices: [served.maxPriceShort, served.maxPriceCode],
      silence: [served.silenceShort, served.silenceCode],
    }, {
      generations: [20, 1000],
      unary: [61, 62, 5000],
      credit: [0.25, 2, 25],
      prices: [{ prompt: 0.2, completion: 0.6 }, undefined],
      silence: [{ firstOutputMs: 11_000, outputGapMs: 12_000 }, { firstOutputMs: 31_000, outputGapMs: 32_000 }],
    });
    eq(
      "  ... and the operator's provider breaker settings, WHIM_PROVIDER_BREAKER_FAILURES=0 reaching Cloud Run as the breaker-off lever",
      [served.providerBreakerFailures, served.providerBreakerWindowMs, served.providerBreakerCooldownMs],
      [0, 90_000, 30_000],
    );
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    writeCloudRunRules(sandbox, TAG, { gcloudAfter: serverImage });
    const run = runScript(sandbox, 'cloudrun/deploy.sh', ['--tag', TAG]);
    eq('a rollback (--tag) runs the full smoke and succeeds', [run.status, run.stdout.includes(`${SERVING_REVISION} takes all traffic at ${TAG}`), run.stdout.trimEnd().endsWith('cloudrun/deploy.sh: done')], [0, true, true]);
    eq('  ... its live clarify included (a rollback is when a working generation path matters most)', liveClarifies(sandbox).map((line) => loggedRequest(line).path), ['/v1/clarify']);
    eq('  ... building the site from the checkout to compare the association files with', siteBuilds(sandbox), 1);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    writeCloudRunRules(sandbox, headOf(sandbox));
    const run = runScript(sandbox, 'cloudrun/deploy.sh', ['--site-only']);
    eq('a site-only deploy runs the pages smoke and succeeds', [run.status, run.stdout.includes('cloudrun/smoke.sh: all checks passed'), run.stdout.trimEnd().endsWith('cloudrun/deploy.sh: done')], [0, true, true]);
    eq('  ... requesting nothing from the API host', apiRequests(sandbox), []);
    check('  ... and checking the pages', toolLog(sandbox, 'curl').some((line) => line.endsWith(`https://${WEB_HOST}/privacy`)), toolLog(sandbox, 'curl').join(' / '));
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox, { WHIM_ALERT_EMAIL: PROVISION_VALUES.WHIM_ALERT_EMAIL });
    const head = headOf(sandbox);
    writeCloudRunRules(sandbox, head, { gcloudAfter: [...monitoringNone, ...serverImage], curl: [healthRule(withCommit(DEFAULT_HEALTH, PREVIOUS_COMMIT))] });
    const run = runScript(sandbox, 'cloudrun/deploy.sh', []);
    check('a plain deploy whose /health still reports the previous commit fails, naming both commits', run.status === 1 && run.stderr.includes(`commit is ${PREVIOUS_COMMIT}, but this deploy rolled out ${head}`), run.stderr);
    check('  ... printing the rollback to the commit the replaced revision ran, and the site\'s', run.stderr.includes(rollbackTo(PREVIOUS_COMMIT)) && run.stderr.includes(siteRollback), run.stderr);
    check('  ... and never printing done', !run.stdout.includes('cloudrun/deploy.sh: done'), run.stdout);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    writeCloudRunRules(sandbox, TAG, { gcloudAfter: serverImage, curl: [[`*https://${API_HOST}/v1/clarify`, 0, '503|application/json|', '{"error":"policy_unavailable"}']] });
    const run = runScript(sandbox, 'cloudrun/deploy.sh', ['--tag', TAG]);
    check('a rollback (--tag) whose live clarify fails exits 1, printing the rollback to the revision it replaced', run.status === 1 && run.stderr.includes(rollbackTo(PREVIOUS_COMMIT)), run.stderr);
    check('  ... and no site rollback (it deployed no site)', !run.stderr.includes('run deploy whim-site'), run.stderr);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    writeCloudRunRules(sandbox, headOf(sandbox), { curl: [[`*https://${WEB_HOST}/privacy`, 0, `404|${HTML}|`, '<html>']] });
    const run = runScript(sandbox, 'cloudrun/deploy.sh', ['--site-only']);
    check('a site-only deploy whose pages smoke fails exits 1, printing the site rollback only', run.status === 1 && run.stderr.includes(siteRollback) && !run.stderr.includes('deploy/cloudrun/deploy.sh --tag'), run.stderr);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox, { WHIM_ALERT_EMAIL: PROVISION_VALUES.WHIM_ALERT_EMAIL });
    const head = headOf(sandbox);
    writeCloudRunRules(sandbox, head, {
      gcloud: [['*run services describe whim-server *latestReadyRevisionName*', 1, 'ERROR: (gcloud.run.services.describe) Cannot find service [whim-server]\\n']],
      gcloudAfter: [...monitoringNone, ...serverImage],
      curl: [healthRule(withCommit(DEFAULT_HEALTH, PREVIOUS_COMMIT))],
    });
    const run = runScript(sandbox, 'cloudrun/deploy.sh', []);
    check('a first deploy whose smoke fails says there is no earlier server revision to roll back to', run.status === 1 && run.stderr.includes('no earlier whim-server revision') && !run.stderr.includes('deploy/cloudrun/deploy.sh --tag'), run.stderr);
  });
}

function deployFullTests(health: HealthBodies): void {
  section('Deploy scripts: deploy.sh full deploy and rollback');
  withSandbox((sandbox) => {
    writeOperatorFile(sandbox, {
      WHIM_MIN_BUILD_ANDROID: '382000',
      WHIM_USAGE_IDLE_DAYS: '180',
      WHIM_BETA_LIMIT_PER_CLIENT_HOUR: '200',
      WHIM_BETA_LIMIT_PER_DAY: '5000',
      WHIM_PROVIDER_QUANTIZATIONS: 'fp8,bf16',
      WHIM_QUEUE_MAX: '0',
      WHIM_QUEUE_MAX_WAIT_MS: '60000',
      WHIM_PROVIDER_BREAKER_FAILURES: '0',
      WHIM_PROVIDER_BREAKER_WINDOW_MS: '90000',
      WHIM_PROVIDER_BREAKER_COOLDOWN_MS: '30000',
    });
    fullDeployRules(sandbox, true);
    writeRules(sandbox, 'curl', [healthRule(withCommit(health.androidRaised, headOf(sandbox))), ...API_UP, ...PAGES_UP]);
    const run = runScript(sandbox, 'deploy.sh', []);
    const config = stubFile(sandbox, 'upload/config.env');
    eq('a full deploy with a raised Android minimum succeeds, its smoke confirming the value on /health', run.status, 0);
    check('  ... carrying WHIM_MIN_BUILD_ANDROID to config.env and leaving the unset iOS minimum out', config.includes('WHIM_MIN_BUILD_ANDROID=382000\n') && !config.includes('WHIM_MIN_BUILD_IOS'), config);
    check('  ... and carrying the operator\'s WHIM_USAGE_IDLE_DAYS, which passed the keep-period preflight', config.includes('WHIM_USAGE_IDLE_DAYS=180\n'), config);
    check('  ... and the operator\'s beta signup limits', config.includes('WHIM_BETA_LIMIT_PER_CLIENT_HOUR=200\n') && config.includes('WHIM_BETA_LIMIT_PER_DAY=5000\n'), config);
    const served = loadServerConfig(Object.fromEntries(envEntries(config)));
    eq('  ... which the server reads as its limits', [served.betaLimitPerClientHour, served.betaLimitPerDay], [200, 5000]);
    eq(
      '  ... and the operator\'s quantizations and line, WHIM_QUEUE_MAX=0 kept as the no-line lever',
      [served.providerQuantizations, served.queueMax, served.queueMaxWaitMs],
      [['fp8', 'bf16'], 0, 60_000],
    );
    eq(
      '  ... and the operator\'s provider breaker settings, WHIM_PROVIDER_BREAKER_FAILURES=0 kept as the breaker-off lever',
      [served.providerBreakerFailures, served.providerBreakerWindowMs, served.providerBreakerCooldownMs],
      [0, 90_000, 30_000],
    );
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox, {
      WHIM_PLAN_REASONING: 'low',
      WHIM_REPAIR_MODEL: 'vendor/repair-1',
      WHIM_REPAIR_REASONING: 'off',
    });
    fullDeployRules(sandbox, false);
    writeRules(sandbox, 'curl', [healthRule(withCommit(health.defaults, headOf(sandbox))), ...API_UP, ...PAGES_UP]);
    fs.writeFileSync(path.join(sandbox.stubs, 'machine-type'), 'e2-standard-8');
    const run = runScript(sandbox, 'deploy.sh', []);
    const calls = toolLog(sandbox, 'gcloud');
    const head = headOf(sandbox);
    eq('a full deploy on an e2-standard-8 VM succeeds', run.status, 0);
    check('  ... reading the key before Cloud Build builds HEAD', indexOfCall(calls, 'secrets versions access') !== -1 && indexOfCall(calls, 'secrets versions access') < indexOfCall(calls, `builds submit`) && calls.some((line) => line.includes(`COMMIT_SHA=${head}`)), calls.join(' / '));
    eq('  ... writing the event profile\'s server limits, the model ids and the pages origin to config.env', stubFile(sandbox, 'upload/config.env').split('\n').filter((line) => line !== ''), [
      'WHIM_MAX_CONCURRENT_GENERATIONS=15',
      'WHIM_SYNTHRUN_CONCURRENCY=6',
      'WHIM_MAX_CONCURRENT_UNARY=32',
      'WHIM_ENGINEER_MODEL=vendor/engineer-1',
      'WHIM_REWRITE_MODEL=vendor/rewrite-1',
      `WHIM_WEB_ORIGIN=https://${WEB_HOST}`,
      'WHIM_REPAIR_MODEL=vendor/repair-1',
      'WHIM_PLAN_REASONING=low',
      'WHIM_REPAIR_REASONING=off',
    ]);
    check('  ... omitting an unset role override from config.env', !stubFile(sandbox, 'upload/config.env').includes('WHIM_SUMMARY_MODEL='));
    check('  ... and unset beta signup limits, so the server keeps its defaults', !stubFile(sandbox, 'upload/config.env').includes('WHIM_BETA_LIMIT_'));
    const eventProfile = Object.fromEntries(envEntries(fs.readFileSync(path.join(ROOT, 'deploy', 'profiles', 'event.env'), 'utf8')));
    eq('  ... and the image, hosts and event container sizes to the compose .env', stubFile(sandbox, 'upload/compose.env').split('\n').filter((line) => line !== ''), [
      `WHIM_IMAGE=northamerica-northeast1-docker.pkg.dev/anycognition-whim/whim/server:${head}`,
      `WHIM_API_HOST=${API_HOST}`,
      `WHIM_WEB_HOST=${WEB_HOST}`,
      'WHIM_PROFILE=event',
      `WHIM_SERVER_MEM_LIMIT=${eventProfile.WHIM_SERVER_MEM_LIMIT}`,
      `WHIM_SERVER_SHM_SIZE=${eventProfile.WHIM_SERVER_SHM_SIZE}`,
    ]);
    eq('  ... piping the key to /etc/whim/server.env over stdin', stubFile(sandbox, 'server-env-stdin'), `OPENROUTER_API_KEY=${FAKE_KEY}\n`);
    check('  ... never printing it, passing it as an argument or uploading it', ![run.stdout, run.stderr, ...calls, stubFile(sandbox, 'upload/config.env'), stubFile(sandbox, 'upload/compose.env')].some((text) => text.includes(FAKE_KEY)));
    check('  ... restarting through compose and running the full smoke', calls.some((line) => line.includes('up -d --wait')) && toolLog(sandbox, 'curl').some((line) => line.includes(`${API_HOST}/healthz/sse`)));
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    fullDeployRules(sandbox, true);
    writeRules(sandbox, 'curl', [healthRule(withCommit(health.defaults, TAG)), ...API_UP, ...PAGES_UP]);
    const run = runScript(sandbox, 'deploy.sh', ['--tag', TAG]);
    const calls = toolLog(sandbox, 'gcloud');
    const ssh = calls.filter((line) => line.includes('compute ssh'));
    eq('a rollback to a pushed tag succeeds, its smoke finding that tag\'s commit on /health', run.status, 0);
    check('  ... without building', indexOfCall(calls, 'builds submit') === -1, calls.join(' / '));
    check('  ... deploying that tag with the standard profile', stubFile(sandbox, 'upload/compose.env').includes(`server:${TAG}\n`) && stubFile(sandbox, 'upload/compose.env').includes('WHIM_PROFILE=standard') && stubFile(sandbox, 'upload/config.env') === `WHIM_ENGINEER_MODEL=vendor/engineer-1\nWHIM_REWRITE_MODEL=vendor/rewrite-1\nWHIM_WEB_ORIGIN=https://${WEB_HOST}\n`);
    check(
      '  ... and never building or publishing the site: no local site build, no site publish call over ssh',
      !fs.existsSync(path.join(sandbox.stubs, 'upload', 'site')) && ssh.every((line) => !/mv -T|releases\//.test(line)),
      ssh.join(' / '),
    );
  });

  // Rolling back below the minimum-build gate: the old server answers /health without minBuild.
  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    fullDeployRules(sandbox, true);
    writeRules(sandbox, 'curl', [healthRule(withCommit(health.preGate, TAG)), ...API_UP, ...PAGES_UP]);
    const run = runScript(sandbox, 'deploy.sh', ['--tag', TAG]);
    eq('a rollback to a server without the minimum-build gate, both minimums 0, succeeds', run.status, 0);
    check(
      '  ... printing done after smoke warns that the server predates the gate',
      run.stdout.includes('deploy.sh: done') && run.stderr.includes('WARN') && run.stderr.includes('predates the minimum-build gate'),
      `${run.stdout}\n${run.stderr}`,
    );
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox, { WHIM_MIN_BUILD_IOS: '381000' });
    fullDeployRules(sandbox, true);
    writeRules(sandbox, 'curl', [healthRule(withCommit(health.preGate, TAG)), ...API_UP, ...PAGES_UP]);
    const run = runScript(sandbox, 'deploy.sh', ['--tag', TAG]);
    check(
      'a rollback below the minimum-build gate while the iOS minimum is raised fails its smoke, naming the dropped gate',
      run.status === 1 && run.stderr.includes('cannot enforce the configured minimums (iOS 381000, Android 0)'),
      run.stderr,
    );
    check('  ... and never prints done', !run.stdout.includes('deploy.sh: done'), run.stdout);
  });

  // specs/server-observability "A deploy that didn't take is caught": the container still serves
  // the previous image, whose /health names the previous commit.
  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    fullDeployRules(sandbox, true);
    writeRules(sandbox, 'curl', [healthRule(health.defaults), ...API_UP, ...PAGES_UP]);
    const run = runScript(sandbox, 'deploy.sh', []);
    const head = headOf(sandbox);
    check(
      'a deploy whose server still reports the previous commit fails its smoke, naming both SHAs',
      run.status === 1 && run.stderr.includes(`commit is ${HEALTH_COMMIT}, but this deploy rolled out ${head}`),
      run.stderr,
    );
    check('  ... and never prints done', !run.stdout.includes('deploy.sh: done'), run.stdout);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    fullDeployRules(sandbox, true);
    writeRules(sandbox, 'curl', [healthRule(health.defaults), ...API_UP, ...PAGES_UP]);
    const run = runScript(sandbox, 'deploy.sh', ['--tag', TAG]);
    check('a rollback whose server still reports another commit fails its smoke, naming the tag', run.status === 1 && run.stderr.includes(`but this deploy rolled out ${TAG}`), run.stderr);
  });
}

function smokeTests(health: HealthBodies): void {
  section('Deploy scripts: smoke.sh');
  withSandbox((sandbox) => {
    const run = runScript(sandbox, 'smoke.sh', []);
    check('smoke with no DNS records names both hostnames', run.status === 1 && run.stderr.includes(`${API_HOST}: no A record`) && run.stderr.includes(`${WEB_HOST}: no A record`), run.stderr);
    check('  ... says DNS is not ready and makes no HTTPS request or VM call', run.stderr.includes('DNS is not ready') && toolLog(sandbox, 'curl').length === 0 && toolLog(sandbox, 'gcloud').length === 0, run.stderr);
  });

  withSandbox((sandbox) => {
    writeRules(sandbox, 'dig', [[`+short A ${API_HOST}`, 0, `${STATIC_IP}\\n`], [`+short AAAA ${API_HOST}`, 0, '2001:db8::1\\n'], [`+short A ${WEB_HOST}`, 0, '198.51.100.9\\n']]);
    const run = runScript(sandbox, 'smoke.sh', ['--pages-only']);
    check('smoke names a wrong A record and a stray AAAA record', run.status === 1 && run.stderr.includes(`${WEB_HOST}: A records 198.51.100.9 (expected only ${STATIC_IP})`) && run.stderr.includes(`${API_HOST}: AAAA records 2001:db8::1`), run.stderr);
    eq('  ... before any HTTPS request', toolLog(sandbox, 'curl'), []);
  });

  withSandbox((sandbox) => {
    writeRules(sandbox, 'gcloud', VM_ANSWERS);
    writeRules(sandbox, 'dig', DNS_READY);
    writeRules(sandbox, 'curl', [[`*https://${API_HOST}/health`, 0, '200|application/json|', '{"ok":true,"service":"whim-server-loadtest"}'], ...API_UP, ...PAGES_UP]);
    const run = runScript(sandbox, 'smoke.sh', []);
    check('smoke fails on a load-test server identity', run.status === 1 && run.stderr.includes('whim-server-loadtest'), run.stderr);
  });

  eq("the smoke fixtures' /health body is the real server's default body", DEFAULT_HEALTH, health.defaults);
  const smokeAgainst = (operatorValues: Readonly<Record<string, string>>, body: string, args: readonly string[] = []): ScriptRun => {
    let run: ScriptRun = { status: null, stdout: '', stderr: '' };
    withSandbox((sandbox) => {
      writeOperatorFile(sandbox, operatorValues);
      writeRules(sandbox, 'gcloud', VM_ANSWERS);
      writeRules(sandbox, 'dig', DNS_READY);
      writeRules(sandbox, 'curl', [healthRule(body), ...API_UP, ...PAGES_UP]);
      run = runScript(sandbox, 'smoke.sh', args);
    });
    return run;
  };
  const defaultRun = smokeAgainst({}, health.defaults);
  eq("smoke passes against the real server's /health under the default configuration, run standalone", defaultRun.status, 0);
  check(
    '  ... refusing a pre-protocol build (build 382511, no x-whim-protocol) with 426 update_required',
    defaultRun.stdout.includes('pre-protocol build (no x-whim-protocol) -> 426 update_required'),
    defaultRun.stdout,
  );

  // request-envelope beta-1 D16 layer 2: the protocol-level gate, not the minimum-build gate, must
  // retire a pre-D16 build. A server that answers anything but 426 to this probe fails smoke.
  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    writeRules(sandbox, 'gcloud', VM_ANSWERS);
    writeRules(sandbox, 'dig', DNS_READY);
    writeRules(sandbox, 'curl', [
      healthRule(health.defaults),
      [`*x-whim-build: 382511*`, 0, '400|application/json|', '{}'],
      ...API_UP.filter((rule) => rule !== PRE_PROTOCOL_GENERATE),
      ...PAGES_UP,
    ]);
    const run = runScript(sandbox, 'smoke.sh', []);
    check(
      'red: smoke fails when a pre-protocol build is answered 400 instead of 426, naming it',
      run.status === 1 && run.stderr.includes("from a pre-protocol build answered 400 '{}', expected 426 update_required"),
      run.stderr,
    );
  });

  // specs/server-observability "The server reports which commit it is running".
  const unbuiltRun = smokeAgainst({}, health.unbuilt);
  check(
    'smoke fails against a server outside the release image, whose /health reports commit "unknown"',
    unbuiltRun.status === 1 && unbuiltRun.stderr.includes('commit "unknown" is not a full 40-character SHA'),
    unbuiltRun.stderr,
  );
  const shortRun = smokeAgainst({}, withCommit(health.defaults, HEALTH_COMMIT.slice(0, 12)));
  check('smoke fails when /health reports an abbreviated commit', shortRun.status === 1 && shortRun.stderr.includes(`commit "${HEALTH_COMMIT.slice(0, 12)}" is not a full 40-character SHA`), shortRun.stderr);
  const noCommitRun = smokeAgainst({}, withoutCommit(health.defaults));
  check('smoke fails when /health reports no commit at all', noCommitRun.status === 1 && noCommitRun.stderr.includes('no commit: this server predates the commit report'), noCommitRun.stderr);
  const matchedRun = smokeAgainst({}, health.defaults, ['--commit', HEALTH_COMMIT]);
  eq('smoke --commit passes when /health reports exactly that commit', matchedRun.status, 0);
  const mismatchedRun = smokeAgainst({}, health.defaults, ['--commit', TAG]);
  check(
    'smoke --commit fails when /health reports another commit, naming both SHAs',
    mismatchedRun.status === 1 && mismatchedRun.stderr.includes(`commit is ${HEALTH_COMMIT}, but this deploy rolled out ${TAG}`),
    mismatchedRun.stderr,
  );
  for (const [what, args] of [
    ['an abbreviated sha', ['--commit', TAG.slice(0, 7)]],
    ['--pages-only', ['--pages-only', '--commit', TAG]],
  ] as const) {
    withSandbox((sandbox) => {
      const run = runScript(sandbox, 'smoke.sh', args);
      check(`smoke refuses --commit with ${what} as a usage error, before any DNS lookup`, run.status === 2 && toolLog(sandbox, 'dig').length === 0, run.stderr);
    });
  }
  const raisedRun = smokeAgainst({ WHIM_MIN_BUILD_ANDROID: '382000' }, health.androidRaised);
  eq('smoke passes when /health reports the Android minimum the operator values set', raisedRun.status, 0);
  const staleRun = smokeAgainst({ WHIM_MIN_BUILD_ANDROID: '382000' }, health.defaults);
  check('smoke fails when /health still reports the old minimum, showing the live body', staleRun.status === 1 && staleRun.stderr.includes(health.defaults), staleRun.stderr);

  // A rollback to an image from before the minimum-build gate: its /health carries no minBuild.
  const preGateRun = smokeAgainst({}, health.preGate);
  eq('smoke passes against a server from before the minimum-build gate when both minimums are 0', preGateRun.status, 0);
  eq(
    '  ... with one WARN line saying the server predates the gate',
    preGateRun.stderr.split('\n').filter((line) => line.startsWith('WARN')).map((line) => line.includes('predates the minimum-build gate')),
    [true],
  );
  for (const variable of ['WHIM_MIN_BUILD_IOS', 'WHIM_MIN_BUILD_ANDROID']) {
    const droppedRun = smokeAgainst({ [variable]: '382000' }, health.preGate);
    check(
      `smoke fails against a server from before the minimum-build gate while ${variable} is raised, naming the dropped gate`,
      droppedRun.status === 1 && droppedRun.stderr.includes('cannot enforce the configured minimums') && droppedRun.stderr.includes('1 smoke check(s) failed'),
      droppedRun.stderr,
    );
  }
}

/** Runs smoke.sh against DNS_READY, the VM answers and `curlRules`; returns the run and its curl calls. */
function smokeWith(curlRules: readonly StubRule[], args: readonly string[] = []): { readonly run: ScriptRun; readonly curls: string[] } {
  let result: { run: ScriptRun; curls: string[] } = { run: { status: null, stdout: '', stderr: '' }, curls: [] };
  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    writeRules(sandbox, 'gcloud', VM_ANSWERS);
    writeRules(sandbox, 'dig', DNS_READY);
    writeRules(sandbox, 'curl', curlRules);
    result = { run: runScript(sandbox, 'smoke.sh', args), curls: toolLog(sandbox, 'curl') };
  });
  return result;
}

/** POSTs `form` to a real app's /beta/signup; the answer and how many rows the store then holds. */
async function realSignupAnswer(form: string): Promise<readonly [number, string | null, number] | 'timed out'> {
  const store = new InMemoryWaitlistStore();
  const app = createApp({ pipeline: createStubPipeline(0), usageStore: new InMemoryUsageStore(), waitlistStore: store, config: loadServerConfig({ WHIM_WEB_ORIGIN: `https://${WEB_HOST}` }) });
  const capture = captureLogs();
  let res: Response | typeof TIMED_OUT;
  try {
    res = await within(Promise.resolve(app.request('/beta/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.1' },
      body: form,
    })));
  } finally {
    capture.stop();
  }
  return res === TIMED_OUT ? 'timed out' : [res.status, res.headers.get('location'), (await store.export()).length];
}

async function smokeBetaTests(): Promise<void> {
  section('Deploy scripts: smoke.sh checks the beta waitlist');
  const thanks = `https://${WEB_HOST}/beta/thanks`;
  const full = smokeWith([...API_UP, ...PAGES_UP]);
  eq('smoke passes when /beta, its result pages and the signup trap answer as Caddy and the server do', full.run.status, 0);
  check('  ... requesting /beta, /beta/thanks and /beta/retry on the pages host', ['/beta', '/beta/thanks', '/beta/retry'].every((page) => full.curls.some((line) => line.endsWith(`https://${WEB_HOST}${page}`))), full.curls.join(' / '));
  const signupCall = full.curls.find((line) => line.endsWith(`https://${API_HOST}/beta/signup`)) ?? '';
  const form = /--data (\S+)/.exec(signupCall)?.[1] ?? '';
  check('  ... and posting a form to the API host\'s /beta/signup', form !== '', full.curls.join(' / '));
  // The smoke's own post, replayed against the real route: it must trip the trap, or smoke would
  // write a row into the production waitlist.
  eq('  ... which the real route answers 303 to /beta/thanks, storing nothing', await realSignupAnswer(form), [303, thanks, 0]);
  const person = new URLSearchParams(form);
  person.delete(TRAP_FIELD);
  eq('  ... carrying a valid email, platform and news box (without the trap field, the real route stores it)', await realSignupAnswer(person.toString()), [303, thanks, 1]);

  const noFontCsp = smokeWith([[`*https://${WEB_HOST}/beta`, 0, `200|${HTML}||${PAGES_CSP.replace("; font-src 'self'", '')}`, '<html>'], ...API_UP, ...PAGES_UP]);
  check('smoke fails when /beta\'s CSP lacks font-src \'self\', naming /beta', noFontCsp.run.status === 1 && noFontCsp.run.stderr.includes(`https://${WEB_HOST}/beta answered 200`) && noFontCsp.run.stderr.includes('1 smoke check(s) failed'), noFontCsp.run.stderr);
  const noThanks = smokeWith([[`*https://${WEB_HOST}/beta/thanks`, 0, `404|${HTML}|`, '<html>'], ...API_UP, ...PAGES_UP]);
  check('smoke fails when /beta/thanks is not served', noThanks.run.status === 1 && noThanks.run.stderr.includes(`${WEB_HOST}/beta/thanks answered 404`), noThanks.run.stderr);
  const trapToRetry = smokeWith([[`*https://${API_HOST}/beta/signup`, 0, `303|text/plain|https://${WEB_HOST}/beta/retry`, ''], ...API_UP, ...PAGES_UP]);
  check('smoke fails when the trap post is redirected anywhere but /beta/thanks, naming both', trapToRetry.run.status === 1 && trapToRetry.run.stderr.includes('redirecting to https://' + WEB_HOST + '/beta/retry, expected 303 to ' + thanks), trapToRetry.run.stderr);
  const missingRoute = smokeWith([[`*https://${API_HOST}/beta/signup`, 0, '404|text/plain|', ''], ...API_UP, ...PAGES_UP]);
  check('smoke fails against a server without the signup route', missingRoute.run.status === 1 && missingRoute.run.stderr.includes(`https://${API_HOST}/beta/signup with the trap field filled answered 404`), missingRoute.run.stderr);

  const noHome = smokeWith([[`*https://${WEB_HOST}/`, 0, `404|${HTML}|`, '<html>'], ...API_UP, ...PAGES_UP]);
  check('smoke fails when the homepage is not served, naming it', noHome.run.status === 1 && noHome.run.stderr.includes(`https://${WEB_HOST}/ answered 404`) && noHome.run.stderr.includes('1 smoke check(s) failed'), noHome.run.stderr);
  const htmlSitemap = smokeWith([[`*https://${WEB_HOST}/sitemap.xml`, 0, `404|${HTML}|`, '<html>'], ...API_UP, ...PAGES_UP]);
  check('smoke fails when /sitemap.xml falls through to the not-found page', htmlSitemap.run.status === 1 && htmlSitemap.run.stderr.includes(`https://${WEB_HOST}/sitemap.xml answered 404`), htmlSitemap.run.stderr);

  const pagesOnly = smokeWith(PAGES_UP, ['--pages-only']);
  eq('smoke --pages-only passes, checking the beta pages', [pagesOnly.run.status, ['/beta', '/beta/thanks', '/beta/retry'].every((page) => pagesOnly.curls.some((line) => line.endsWith(`https://${WEB_HOST}${page}`)))], [0, true]);
  check('  ... and makes no request to the API host', pagesOnly.curls.every((line) => !line.includes(API_HOST)), pagesOnly.curls.join(' / '));
}

function resizeRules(sandbox: Sandbox, quota: string, extra: readonly StubRule[] = []): void {
  fs.writeFileSync(path.join(sandbox.repo, 'deploy', 'deploy.sh'), DEPLOY_STUB_SCRIPT, { mode: 0o755 });
  writeRules(sandbox, 'gcloud', [
    ...extra,
    ['*compute ssh*cat /opt/whim/.env*', 0, `WHIM_IMAGE=northamerica-northeast1-docker.pkg.dev/anycognition-whim/whim/server:${TAG}\\nWHIM_PROFILE=standard\\n`],
    ['*compute regions describe*', 0, `CPUS,24.0,2.0\\nE2_CPUS,${quota}\\n`],
  ]);
}

function resizeTests(): void {
  section('Deploy scripts: resize.sh');
  withSandbox((sandbox) => {
    const run = runScript(sandbox, 'resize.sh', ['--profile', 'huge']);
    check('resize.sh refuses an unknown profile, naming it, with no gcloud call', run.status === 1 && run.stderr.includes('no profile named huge') && toolLog(sandbox, 'gcloud').length === 0, run.stderr);
  });

  withSandbox((sandbox) => {
    resizeRules(sandbox, '8.0,4.0');
    const run = runScript(sandbox, 'resize.sh', ['--profile', 'event']);
    const calls = toolLog(sandbox, 'gcloud');
    check('resize.sh stops when the region E2 vCPU quota does not fit the event type', run.status === 1 && run.stderr.includes('E2 vCPU quota'), run.stderr);
    check('  ... before draining or stopping anything', !calls.some((line) => line.includes('stop whim-server') || line.includes('instances stop')) && toolLog(sandbox, 'deploy').length === 0, calls.join(' / '));
  });

  withSandbox((sandbox) => {
    resizeRules(sandbox, '24.0,2.0');
    const run = runScript(sandbox, 'resize.sh', ['--profile', 'event']);
    const calls = toolLog(sandbox, 'gcloud');
    const order = ['compute regions describe', 'stop whim-server', 'instances stop', 'set-machine-type', 'instances start'].map((needle) => indexOfCall(calls, needle));
    check('resize.sh --profile event succeeds', run.status === 0, `${run.stdout}\n${run.stderr}\n${calls.join(' / ')}`);
    check('  ... quota, drain, stop, set-machine-type, start, in that order', order.every((at, i) => at !== -1 && (i === 0 || at > order[i - 1]!)), calls.join(' / '));
    eq('  ... leaving the VM on e2-standard-8', stubFile(sandbox, 'machine-type'), 'e2-standard-8');
    eq('  ... then redeploying the running tag', toolLog(sandbox, 'deploy'), [`--tag ${TAG}`]);
  });

  withSandbox((sandbox) => {
    resizeRules(sandbox, '24.0,2.0');
    const run = runScript(sandbox, 'resize.sh', ['--profile', 'event'], { STUB_READINESS_FAILS: '1' });
    const calls = toolLog(sandbox, 'gcloud');
    eq('a transient IAP 4003 readiness failure is retried and then succeeds', run.status, 0);
    check('  ... the transient fixture emits the IAP 4003 diagnostic', calls.some((line) => line.includes('IAP 4003')), calls.join(' / '));
    eq('  ... only the idempotent readiness probe repeats', calls.filter((line) => line.includes('--command :')).length, 2);
    eq('  ... deployment runs exactly once after readiness', toolLog(sandbox, 'deploy'), [`--tag ${TAG}`]);
  });

  withSandbox((sandbox) => {
    resizeRules(sandbox, '24.0,2.0', [['*compute instances set-machine-type*', 1, '']]);
    const run = runScript(sandbox, 'resize.sh', ['--profile', 'event'], { STUB_READINESS_FAILS: '1' });
    const calls = toolLog(sandbox, 'gcloud');
    check('a failed set-machine-type exits non-zero naming the step', run.status === 1 && run.stderr.includes('step set-machine-type failed'), run.stderr);
    check('  ... after starting the VM again on its previous type', indexOfCall(calls, 'instances start') > indexOfCall(calls, 'set-machine-type') && stubFile(sandbox, 'machine-type') === 'e2-standard-2', calls.join(' / '));
    eq('  ... and redeploying the running tag, whose profile follows that type', toolLog(sandbox, 'deploy'), [`--tag ${TAG}`]);
    eq('  ... recovery waits for an additional readiness probe before redeploy', calls.filter((line) => line.includes('--command :')).length, 2);
  });

  withSandbox((sandbox) => {
    const result = runFromPath('bash', ['-c', 'source deploy/lib.sh; whim_wait_for_ssh persistent 1 1'], {
      cwd: sandbox.repo,
      encoding: 'utf8',
      timeout: SPAWN_HANG_MS,
      env: {
        PATH: `${sandbox.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        STUB_DIR: sandbox.stubs,
        STUB_REAL_NODE: process.execPath,
        STUB_READINESS_FAILS: '999',
        WHIM_SCRIPT: 'resize.sh',
        WHIM_GCP_PROJECT: 'project', WHIM_GCP_ZONE: 'zone', WHIM_VM_NAME: 'vm',
      },
    });
    check('persistent readiness failure is bounded and names the failed step', result.status === 1 && result.stderr.includes('step persistent readiness failed'), `${result.stdout}\n${result.stderr}`);
  });

  withSandbox((sandbox) => {
    const started = Date.now();
    const result = runFromPath('bash', ['-c', 'source deploy/lib.sh; whim_wait_for_ssh hanging 2 1'], {
      cwd: sandbox.repo,
      encoding: 'utf8',
      timeout: SPAWN_HANG_MS,
      env: {
        PATH: `${sandbox.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        STUB_DIR: sandbox.stubs, STUB_REAL_NODE: process.execPath, STUB_READINESS_HANG: '1',
        WHIM_SCRIPT: 'resize.sh', WHIM_GCP_PROJECT: 'project', WHIM_GCP_ZONE: 'zone', WHIM_VM_NAME: 'vm',
      },
    });
    const elapsed = Date.now() - started;
    // The hanging child sleeps 20 s. Killed by the 1 s probe timeout, the helper returns in about
    // 2 s idle and under 3 s starved; waiting the child out takes 20 s whatever the load.
    check('a hanging IAP child is killed by the per-probe timeout and overall budget', result.status === 1 && elapsed < READINESS_HANG_MS / 2 && result.stderr.includes('step hanging readiness failed'), `${result.stdout}\n${result.stderr}\nelapsed=${elapsed}ms`);
  });

  withSandbox((sandbox) => {
    // Sleep returns at once and logs its argument, so the check reads the waits the helper chose
    // rather than a wall-clock time that stretches with load.
    fs.writeFileSync(path.join(sandbox.bin, 'sleep'), SLEEP_STUB_SCRIPT, { mode: 0o755 });
    const result = runFromPath('bash', ['-c', 'source deploy/lib.sh; whim_wait_for_ssh bounded 2 1'], {
      cwd: sandbox.repo,
      encoding: 'utf8',
      timeout: SPAWN_HANG_MS,
      env: {
        PATH: `${sandbox.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        STUB_DIR: sandbox.stubs, STUB_REAL_NODE: process.execPath, STUB_READINESS_FAILS: '999',
        WHIM_SCRIPT: 'resize.sh', WHIM_GCP_PROJECT: 'project', WHIM_GCP_ZONE: 'zone', WHIM_VM_NAME: 'vm',
      },
    });
    const boundedCalls = toolLog(sandbox, 'gcloud');
    const waits = toolLog(sandbox, 'sleep').map(Number);
    check('immediate IAP failures exhaust the bounded helper', result.status === 1
      && result.stderr.includes('step bounded readiness failed')
      && boundedCalls.some((line) => line.includes('IAP 4003')), `${result.stdout}\n${result.stderr}\n${boundedCalls.join('\n')}`);
    check('  ... never waiting past its 2 s budget between probes', waits.length > 0 && waits.every((seconds) => seconds >= 1 && seconds <= 2), `waits: ${waits.join(', ')}`);
  });
}

function loadtestVmStubs(sandbox: Sandbox): void {
  fs.writeFileSync(path.join(sandbox.bin, 'sudo'), `#!/usr/bin/env bash
depth="\${STUB_SUDO_DEPTH:-0}"
export STUB_SUDO_DEPTH=$((depth + 1))
if [ "$depth" -gt 0 ]; then unset WHIM_LOADTEST_IMAGE; fi
while [ "\${1:-}" = -H ]; do shift; done
if [ "\${1:-}" = env ]; then shift; while [[ "\${1:-}" == *=* ]]; do export "$1"; shift; done; fi
case "\${1:-}" in
  install|rm)
    if [ "\${STUB_FAIL_FILE_OP:-}" = "\${1:-}" ] && { [ "\${1:-}" = rm ] || grep -q '^production-stop$' "$STUB_DIR/events.log" 2>/dev/null; }; then exit "\${STUB_FILE_OP_RC:-7}"; fi
    exit 0;;
esac
exec "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(sandbox.bin, 'docker'), `#!/usr/bin/env bash
printf '%s|%s\n' "$*" "\${WHIM_LOADTEST_IMAGE:-}" >>"$STUB_DIR/docker.log"
case "$*" in
  *'stop whim-server'*)
    if [ -f "$STUB_DIR/events.log" ] && grep -q '^replay-start$' "$STUB_DIR/events.log"; then printf 'replay-stop\n' >>"$STUB_DIR/events.log"; exit "\${STUB_REPLAY_STOP_RC:-0}";
    else printf 'production-stop\n' >>"$STUB_DIR/events.log"; exit 0; fi;;
  *'compose.loadtest.yaml'*'up '* ) [ -n "\${WHIM_LOADTEST_IMAGE:-}" ] || { echo 'missing WHIM_LOADTEST_IMAGE' >&2; exit 1; }; printf 'replay-start\n' >>"$STUB_DIR/events.log"; exit "\${STUB_REPLAY_START_RC:-0}";;
  *'up '* ) printf 'production-restore\n' >>"$STUB_DIR/events.log"; exit "\${STUB_RESTORE_RC:-0}";;
  *'exec '* )
    case "$*" in *169.254.169.254*) echo blocked; exit 0;; *react-native*) echo absent; exit 0;; esac
    exit "\${STUB_HEALTH_RC:-0}";;
esac
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(sandbox.bin, 'gcloud'), `#!/usr/bin/env bash
printf '%s\n' "$*" >>"$STUB_DIR/gcloud.log"
case "$*" in
  *'artifacts docker images describe'*) exit 0;;
  *'compute scp'*) exit 0;;
  *'compute ssh'*)
    command=""; previous=""
    for arg in "$@"; do [ "$previous" = --command ] && command="$arg"; previous="$arg"; done
    case "$command" in *"grep '^WHIM_IMAGE="*) printf 'WHIM_IMAGE=northamerica-northeast1-docker.pkg.dev/anycognition-whim/whim/server:%s\n' "$(git rev-parse HEAD)"; exit 0;; esac
    bash -n -c "$command" || { printf '%s\n' "$command" >&2; exit 2; }
    bash -c "$command"
    exit "$?"
    ;;
esac
exit 0
`, { mode: 0o755 });
}

function loadtestStartTests(): void {
  section('Deploy scripts: load-test start and recovery');
  withSandbox((sandbox) => {
    writeOperatorFile(sandbox);
    loadtestVmStubs(sandbox);
    const run = runScript(sandbox, 'loadtest/run.sh', ['start']);
    check('the replay image survives one effective sudo transition', run.status === 0 && toolLog(sandbox, 'docker').some((line) => line.includes('server-loadtest:')), `${run.stdout}\n${run.stderr}\n${toolLog(sandbox, 'docker').join(' / ')}`);
  });

  const smokeReady = (sandbox: Sandbox): void => {
    writeRules(sandbox, 'gcloud', VM_ANSWERS);
    writeRules(sandbox, 'dig', DNS_READY);
    writeRules(sandbox, 'curl', [...API_UP, ...PAGES_UP]);
  };
  const smokeEvidence = (sandbox: Sandbox): boolean => toolLog(sandbox, 'curl').length > 0 && toolLog(sandbox, 'gcloud').length > 0;

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox); loadtestVmStubs(sandbox); smokeReady(sandbox);
    const run = runScript(sandbox, 'loadtest/run.sh', ['start'], { STUB_FAIL_FILE_OP: 'rm', STUB_FILE_OP_RC: '7' });
    check('rm failure after production stop restores and runs smoke', run.status === 7 && run.stderr.includes('load-test start failed (exit 7)') && stubFile(sandbox, 'events.log').includes('production-restore') && smokeEvidence(sandbox), `${run.stdout}\n${run.stderr}`);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox); loadtestVmStubs(sandbox); smokeReady(sandbox);
    const run = runScript(sandbox, 'loadtest/run.sh', ['start'], { STUB_FAIL_FILE_OP: 'install', STUB_FILE_OP_RC: '11' });
    check('install failure after production stop restores and runs smoke', run.status === 11 && run.stderr.includes('load-test start failed (exit 11)') && stubFile(sandbox, 'events.log').includes('production-restore') && smokeEvidence(sandbox), `${run.stdout}\n${run.stderr}`);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox); loadtestVmStubs(sandbox); smokeReady(sandbox);
    const run = runScript(sandbox, 'loadtest/run.sh', ['start'], { STUB_REPLAY_START_RC: '9' });
    check('replay startup failure restores production and keeps its exit status', run.status === 9 && run.stderr.includes('load-test compose start failed') && stubFile(sandbox, 'events.log').includes('production-restore') && smokeEvidence(sandbox), `${run.stdout}\n${run.stderr}`);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox); loadtestVmStubs(sandbox); smokeReady(sandbox);
    const script = path.join(sandbox.repo, 'deploy', 'loadtest', 'run.sh');
    fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace('-lt 60', '-lt 1'));
    git(sandbox.repo, sandbox.home, ['add', '-A']); git(sandbox.repo, sandbox.home, ['commit', '-q', '-m', 'short health poll']);
    const run = runScript(sandbox, 'loadtest/run.sh', ['start'], { STUB_HEALTH_RC: '1' });
    const events = stubFile(sandbox, 'events.log').trim().split('\n');
    check('health identity failure restores production and runs smoke', run.status === 1 && run.stderr.includes('health check failed') && smokeEvidence(sandbox), `${run.stdout}\n${run.stderr}`);
    const replayStart = events.indexOf('replay-start');
    const replayStop = events.indexOf('replay-stop', replayStart + 1);
    check('health failure orders replay start, replay stop, then production restore', replayStart >= 0 && replayStop > replayStart && events.indexOf('production-restore') > replayStop, events.join(' / '));
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox); loadtestVmStubs(sandbox); smokeReady(sandbox);
    const run = runScript(sandbox, 'loadtest/run.sh', ['start'], { STUB_REPLAY_START_RC: '9', STUB_RESTORE_RC: '8' });
    check('restore failure reports both the original and recovery causes', run.status === 9 && run.stderr.includes('load-test compose start failed') && run.stderr.includes('recovery failed while restoring') && smokeEvidence(sandbox), `${run.stdout}\n${run.stderr}`);
    check('restore failure still stops the replay service', stubFile(sandbox, 'events.log').includes('production-stop\nreplay-start\nreplay-stop'), stubFile(sandbox, 'events.log'));
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox); loadtestVmStubs(sandbox); smokeReady(sandbox);
    const run = runScript(sandbox, 'loadtest/run.sh', ['start'], { STUB_REPLAY_START_RC: '9', STUB_REPLAY_STOP_RC: '6' });
    check('replay cleanup stop failure reports recovery error and keeps base restore', run.status === 9 && run.stderr.includes('recovery failed while stopping the replay service') && stubFile(sandbox, 'events.log').includes('production-restore') && smokeEvidence(sandbox), `${run.stdout}\n${run.stderr}`);
  });

  withSandbox((sandbox) => {
    writeOperatorFile(sandbox); loadtestVmStubs(sandbox);
    const run = runScript(sandbox, 'loadtest/run.sh', ['start'], { STUB_REPLAY_START_RC: '9' });
    check('smoke failure is reported without claiming production was restored', run.status === 9 && run.stderr.includes('recovery failed while running production smoke') && !run.stderr.includes('smoke.sh: all checks passed'), `${run.stdout}\n${run.stderr}`);
  });
}

function loadtestDriveTests(): void {
  section('Deploy scripts: load-test drive cleanup');

  const pause = (milliseconds: number): void => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  };
  const processIsAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  const waitForProcessExit = (pid: number): boolean => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (!processIsAlive(pid)) return true;
      pause(20);
    }
    return !processIsAlive(pid);
  };
  const stopTestProcess = (pid: number): void => {
    if (!processIsAlive(pid)) return;
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    if (waitForProcessExit(pid)) return;
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    waitForProcessExit(pid);
  };

  const writeDriveStubs = (sandbox: Sandbox): void => {
    fs.writeFileSync(path.join(sandbox.bin, 'gcloud'), `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$STUB_DIR/sampler-ssh-args"
printf '%s' "$$" >"$STUB_DIR/sampler-pid"
ps -o pgid= -p "$$" | tr -d ' ' >"$STUB_DIR/sampler-pgid"
heartbeat=0
trap 'printf "%s" "$$" >"$STUB_DIR/sampler-terminated"; exit 0' TERM
printf 'cores,4\\n'
while :; do
  heartbeat=$((heartbeat + 1))
  printf '%s' "$heartbeat" >"$STUB_DIR/sampler-heartbeat"
  printf '1.5,2.5\\n'
  sleep 0.1
done
`, { mode: 0o755 });
    fs.writeFileSync(path.join(sandbox.bin, 'node'), `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$STUB_DIR/driver-args"
stats=''
previous=''
for arg in "$@"; do [ "$previous" = --stats ] && stats="$arg"; previous="$arg"; done
printf '%s' "$stats" >"$STUB_DIR/driver-stats"
attempt=0
while [ ! -s "$STUB_DIR/sampler-pid" ] && [ "$attempt" -lt 100 ]; do attempt=$((attempt + 1)); sleep 0.01; done
attempt=0
while [ "$(wc -l <"$stats" 2>/dev/null || echo 0)" -lt 2 ] && [ "$attempt" -lt 100 ]; do attempt=$((attempt + 1)); sleep 0.01; done
if [ -s "$stats" ]; then
  printf '%s' "$stats" >"$STUB_DIR/driver-stats-receipt"
  sed -n '1p' "$stats" >"$STUB_DIR/driver-stats-cores-line"
  sed -n '2p' "$stats" >"$STUB_DIR/driver-stats-sample"
fi
exit "\${STUB_DRIVER_STATUS:-0}"
`, { mode: 0o755 });
  };

  const driveCase = (name: string, driverStatus: number): void => {
    withSandbox((sandbox) => {
      writeDriveStubs(sandbox);

      let samplerPid = 0;
      try {
        const run = runScript(sandbox, 'loadtest/run.sh', ['drive', '--devices', '2', '--cap', '2', '--queue-max', '0'], {
          STUB_DRIVER_STATUS: String(driverStatus),
        });
        samplerPid = Number(stubFile(sandbox, 'sampler-pid'));
        const stats = stubFile(sandbox, 'driver-stats');
        const statsReceipt = stubFile(sandbox, 'driver-stats-receipt');
        const heartbeat = stubFile(sandbox, 'sampler-heartbeat');
        pause(200);
        const samplerStopped = samplerPid > 0
          && stubFile(sandbox, 'sampler-terminated') === String(samplerPid)
          && waitForProcessExit(samplerPid)
          && stubFile(sandbox, 'sampler-heartbeat') === heartbeat;
        check(name, run.status === driverStatus
          && !run.stderr.includes('unbound variable')
          && samplerStopped
          && stats !== ''
          && statsReceipt === stats
          && stubFile(sandbox, 'sampler-ssh-args').includes('nproc')
          && stubFile(sandbox, 'driver-stats-cores-line') === 'cores,4\n'
          && stubFile(sandbox, 'driver-stats-sample') === '1.5,2.5\n'
          && !fs.existsSync(stats)
          && stubFile(sandbox, 'driver-args').includes('--cap\n2\n--queue-max\n0\n'), `${run.stdout}\n${run.stderr}\nstatus=${run.status} sampler=${samplerPid} stopped=${samplerStopped} stats=${stats} receipt=${statsReceipt} exists=${stats !== '' && fs.existsSync(stats)}`);
      } finally {
        if (samplerPid === 0) samplerPid = Number(stubFile(sandbox, 'sampler-pid'));
        if (samplerPid > 0) stopTestProcess(samplerPid);
      }
    });
  };

  driveCase('a successful driver exits 0 after terminating its sampler and removing its CSV', 0);
  driveCase('a failed driver preserves its distinct status after sampler and CSV cleanup', 23);
}

function provisionTests(): void {
  section('Deploy scripts: provision.sh');
  withSandbox((sandbox) => {
    const run = runScript(sandbox, 'provision.sh', ['--profile', 'huge']);
    check('provision.sh refuses an unknown profile with no gcloud call', run.status === 1 && run.stderr.includes('no profile named huge') && toolLog(sandbox, 'gcloud').length === 0, run.stderr);
  });

  withSandbox((sandbox) => {
    writeRules(sandbox, 'gcloud', [['*compute addresses list*', 0, '']]);
    const run = runScript(sandbox, 'provision.sh', [], PROVISION_VALUES);
    const calls = toolLog(sandbox, 'gcloud');
    check('provision.sh fails when no reserved address holds WHIM_STATIC_IP, naming it', run.status === 1 && run.stderr.includes(`no reserved address in northamerica-northeast1 holds ${STATIC_IP}`), run.stderr);
    check('  ... having created or enabled nothing', calls.length === 1 && calls.every((line) => !/create|enable|add-iam-policy-binding/.test(line)), calls.join(' / '));
  });

  withSandbox((sandbox) => {
    const run = runScript(sandbox, 'provision.sh', []);
    check(
      'provision.sh without the alert values names each, before any gcloud call',
      run.status === 1 && ['WHIM_ALERT_EMAIL', 'WHIM_BILLING_ACCOUNT', 'WHIM_MONTHLY_BUDGET'].every((key) => run.stderr.includes(`missing required value ${key}`)) && toolLog(sandbox, 'gcloud').length === 0,
      run.stderr,
    );
  });
  for (const [key, value] of [['WHIM_ALERT_EMAIL', 'owner@example.test", "type": "sms'], ['WHIM_BILLING_ACCOUNT', 'billingAccounts/0123AB'], ['WHIM_MONTHLY_BUDGET', '250.50']] as const) {
    withSandbox((sandbox) => {
      const run = runScript(sandbox, 'provision.sh', [], { ...PROVISION_VALUES, [key]: value });
      check(`provision.sh refuses a malformed ${key}, naming it, before any gcloud call`, run.status === 1 && run.stderr.includes(key) && toolLog(sandbox, 'gcloud').length === 0, run.stderr);
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Alerts, budget, snapshots and the source-map bucket (developer-observability D10, D12)

const PROVISION_VALUES = { WHIM_ALERT_EMAIL: 'owner@example.test', WHIM_BILLING_ACCOUNT: '0123AB-4567CD-89EF01', WHIM_MONTHLY_BUDGET: '250' } as const;
const CHANNEL_NAME = 'projects/anycognition-whim/notificationChannels/7001';
const UPTIME_NAME = 'projects/anycognition-whim/uptimeCheckConfigs/whim-api-healthz-x1';
const BUDGET_NAME = `billingAccounts/${PROVISION_VALUES.WHIM_BILLING_ACCOUNT}/budgets/b-1`;
/** The real billing account bills in CAD, and Cloud Billing refuses a budget in another currency. */
const BILLING_CURRENCY = 'CAD';
const BILLING_ACCOUNT_CURRENCY: StubRule = [`*beta billing accounts describe ${PROVISION_VALUES.WHIM_BILLING_ACCOUNT} *`, 0, `${BILLING_CURRENCY}\\n`];

/** The rules every full provision run needs, whatever exists: the adopted address, the VM, Cloud
 *  Build's account. */
const PROVISION_BASE: readonly StubRule[] = [
  ['*compute addresses list*', 0, 'whim-ip,IN_USE\\n'],
  ['*builds get-default-service-account*', 0, 'projects/p/serviceAccounts/123@cloudbuild.gserviceaccount.com\\n'],
];

/** Cloud Logging's own default, where a new project's `_Default` sink writes. */
const GLOBAL_LOG_DESTINATION = 'logging.googleapis.com/projects/anycognition-whim/locations/global/buckets/_Default';
const REGIONAL_LOG_DESTINATION = 'logging.googleapis.com/projects/anycognition-whim/locations/northamerica-northeast1/buckets/whim-logs';

/** A project where none of the alerting resources exist yet. Creates answer with a resource name. */
const NOTHING_PROVISIONED: readonly StubRule[] = [
  ['*compute resource-policies describe*', 1, ''],
  ['*compute disks describe*resourcePolicies*', 0, '{}\\n'],
  ['*storage buckets describe*', 1, ''],
  ['*logging buckets describe whim-logs *', 1, ''],
  ['*logging sinks describe _Default *', 0, `${GLOBAL_LOG_DESTINATION}\\n`],
  ['*logging buckets describe _Default --location global *', 0, '30\\n'],
  ['*monitoring channels list*', 0, ''],
  ['*monitoring channels create*', 0, `${CHANNEL_NAME}\\n`],
  ['*monitoring uptime list-configs*', 0, ''],
  ['*monitoring uptime create*', 0, `${UPTIME_NAME}\\n`],
  ['*logging metrics describe*', 1, ''],
  ['*monitoring policies list*', 0, ''],
  ['*monitoring policies create*', 0, 'projects/anycognition-whim/alertPolicies/9001\\n'],
  ['*billing budgets list*', 0, ''],
  BILLING_ACCOUNT_CURRENCY,
];

interface ProvisionRun extends ScriptRun {
  readonly calls: string[];
  /** Each file a gcloud call read, parsed, keyed by the file's name, the last one winning. */
  readonly files: Map<string, Record<string, unknown>>;
}

/** `script`, when given, replaces the sandbox's deploy/<scriptRel> (a planted weakening). */
function provisionAgainst(state: readonly StubRule[], values: Readonly<Record<string, string>> = PROVISION_VALUES, script?: string, scriptRel = 'provision.sh'): ProvisionRun {
  let result: ProvisionRun | undefined;
  withSandbox((sandbox) => {
    writeRules(sandbox, 'gcloud', [...PROVISION_BASE, ...state]);
    if (script !== undefined) fs.writeFileSync(path.join(sandbox.repo, 'deploy', scriptRel), script);
    const run = runScript(sandbox, 'provision.sh', [], values);
    const captured = path.join(sandbox.stubs, 'from-file');
    const names = fs.existsSync(captured) ? fs.readdirSync(captured).sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10)) : [];
    const files = new Map(names.map((name) => [name.replace(/^\d+-/, ''), JSON.parse(fs.readFileSync(path.join(captured, name), 'utf8')) as Record<string, unknown>]));
    result = { ...run, calls: toolLog(sandbox, 'gcloud'), files };
  });
  if (!result) throw new Error('setup: provision sandbox did not run');
  return result;
}

function callMatching(calls: readonly string[], pattern: RegExp): string {
  return calls.find((line) => pattern.test(line)) ?? '';
}

function specOf(resource: Record<string, unknown> | undefined): string {
  return String((resource?.userLabels as Record<string, unknown> | undefined)?.whim_spec ?? '');
}

/** The project as a finished run left it: every list and describe answers with what that run
 *  created, read back from its gcloud calls and the files they took. */
function stateAfter(run: ProvisionRun, budgetAmount = PROVISION_VALUES.WHIM_MONTHLY_BUDGET): StubRule[] {
  const row = (...fields: string[]): string => fields.join('\\t');
  const channel = run.files.get('channel-email.json');
  const uptimeCall = callMatching(run.calls, / monitoring uptime create /);
  const uptimeDisplay = / monitoring uptime create (.+?) --resource-type/.exec(uptimeCall)?.[1] ?? '';
  const uptimeSpec = /whim_spec=([0-9a-f]+)/.exec(uptimeCall)?.[1] ?? '';
  const keepDays = /--max-retention-days (\d+)/.exec(callMatching(run.calls, /resource-policies create snapshot-schedule /))?.[1] ?? '';
  const attached = /--resource-policies (\S+)/.exec(callMatching(run.calls, / add-resource-policies /))?.[1] ?? '';
  const policies = [...run.files].filter(([name]) => name.startsWith('policy-')).map(([, policy], index) => row(String(policy.displayName), `projects/anycognition-whim/alertPolicies/${index}`, specOf(policy)));
  const metrics: StubRule[] = [...run.files]
    .filter(([name]) => name.startsWith('metric-'))
    .map(([name, metric]) => [`*logging metrics describe ${name.replace(/^metric-|\.json$/g, '')} *`, 0, `${String(metric.description)}\\n`]);
  return [
    ['*compute resource-policies describe*', 0, `${keepDays}\\n`],
    ['*compute disks describe*resourcePolicies*', 0, `{"resourcePolicies": ["https://www.googleapis.com/compute/v1/projects/anycognition-whim/regions/northamerica-northeast1/resourcePolicies/${attached}"]}\\n`],
    ['*storage buckets describe*', 0, ''],
    ['*logging buckets describe whim-logs *', 0, `${/ logging buckets create whim-logs .*--retention-days (\d+)/.exec(callMatching(run.calls, / logging buckets create whim-logs /))?.[1] ?? ''}\\n`],
    ['*logging sinks describe _Default *', 0, `${/ logging sinks update _Default (\S+)/.exec(callMatching(run.calls, / logging sinks update _Default /))?.[1] ?? ''}\\n`],
    ['*logging buckets describe _Default --location global *', 0, `${/ logging buckets update _Default --location global --retention-days (\d+)/.exec(callMatching(run.calls, / logging buckets update _Default /))?.[1] ?? ''}\\n`],
    ['*monitoring channels list*', 0, `${row(String(channel?.displayName), CHANNEL_NAME, specOf(channel))}\\n`],
    ['*monitoring uptime list-configs*', 0, `${row(uptimeDisplay, UPTIME_NAME, uptimeSpec, API_HOST)}\\n`],
    ...metrics,
    ['*monitoring policies list*', 0, policies.map((line) => `${line}\\n`).join('')],
    ['*billing budgets list*', 0, `${row('Whim monthly spend', BUDGET_NAME, budgetAmount, CHANNEL_NAME)}\\n`],
    ...NOTHING_PROVISIONED,
  ];
}

const CHANGING_CALL = / (?:create|update|add-resource-policies) /;

/** Every budget create or update must state its amount in the billing account's own currency. */
function budgetCurrencyProblems(run: ProvisionRun, amount: string): string[] {
  const budgetCalls = run.calls.filter((line) => / billing budgets (?:create|update) /.test(line));
  if (budgetCalls.length === 0) return ['no budget was created or updated'];
  return budgetCalls.filter((line) => !line.includes(`--budget-amount ${amount}${BILLING_CURRENCY} `)).map((line) => `a budget amount is not ${amount} in the billing account's currency ${BILLING_CURRENCY}: ${line}`);
}

/** Cloud Logging's severity order. */
const SEVERITY_ORDER = ['DEFAULT', 'DEBUG', 'INFO', 'NOTICE', 'WARNING', 'ERROR', 'CRITICAL', 'ALERT', 'EMERGENCY'];

/** Advances past one `"..."` quoted span starting at the opening quote. */
function skipQuotedSpan(filter: string, start: number): number {
  let i = start + 1;
  while (i < filter.length && filter[i] !== '"') i++;
  return i + 1;
}

/** Advances past one leaf term starting at `start`, e.g. `jsonPayload.msg="provider credit
 *  exhausted"` or `log_id("docker")`. A leaf term is read greedily, treating a quoted span as
 *  opaque (it may hold spaces) and tracking paren depth locally, so only a `)` the term does NOT
 *  itself own — a `log_id(...)` call closes its own paren — is left as a top-level group
 *  boundary for the caller. */
function readFilterWord(filter: string, start: number): number {
  let i = start;
  let depth = 0;
  while (i < filter.length) {
    const c = filter[i]!;
    if (c === '"') {
      i = skipQuotedSpan(filter, i);
    } else if (c === '(') {
      depth++;
      i++;
    } else if (c === ')' && depth > 0) {
      depth--;
      i++;
    } else if (c === ')' || /\s/.test(c)) {
      break;
    } else {
      i++;
    }
  }
  return i;
}

/** Splits a Logs Explorer filter into `(`, `)`, `AND`, `OR` and leaf-term tokens (see
 *  `readFilterWord` for how a leaf term is delimited). */
function tokenizeFilter(filter: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < filter.length) {
    const c = filter[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (c === '(' || c === ')') {
      tokens.push(c);
      i++;
    } else {
      const end = readFilterWord(filter, i);
      tokens.push(filter.slice(i, end));
      i = end;
    }
  }
  return tokens;
}

/** Parse state for the recursive-descent filter evaluator below: the token stream, the read
 *  position, and the line being matched, threaded through as one object so each grammar rule is
 *  its own top-level function instead of a closure nested inside `filterMatches`. */
interface FilterEvalState {
  readonly filter: string;
  readonly tokens: readonly string[];
  readonly line: Readonly<Record<string, unknown>>;
  pos: number;
}

/** The selector every server log filter in deploy/monitoring/ starts with (server-ops-hardening D5):
 *  the whim-server Cloud Run revision's stdout, where pino writes. */
const CLOUD_RUN_SERVER_SELECTOR = 'resource.type="cloud_run_revision" AND resource.labels.service_name="whim-server" AND logName:"run.googleapis.com%2Fstdout"';
/** The monitored resource and log name Cloud Run gives a line whim-server writes to stdout. */
const CLOUD_RUN_SERVER_ENTRY = { resourceType: 'cloud_run_revision', serviceName: 'whim-server', logName: 'projects/anycognition-whim/logs/run.googleapis.com%2Fstdout' } as const;

function evalFilterLeaf(term: string, line: Readonly<Record<string, unknown>>): boolean {
  // A Cloud Run entry carries no Docker log id, so the VM-era selector matches nothing there (#138).
  if (term === 'log_id("docker")') return false;
  const resourceType = /^resource\.type="([^"]*)"$/.exec(term);
  if (resourceType) return resourceType[1] === CLOUD_RUN_SERVER_ENTRY.resourceType;
  const serviceName = /^resource\.labels\.service_name="([^"]*)"$/.exec(term);
  if (serviceName) return serviceName[1] === CLOUD_RUN_SERVER_ENTRY.serviceName;
  const logName = /^logName:"([^"]*)"$/.exec(term);
  if (logName) return CLOUD_RUN_SERVER_ENTRY.logName.includes(logName[1]!);
  const field = /^jsonPayload\.(\w+)="([^"]*)"$/.exec(term);
  if (field) return line[field[1]!] === field[2];
  const numeric = /^jsonPayload\.(\w+)=(-?\d+)$/.exec(term);
  if (numeric) return line[numeric[1]!] === Number(numeric[2]);
  const severity = /^severity>=([A-Z]+)$/.exec(term);
  if (severity) return SEVERITY_ORDER.indexOf(String(line.severity)) >= SEVERITY_ORDER.indexOf(severity[1]!);
  throw new Error(`setup: filter term ${term} is not understood`);
}

function evalFilterPrimary(state: FilterEvalState): boolean {
  const token = state.tokens[state.pos];
  if (token === '(') {
    state.pos++;
    const result = evalFilterOr(state);
    if (state.tokens[state.pos] !== ')') throw new Error(`setup: unbalanced parens in filter: ${state.filter}`);
    state.pos++;
    return result;
  }
  if (token === undefined || token === 'AND' || token === 'OR' || token === ')') {
    throw new Error(`setup: expected a term at position ${state.pos} in filter: ${state.filter}`);
  }
  state.pos++;
  return evalFilterLeaf(token, state.line);
}

function evalFilterAnd(state: FilterEvalState): boolean {
  let result = evalFilterPrimary(state);
  while (state.tokens[state.pos] === 'AND') {
    state.pos++;
    const right = evalFilterPrimary(state);
    result = result && right;
  }
  return result;
}

function evalFilterOr(state: FilterEvalState): boolean {
  let result = evalFilterAnd(state);
  while (state.tokens[state.pos] === 'OR') {
    state.pos++;
    const right = evalFilterAnd(state);
    result = result || right;
  }
  return result;
}

/** Whether a Logs Explorer filter matches one server line as Cloud Run ships it (pino fields under
 *  jsonPayload, the whim-server revision's stdout log, pino's severity).
 *  Understands `AND`/`OR`-joined leaf terms with explicit parenthesised grouping (`AND` binds
 *  tighter than `OR`, matching Cloud Logging query syntax) — the subset the policies in
 *  deploy/monitoring/ use. Only the leaf term forms the alerts use are understood; any other
 *  throws, so a new form gets a case here instead of passing unread. */
function filterMatches(filter: string, line: Readonly<Record<string, unknown>>): boolean {
  const state: FilterEvalState = { filter, tokens: tokenizeFilter(filter), line, pos: 0 };
  const result = evalFilterOr(state);
  if (state.pos !== state.tokens.length) throw new Error(`setup: trailing tokens in filter: ${filter}`);
  return result;
}

/** The structural `402` `isCreditExhaustedError` (`../src/generation/model.ts`) detects. */
class FakeProviderCreditError extends Error {
  readonly status = 402;
}

/** Always fails the content-policy check — the credit-exhausted filter's red case: it shares
 *  status 503 with `budget_exhausted` and must NOT match this alert. */
class AlwaysUnavailablePolicy implements ContentPolicy {
  async check(): Promise<PolicyCheckResult> {
    throw new PolicyUnavailableError('deploy-config test: classifier down');
  }
}

const CREDIT_TEST_DEVICE_ID = 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4';

/** Every line the real provider breaker writes over one outage: it opens, its probe fails, and a
 *  second probe closes it. Only the first is the provider-breaker alert's source; the other two
 *  share its scope and are the filter's red cases. */
async function providerBreakerAlertSourceLines(): Promise<Record<string, unknown>[]> {
  const capture = captureLogs();
  try {
    let now = Date.UTC(2026, 0, 15, 12, 0, 0);
    let probeError: unknown = new OpenRouterNetworkError('bad gateway', undefined, 502);
    const breaker = createProviderBreaker({
      failures: 4,
      windowMs: 180_000,
      cooldownMs: 60_000,
      clock: () => now,
      log: serverLog.child({ scope: 'provider-breaker' }),
      probe: () => (probeError === undefined ? Promise.resolve() : Promise.reject(probeError)),
    });
    for (let i = 0; i < 4; i++) breaker.record(modelFailureOf(new OpenRouterNetworkError('provider down', undefined, 503)));
    now += 60_000;
    await breaker.admit();
    probeError = undefined;
    now += 60_000;
    await breaker.admit();
  } finally {
    capture.stop();
  }
  return capture.records;
}

/** Every log line the real server writes for the "credit exhausted" alert's two sources — a
 *  pre-admission `budget_exhausted` refusal (the cached operator credit is already below the
 *  floor) and a mid-generation provider `402` (`scope="run" msg="provider credit exhausted"`,
 *  logged by `generation/machine.ts`'s `endOnThrow`) — plus one `policy_unavailable` refusal, the
 *  filter's red case. */
async function creditAlertSourceLines(): Promise<Record<string, unknown>[]> {
  const headers = { 'content-type': 'application/json', 'x-whim-device': CREDIT_TEST_DEVICE_ID, ...PROTOCOL_HEADERS };
  const post = (app: ReturnType<typeof createApp>, route: string, body: unknown): Promise<Response | typeof TIMED_OUT> =>
    within(Promise.resolve(app.request(route, { method: 'POST', headers, body: JSON.stringify(body) })));

  const capture = captureLogs();
  try {
    invalidateCreditCache();
    const lowCredit: CreditTransport = {
      lookupKey: async () => ({ status: 200, bodyText: JSON.stringify({ data: { limit_remaining: 0.1 } }) }),
      lookupCredits: healthyCredits,
    };
    const budgetApp = createApp({
      pipeline: createStubPipeline(0),
      usageStore: new InMemoryUsageStore(),
      config: { ...loadServerConfig({}), minCreditUsd: 0.5 },
      creditTransport: lowCredit,
    });
    const budgetRes = await post(budgetApp, '/v1/clarify', { prompt: 'a tip splitter' });
    if (budgetRes === TIMED_OUT || budgetRes.status !== 503) {
      throw new Error(`setup: the budget_exhausted refusal answered ${budgetRes === TIMED_OUT ? 'nothing' : budgetRes.status}`);
    }

    const policyApp = createApp({
      pipeline: createStubPipeline(0),
      usageStore: new InMemoryUsageStore(),
      config: loadServerConfig({}),
      policy: cachedPolicy(new AlwaysUnavailablePolicy()),
    });
    const policyRes = await post(policyApp, '/v1/clarify', { prompt: 'a tip splitter' });
    if (policyRes === TIMED_OUT || policyRes.status !== 503) {
      throw new Error(`setup: the policy_unavailable refusal answered ${policyRes === TIMED_OUT ? 'nothing' : policyRes.status}`);
    }

    invalidateCreditCache();
    const roster = defaultModelRoster('vendor/rewrite-g', 'vendor/engineer-g');
    const model = new ScriptedModelClient(roster, [{ role: 'plan', deltas: [], error: new FakeProviderCreditError('insufficient credit') }]);
    const clock: Clock = { now: () => Date.now() };
    const genApp = createApp({ pipeline: machinePipeline(model, clock, roster), usageStore: new InMemoryUsageStore(), config: loadServerConfig({}) });
    // The provider answers every call 402: the safety check is the first to hear it (#321).
    const emptyAccount = openRouterModelClient(new OpenRouterClient(async () => new Response('{"error":{"code":402,"message":"Insufficient credits"}}', { status: 402 })));
    const checkApp = createApp({
      pipeline: createStubPipeline(0),
      usageStore: new InMemoryUsageStore(),
      config: loadServerConfig({}),
      policy: cachedPolicy(new ModelContentPolicy({ modelClient: emptyAccount, rewriteModelId: roster.rewrite.model, categories: 'test category', timeoutMs: 5000 })),
    });
    const checkRes = await post(checkApp, '/v1/generate', { prompt: 'a tip splitter' });
    if (checkRes === TIMED_OUT || checkRes.status !== 503) {
      throw new Error(`setup: the safety check's 402 answered ${checkRes === TIMED_OUT ? 'nothing' : checkRes.status}`);
    }

    // Two calls straight to the client: a spent key limit (403) must reach the alert, and a full
    // in-flight budget, which is a 402 too, must not.
    for (const refusal of [REFUSED.spentKeyLimit, REFUSED.inFlight]) {
      const { deltas, usage } = new OpenRouterClient(async () => refusedResponse(refusal)).stream({ model: 'vendor/x', messages: [{ role: 'user', content: 'hi' }] });
      usage.catch(() => undefined);
      await caught(async () => { await deltas[Symbol.asyncIterator]().next(); });
    }

    const genRes = await post(genApp, '/v1/generate', { prompt: 'a tip splitter' });
    if (genRes === TIMED_OUT) throw new Error('setup: /v1/generate did not answer in time');
    const drained = await within(readSseResponse(genRes));
    if (drained === TIMED_OUT) throw new Error('setup: the /v1/generate stream did not settle in time');
  } finally {
    capture.stop();
  }
  return capture.records;
}

/** Every line the real server logs for one report, one error diagnostic and one warning diagnostic. */
async function realAlertSourceLines(): Promise<Record<string, unknown>[]> {
  const app = createApp({ pipeline: createStubPipeline(0), usageStore: new InMemoryUsageStore(), config: loadServerConfig({}) });
  const headers = {
    'content-type': 'application/json',
    'x-whim-device': 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3',
    [PLATFORM_HEADER]: 'android',
    [APP_VERSION_HEADER]: '1.2.0',
    [BUILD_HEADER]: '382000',
    [CONSENT_HEADER]: '2',
    ...PROTOCOL_HEADERS,
  };
  const post = async (route: string, body: unknown): Promise<number> => {
    const res = await within(Promise.resolve(app.request(route, { method: 'POST', headers, body: JSON.stringify(body) })));
    if (res === TIMED_OUT) throw new Error(`setup: ${route} did not answer in time`);
    return res.status;
  };
  const capture = captureLogs();
  try {
    const report = await post('/v1/report', { reason: 'offensive', note: 'MARKER-NOTE', appName: 'MARKER-APP', prompt: 'MARKER-PROMPT', source: 'MARKER-SOURCE' });
    const record = (level: string): Record<string, unknown> => ({ at: Date.now(), level, channel: 'whim:launcher', message: `${level} probe` });
    const diagnostics = await post('/v1/diagnostics', { osVersion: '14', records: [record('error'), record('warn')] });
    if (report !== 202 || diagnostics !== 204) throw new Error(`setup: report answered ${report}, diagnostics ${diagnostics}`);
  } finally {
    capture.stop();
  }
  return capture.records;
}

/** Every line the real server logs for one generation whose plan fails validation twice (a model
 *  repeating the screen "Alice's Lisbon Tab"), through the route, the machine and the ledger. */
async function planFailureLines(): Promise<Record<string, unknown>[]> {
  const roster = defaultModelRoster('vendor/rewrite-g', 'vendor/engineer-g');
  const screen = { name: "Alice's Lisbon Tab", purpose: 'split the trip' };
  const plan = JSON.stringify({ screens: [screen, screen], initial: screen.name, state: [], capabilities: [], storageKeys: [] });
  const model = new ScriptedModelClient(roster, [{ role: 'plan', deltas: [plan] }, { role: 'plan', deltas: [plan] }]);
  const app = createApp({ pipeline: machinePipeline(model, { now: () => Date.now() }, roster), usageStore: new InMemoryUsageStore(), config: loadServerConfig({}) });
  const capture = captureLogs();
  try {
    const res = await within(Promise.resolve(app.request('/v1/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-whim-device': 'f5f5f5f5-f5f5-4f5f-8f5f-f5f5f5f5f5f5', ...PROTOCOL_HEADERS },
      body: JSON.stringify({ prompt: 'split the Lisbon trip costs' }),
    })));
    if (res === TIMED_OUT) throw new Error('setup: /v1/generate did not answer in time');
    const drained = await within(readSseResponse(res));
    if (drained === TIMED_OUT) throw new Error('setup: the /v1/generate stream did not settle in time');
  } finally {
    capture.stop();
  }
  return capture.records;
}

/** A filter term that picks the log rather than the line: the resource, the log name or the log id. */
const LOG_SELECTOR_TERM = /^(?:log_id\(|resource\.|logName[:=])/;

/** The runbook's "Terminal failures, by reason" saved query (docs/deploy.md), narrowed to `code`,
 *  as one AND filter on the server's Cloud Run log: its line predicates under the selector the
 *  monitoring files use, whichever log selector the runbook row names. */
function runbookTerminalFailureFilter(code: string): string {
  const row = readRepoFile('docs/deploy.md').split('\n').find((line) => line.trim().startsWith('| Terminal failures, by reason |')) ?? '';
  const [base, narrow] = [...row.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
  const predicates = tokenizeFilter(base ?? '').filter((token) => token !== 'AND' && !LOG_SELECTOR_TERM.test(token));
  if (predicates.length === 0 || !narrow?.includes('<code>')) throw new Error(`setup: the runbook row is not base + narrowing filter: ${row}`);
  return [CLOUD_RUN_SERVER_SELECTOR, ...predicates, narrow.replace('<code>', code)].join(' AND ');
}

function policyFile(name: string): { displayName: string; alertStrategy?: { notificationRateLimit?: { period: string } }; conditions: Array<{ conditionMatchedLog?: { filter: string; labelExtractors?: Record<string, string> } }>; documentation: { content: string } } {
  return JSON.parse(readRepoFile(`deploy/monitoring/${name}`)) as ReturnType<typeof policyFile>;
}

/** Cloud Logging: an alert policy with any `conditionMatchedLog` condition can have only one
 *  condition — this is the real `deploy/provision.sh` failure this locks against:
 *  `INVALID_ARGUMENT: Alert policies with a log matching condition can only have a single
 *  condition`. */
function logMatchConditionCountProblems(name: string, policy: ReturnType<typeof policyFile>): string[] {
  const hasLogMatchCondition = policy.conditions.some((condition) => condition.conditionMatchedLog);
  if (!hasLogMatchCondition || policy.conditions.length <= 1) return [];
  return [`${name}: ${policy.conditions.length} conditions but has a conditionMatchedLog condition (only one condition is allowed)`];
}

function monitoringPolicyShapeTests(): void {
  section("Deploy artifacts: a log-matching alert policy has exactly one condition (Cloud Logging's own limit)");
  const policyFiles = fs.readdirSync(path.join(ROOT, 'deploy', 'monitoring')).filter((name) => /^policy-.*\.json$/.test(name));
  const problems = policyFiles.flatMap((name) => logMatchConditionCountProblems(name, policyFile(name)));
  checkClean('every deploy/monitoring/policy-*.json with a conditionMatchedLog condition has exactly one condition', problems);

  const credit = policyFile('policy-credit-exhausted.json');
  const restoredTwoConditionCredit: ReturnType<typeof policyFile> = { ...credit, conditions: [credit.conditions[0]!, credit.conditions[0]!] };
  checkCaught(
    'red: restoring policy-credit-exhausted.json to its former two-condition shape (the actual provision.sh failure) is caught',
    logMatchConditionCountProblems('policy-credit-exhausted.json', restoredTwoConditionCredit),
    'only one condition is allowed',
  );
}

interface MonitoringFilter {
  readonly where: string;
  readonly filter: string;
  readonly kind: 'log' | 'threshold';
}

/** Every filter a deploy/monitoring JSON definition carries: a log metric's, and each condition's. */
function monitoringFilters(rel: string, text: string): MonitoringFilter[] {
  if (!rel.endsWith('.json')) return [];
  const definition = JSON.parse(text) as { filter?: string; conditions?: Array<{ conditionMatchedLog?: { filter: string }; conditionThreshold?: { filter: string } }> };
  const filters: MonitoringFilter[] = definition.filter === undefined ? [] : [{ where: `${rel} (log metric)`, filter: definition.filter, kind: 'log' }];
  for (const [index, condition] of (definition.conditions ?? []).entries()) {
    if (condition.conditionMatchedLog) filters.push({ where: `${rel} condition ${index}`, filter: condition.conditionMatchedLog.filter, kind: 'log' });
    if (condition.conditionThreshold) filters.push({ where: `${rel} condition ${index}`, filter: condition.conditionThreshold.filter, kind: 'threshold' });
  }
  return filters;
}

/** The purge job's own log, the one log filter that watches no server output. */
const PURGE_JOB_SELECTOR = 'resource.type="cloud_run_job" AND resource.labels.job_name="whim-purge" AND ';

/** specs/server-deployment "Log-based alerts match the Cloud Run service's logs": no monitoring
 *  definition names the VM's Docker log or GCE resource; every log filter watches the whim-server
 *  revision's stdout (or the purge job), and a threshold on a log metric names its Cloud Run resource. */
function monitoringTargetProblems(files: ReadonlyMap<string, string>): string[] {
  return [...files].filter(([rel]) => rel.startsWith('deploy/monitoring/')).flatMap(([rel, text]) => [
    ...(/log_id\(\\?"docker\\?"\)/.test(text) ? [`${rel} mentions log_id("docker")`] : []),
    ...(text.includes('gce_instance') ? [`${rel} mentions gce_instance`] : []),
    ...monitoringFilters(rel, text).flatMap(filterTargetProblems),
  ]);
}

function filterTargetProblems({ where, filter, kind }: MonitoringFilter): string[] {
  if (kind === 'log' && !filter.startsWith(`${CLOUD_RUN_SERVER_SELECTOR} AND `) && !filter.startsWith(PURGE_JOB_SELECTOR)) {
    return [`${where} watches neither the whim-server revision's stdout nor the purge job: ${filter}`];
  }
  if (kind === 'threshold' && filter.includes('metric.type="logging.googleapis.com/user/') && !filter.includes('resource.type="cloud_run_revision"')) {
    return [`${where} watches a log metric off the Cloud Run revision: ${filter}`];
  }
  return [];
}

function monitoringTargetTests(files: ReadonlyMap<string, string>): void {
  section("Deploy artifacts: the alerts watch the Cloud Run service's logs (#138)");
  const monitoring = [...files.keys()].filter((rel) => rel.startsWith('deploy/monitoring/'));
  check('deploy/monitoring holds the log metric and the log-matching policies', ['metric-whim-terminal-failures.json', 'policy-report.json', 'policy-device-error.json', 'policy-credit-exhausted.json', 'policy-credit-low.json', 'policy-provider-breaker-open.json', 'policy-terminal-failures.json'].every((name) => monitoring.includes(`deploy/monitoring/${name}`)), monitoring.join(', '));
  checkClean('no monitoring file mentions log_id("docker") or gce_instance, and every log filter watches the Cloud Run service', monitoringTargetProblems(files));
  const deviceError = files.get('deploy/monitoring/policy-device-error.json') ?? '';
  const escapedSelector = CLOUD_RUN_SERVER_SELECTOR.replaceAll('"', '\\"');
  checkCaught('  red: the VM-era Docker selector back in a policy fails', monitoringTargetProblems(withFile(files, 'deploy/monitoring/policy-device-error.json', plant(deviceError, escapedSelector, 'log_id(\\"docker\\")'))), 'mentions log_id("docker")');
  checkCaught('  red: a log filter on every Cloud Run service\'s stdout fails', monitoringTargetProblems(withFile(files, 'deploy/monitoring/policy-device-error.json', plant(deviceError, ' AND resource.labels.service_name=\\"whim-server\\"', ''))), 'watches neither the whim-server revision');
  const threshold = files.get('deploy/monitoring/policy-terminal-failures.json') ?? '';
  checkCaught('  red: the terminal-failure threshold back on gce_instance fails', monitoringTargetProblems(withFile(files, 'deploy/monitoring/policy-terminal-failures.json', plant(threshold, 'cloud_run_revision', 'gce_instance'))), 'mentions gce_instance');
}

async function alertFilterTests(): Promise<void> {
  section('Deploy artifacts: the log-based alerts match the lines the real server writes');
  const lines = await realAlertSourceLines();
  const matching = (filter: string): Array<Record<string, unknown>> => lines.filter((line) => filterMatches(filter, line));

  const report = policyFile('policy-report.json').conditions[0]?.conditionMatchedLog;
  const reportFilter = report?.filter ?? '';
  const reportLines = matching(reportFilter);
  eq('the report alert matches exactly the one "report accepted" line a report writes', reportLines.map((line) => line.msg), ['report accepted']);
  const extractors = Object.entries(report?.labelExtractors ?? {});
  const extracted = Object.fromEntries(extractors.map(([label, rule]) => [label, reportLines[0]?.[/^EXTRACT\(jsonPayload\.(\w+)\)$/.exec(rule)?.[1] ?? '']]));
  eq('  ... and its email carries only that line\'s report id and reason', extracted, { reportId: reportLines[0]?.reportId, reason: 'offensive' });
  const labelsUsed = [...policyFile('policy-report.json').documentation.content.matchAll(/\$\{log\.extracted_label\.(\w+)\}/g)].map((match) => match[1]);
  check('  ... and its text names no label it does not extract', labelsUsed.length > 0 && labelsUsed.every((label) => extractors.some(([name]) => name === label)), JSON.stringify(labelsUsed));
  check('  ... none of which holds the note, app name, prompt or source', !JSON.stringify(extracted).includes('MARKER'), JSON.stringify(extracted));
  eq('  red: the same filter on another scope matches nothing', matching(plant(reportFilter, 'scope="report"', 'scope="reports"')).length, 0);

  const deviceFilter = policyFile('policy-device-error.json').conditions[0]?.conditionMatchedLog?.filter ?? '';
  eq('the device-error alert matches the error diagnostic and not the warning', matching(deviceFilter).map((line) => line.msg), ['error probe']);
  eq('  red: at WARNING it would match both', matching(deviceFilter.replace('severity>=ERROR', 'severity>=WARNING')).map((line) => line.msg), ['error probe', 'warn probe']);

  const failureLines = await planFailureLines();
  const failureMatching = (filter: string): Array<Record<string, unknown>> => failureLines.filter((line) => filterMatches(filter, line));
  const metricFilter = (JSON.parse(readRepoFile('deploy/monitoring/metric-whim-terminal-failures.json')) as { filter: string }).filter;
  eq('the terminal-failure metric counts exactly the one terminal failure line a failed generation writes', failureMatching(metricFilter).map((line) => line.msg), ['terminal failure']);
  eq('  red: under the VM-era log_id("docker") selector it counts nothing on Cloud Run (#138)', failureMatching(plant(metricFilter, CLOUD_RUN_SERVER_SELECTOR, 'log_id("docker")')).length, 0);
  eq('  red: on another Cloud Run service it counts nothing', failureMatching(plant(metricFilter, 'service_name="whim-server"', 'service_name="whim-site"')).length, 0);
  eq("  ... and the runbook's query narrowed to plan_failed finds that line", failureMatching(runbookTerminalFailureFilter('plan_failed')).map((line) => line.msg), ['terminal failure']);
  eq('  red: narrowed to another code it finds nothing', failureMatching(runbookTerminalFailureFilter('repair_exhausted')).length, 0);
  check("  ... and no line of that generation names the model's screen", failureLines.length > 0 && failureLines.every((line) => !JSON.stringify(line).includes('Lisbon')));

  const creditLines = await creditAlertSourceLines();
  const creditMatching = (filter: string): Array<Record<string, unknown>> => creditLines.filter((line) => filterMatches(filter, line));
  const creditConditions = policyFile('policy-credit-exhausted.json').conditions;
  eq("the credit-exhausted alert has exactly one condition (a log-matching alert policy allows only one)", creditConditions.length, 1);
  const creditFilter = creditConditions[0]?.conditionMatchedLog?.filter ?? '';
  eq(
    "its single condition matches both budget_exhausted refusals (below the floor, and a 402 on the safety check), any model call that found the credit gone (402, or a spent key limit's 403) and the mid-generation 402, and nothing else, a full in-flight budget's 402 included",
    creditMatching(creditFilter).map((line) => ({ request: line.error, 'model call': `model call ${String(line.status)}` })[String(line.msg)] ?? line.msg).sort((a, b) => String(a).localeCompare(String(b))),
    ['budget_exhausted', 'budget_exhausted', 'model call 402', 'model call 403', 'provider credit exhausted'],
  );
  await creditLowAlertTests();
  const breakerLines = await providerBreakerAlertSourceLines();
  const breakerMatching = (filter: string): Array<Record<string, unknown>> => breakerLines.filter((line) => filterMatches(filter, line));
  const breakerConditions = policyFile('policy-provider-breaker-open.json').conditions;
  eq('the provider-breaker alert has exactly one condition', breakerConditions.length, 1);
  const breakerFilter = breakerConditions[0]?.conditionMatchedLog?.filter ?? '';
  const breakerPolicy = policyFile('policy-provider-breaker-open.json');
  eq('  ... at most one email an hour', breakerPolicy.alertStrategy?.notificationRateLimit?.period, '3600s');
  const operatingDocs = readRepoFile('docs/deploy.md');
  check(
    '  ... and docs/deploy.md names the alert and its three settings',
    [breakerPolicy.displayName, 'WHIM_PROVIDER_BREAKER_FAILURES', 'WHIM_PROVIDER_BREAKER_WINDOW_MS', 'WHIM_PROVIDER_BREAKER_COOLDOWN_MS'].every((name) => operatingDocs.includes(name)),
  );
  eq(
    'its filter matches the line the breaker writes when it opens and again when a failed probe re-opens it, not the probe failure or the close',
    breakerMatching(breakerFilter).map((line) => line.msg),
    [PROVIDER_BREAKER_OPEN_MESSAGE, PROVIDER_BREAKER_OPEN_MESSAGE],
  );
  check(
    '  red: a filter on the breaker\'s scope alone is not discriminating — it also catches the probe failure and the close',
    breakerMatching(`${CLOUD_RUN_SERVER_SELECTOR} AND jsonPayload.scope="provider-breaker"`).length === 4,
    JSON.stringify(breakerLines.map((line) => line.msg)),
  );
  const weakerFilter = `${CLOUD_RUN_SERVER_SELECTOR} AND jsonPayload.status=503`;
  check(
    '  red: a status=503-only filter is not discriminating — it also catches the policy_unavailable refusal, which shares 503 with budget_exhausted',
    creditMatching(weakerFilter).some((line) => line.error === 'policy_unavailable'),
    JSON.stringify(creditMatching(weakerFilter).map((line) => line.error)),
  );
}

/** The "credit running low" alert against the lines the real credit check writes: a low balance, then
 *  one unreadable for its whole limit. */
async function creditLowAlertTests(): Promise<void> {
  const capture = captureLogs();
  let now = 0;
  let credits: CreditTransport['lookupCredits'] = async () => creditsResponse(3);
  const transport: CreditTransport = {
    lookupKey: async () => ({ status: 200, bodyText: JSON.stringify({ data: { limit_remaining: null } }) }),
    lookupCredits: () => credits(),
  };
  const checkOnce = (): Promise<unknown> => checkCredit({ transport, clock: () => now, ttlMs: 1, floorUsd: 0.5, balanceFloorUsd: 1, balanceAlertUsd: 5, logger: serverLog });
  try {
    invalidateCreditCache();
    await checkOnce();
    credits = healthyCredits;
    now += 1;
    await checkOnce();
    credits = () => Promise.reject(new Error('timeout'));
    now += 1;
    await checkOnce();
    now += BALANCE_UNREADABLE_MS;
    await checkOnce();
  } finally {
    capture.stop();
    invalidateCreditCache();
  }
  const policy = policyFile('policy-credit-low.json');
  const filter = policy.conditions[0]?.conditionMatchedLog?.filter ?? '';
  eq('the credit-low alert matches the low balance and the unreadable one, and no healthy or first-failure check', capture.records.filter((line) => filterMatches(filter, line)).map((line) => line.msg), [BALANCE_LOW_MESSAGE, BALANCE_UNREADABLE_MESSAGE]);
  eq('  ... at most one email a day', policy.alertStrategy?.notificationRateLimit?.period, '86400s');
  check('  ... and docs/deploy.md names it', readRepoFile('docs/deploy.md').includes(policy.displayName));
}

function provisionMonitoringTests(): void {
  section('Deploy scripts: provision.sh alerts, budget, snapshots and source maps (developer-observability D10)');
  const policyFiles = fs.readdirSync(path.join(ROOT, 'deploy', 'monitoring')).filter((name) => /^policy-.*\.json$/.test(name));

  const first = provisionAgainst(NOTHING_PROVISIONED);
  eq('a first provision run succeeds', first.status, 0);
  const created = (pattern: RegExp): number => first.calls.filter((line) => pattern.test(line)).length;
  eq(
    '  ... creating the channel, the uptime check, the log metric, every policy, the budget, the bucket and the snapshot schedule',
    [created(/ beta monitoring channels create /), created(/ monitoring uptime create /), created(/ logging metrics create /), created(/ monitoring policies create /), created(/ billing budgets create /), created(/ storage buckets create gs:\/\/anycognition-whim-sourcemaps /), created(/ resource-policies create snapshot-schedule /), created(/ disks add-resource-policies whim-data /)],
    [1, 1, 1, policyFiles.length, 1, 1, 1, 1],
  );
  const channel = first.files.get('channel-email.json');
  eq('  ... the channel emails WHIM_ALERT_EMAIL', (channel?.labels as Record<string, unknown> | undefined)?.email_address, PROVISION_VALUES.WHIM_ALERT_EMAIL);
  const policies = [...first.files].filter(([name]) => name.startsWith('policy-'));
  check(
    '  ... every policy notifies exactly the channel the run created',
    policies.length === policyFiles.length && policies.every(([, policy]) => JSON.stringify(policy.notificationChannels) === JSON.stringify([CHANNEL_NAME])),
    JSON.stringify(policies.map(([, policy]) => policy.notificationChannels)),
  );
  check('  ... the API-down policy watches the uptime check the run created', JSON.stringify(first.files.get('policy-api-down.json')).includes(`check_id=\\"${UPTIME_NAME.split('/').at(-1)}\\"`));
  const uptimeCall = callMatching(first.calls, / monitoring uptime create /);
  const regions = /--regions (\S+)/.exec(uptimeCall)?.[1]?.split(',') ?? [];
  check(`  ... the uptime check probes https://${API_HOST}/health every 5 minutes from at least three regions`, uptimeCall.includes(`host=${API_HOST},`) && uptimeCall.includes('--protocol https') && /--path \/health(?!\S)/.test(uptimeCall) && uptimeCall.includes('--period 5') && regions.length >= 3, uptimeCall);
  const uptimeUpdateProblems = (library?: string): string[] => {
    const oldCheck = `${/ monitoring uptime create (.+?) --resource-type/.exec(callMatching(first.calls, / monitoring uptime create /))?.[1] ?? ''}\\t${UPTIME_NAME}\\t${'0'.repeat(40)}\\t${API_HOST}\\n`;
    const updated = provisionAgainst([['*monitoring uptime list-configs*', 0, oldCheck], ...stateAfter(first)], PROVISION_VALUES, library, 'lib.sh');
    const updateCall = callMatching(updated.calls, / monitoring uptime update /);
    if (updated.status !== 0) return [`provision failed: ${updated.stderr}`];
    // Its own problem: a run whose update call vanished must not pass as one that dropped --path.
    if (updateCall === '') return ['provision made no uptime update call'];
    return /--path \/health(?!\S)/.test(updateCall) ? [] : [`the uptime update call does not carry --path /health: ${updateCall}`];
  };
  checkClean('  ... an existing uptime check with a stale spec is updated in place, carrying --path /health', uptimeUpdateProblems());
  const librarySource = readRepoFile('deploy/lib.sh');
  checkCaught('  red: an uptime update that omits --path fails', uptimeUpdateProblems(plant(librarySource, 'monitoring uptime update "${uptime_name##*/}" "${uptime_settings[@]}"', 'monitoring uptime update "${uptime_name##*/}" --period "$uptime_period_minutes"')), 'does not carry --path /health');
  checkCaught('  red: a stale uptime check that is left as it is fails', uptimeUpdateProblems(plant(librarySource, '"$ROW_SPEC" != "$uptime_spec"', '"$ROW_SPEC" == never')), 'made no uptime update call');
  const budgetCall = callMatching(first.calls, / billing budgets create /);
  check(
    '  ... the budget covers WHIM_MONTHLY_BUDGET on WHIM_BILLING_ACCOUNT at 50, 90 and 100 %, emailing the channel',
    budgetCall.includes(`--billing-account ${PROVISION_VALUES.WHIM_BILLING_ACCOUNT}`) && ['0.5', '0.9', '1.0'].every((percent) => budgetCall.includes(`--threshold-rule percent=${percent}`)) && budgetCall.includes(`--notifications-rule-monitoring-notification-channels ${CHANNEL_NAME}`),
    budgetCall,
  );
  checkClean("  ... in the billing account's own currency, read from the account", budgetCurrencyProblems(first, PROVISION_VALUES.WHIM_MONTHLY_BUDGET));
  const provisionScript = readRepoFile('deploy/provision.sh');
  const hardcodedUsd = provisionAgainst(NOTHING_PROVISIONED, PROVISION_VALUES, plant(provisionScript, '"${WHIM_MONTHLY_BUDGET}${currency}"', '"${WHIM_MONTHLY_BUDGET}USD"'));
  checkCaught('  red: a budget hardcoded in USD fails against the CAD account', budgetCurrencyProblems(hardcodedUsd, PROVISION_VALUES.WHIM_MONTHLY_BUDGET), "not 250 in the billing account's currency");
  for (const [how, rule] of [['fails', [BILLING_ACCOUNT_CURRENCY[0], 1, '']], ['answers no currency code', [BILLING_ACCOUNT_CURRENCY[0], 0, '\\n']]] as const) {
    const unread = provisionAgainst([rule, ...NOTHING_PROVISIONED]);
    check(
      `  ... when reading the account's currency ${how}, provision stops naming the account, creating no budget`,
      unread.status === 1 && unread.stderr.includes(PROVISION_VALUES.WHIM_BILLING_ACCOUNT) && unread.stderr.includes('currency') && !unread.calls.some((line) => / billing budgets (?:create|update) /.test(line)),
      `${unread.stderr}\n${unread.calls.join(' / ')}`,
    );
  }
  const logBucketCall = callMatching(first.calls, / logging buckets create whim-logs /);
  check(
    '  ... logs are stored in the region: a 30-day whim-logs bucket there, the _Default sink pointed at it, the global bucket cut to 1 day',
    logBucketCall.includes('--location northamerica-northeast1') && logBucketCall.includes('--retention-days 30')
      && callMatching(first.calls, / logging sinks update _Default /).includes(REGIONAL_LOG_DESTINATION)
      && callMatching(first.calls, / logging buckets update _Default /).includes('--location global --retention-days 1'),
    first.calls.filter((line) => / logging (?:buckets|sinks) /.test(line)).join(' / '),
  );
  check('  ... the source-map bucket is private', /storage buckets create \S+ .*--uniform-bucket-level-access --public-access-prevention/.test(callMatching(first.calls, / storage buckets create /)));

  // specs/server-observability "Rerunning provisioning is a no-op".
  const second = provisionAgainst(stateAfter(first));
  eq('a second run against what the first created succeeds', second.status, 0);
  eq('  ... planning no change: no create, update or attach', second.calls.filter((line) => CHANGING_CALL.test(line)), []);
  check('  ... and saying each resource is unchanged', (second.stdout.match(/^unchanged /gm) ?? []).length >= policyFiles.length + 5, second.stdout);

  const newEmail = provisionAgainst(stateAfter(first), { ...PROVISION_VALUES, WHIM_ALERT_EMAIL: 'someone-else@example.test' });
  eq('a rerun with a new alert address updates the one channel in place and nothing else', newEmail.calls.filter((line) => CHANGING_CALL.test(line)).map((line) => / (beta monitoring channels update) /.exec(line)?.[1] ?? line), ['beta monitoring channels update']);
  const newBudget = provisionAgainst(stateAfter(first), { ...PROVISION_VALUES, WHIM_MONTHLY_BUDGET: '400' });
  const budgetChanges = newBudget.calls.filter((line) => CHANGING_CALL.test(line));
  check('a rerun with a new monthly amount updates the one budget to it and nothing else', budgetChanges.length === 1 && budgetChanges[0]!.includes(`billing budgets update ${BUDGET_NAME} `), budgetChanges.join(' / '));
  checkClean("  ... in the billing account's currency", budgetCurrencyProblems(newBudget, '400'));

  const duplicated = stateAfter(first).map((rule): StubRule => (rule[0] === '*monitoring policies list*' ? [rule[0], rule[1], `${rule[2] ?? ''}${(rule[2] ?? '').split('\\n')[0]}\\n`] : rule));
  const pages = readFiles(BACKUP_SENTENCES.map(([rel]) => rel));
  checkClean('both privacy pages say deleted records stay in disk backups for as long as the snapshot schedule keeps them', backupWordingProblems(provisionScript, pages));
  checkCaught('  red: a longer snapshot retention contradicts the pages', backupWordingProblems(plant(provisionScript, 'SNAPSHOT_KEEP_DAYS=14', 'SNAPSHOT_KEEP_DAYS=30'), pages), 'snapshots are kept 30 days');
  checkCaught('  red: a French page without the sentence fails', backupWordingProblems(provisionScript, withFile(pages, 'deploy/site/fr/privacy.html', '')), 'fr/privacy.html says backups keep deleted records for an unstated time');

  const twice = provisionAgainst(duplicated);
  check('a policy display name held by two policies refuses, naming it, rather than guessing which to update', twice.status === 1 && twice.stderr.includes('two resources are named'), twice.stderr);
}

/** A package runner that installs what it runs: `npx`, `bunx`, `npm exec`, `npm x`, `pnpm dlx` or
 *  `yarn dlx`, at the start of a line or after whitespace, a shell separator, a backtick or a quote. */
const PACKAGE_RUNNER = /(?:^|[\s:;&|(`"'])(npx|bunx|npm\s+exec|npm\s+x|pnpm\s+dlx|yarn\s+dlx)(?=\s|$)/;

/** Every package runner a CI workflow runs names `--package=<pkg>@<version>` (or `-p`) at the
 *  version package-lock.json resolves. The runner uses the local install when it satisfies the pin
 *  and fetches the pin otherwise, so a pin a lockfile bump left behind runs an older tool in CI
 *  than every local gate runs (CI's knip 6.16.1 against the lockfile's 6.47.0). A runner with no
 *  pinned package fails closed: it runs whatever a bare name resolves to.
 *
 *  Reads only `.github/workflows/*.yml`. The Playwright installs in deploy/Dockerfile and
 *  .devcontainer/Dockerfile are the other `npx` pins; `toolingPlaywrightTests` guards them
 *  against the lockfile's Playwright. */
function workflowNpxProblems(workflows: ReadonlyMap<string, string>, lockedVersion: (pkg: string) => string | undefined): string[] {
  const problems: string[] = [];
  for (const [rel, text] of workflows) {
    text.split('\n').forEach((line, index) => {
      const runner = line.trim().startsWith('#') ? undefined : PACKAGE_RUNNER.exec(line)?.[1]?.replace(/\s+/g, ' ');
      if (runner === undefined) return;
      const where = `${rel}:${index + 1}`;
      const specs = [...line.matchAll(/(?:--package[= ]|(?<=\s)-p\s+)(\S+)/g)].map((match) => match[1]!);
      if (specs.length === 0) problems.push(`${where}: ${runner} runs without a --package=<pkg>@<version> pin`);
      for (const spec of specs) {
        const at = spec.lastIndexOf('@');
        const [pkg, version] = at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, '(none)'];
        const locked = lockedVersion(pkg);
        if (locked === undefined) problems.push(`${where}: ${runner} installs ${pkg}, which package-lock.json does not resolve`);
        else if (version !== locked) problems.push(`${where}: ${runner} installs ${pkg}@${version}, the lockfile resolves ${locked}`);
      }
    });
  }
  return problems;
}

function toolingNpxPinTests(): void {
  section('Tooling: CI npx pins follow the lockfile');
  const lock = JSON.parse(readRepoFile('package-lock.json')) as { packages: Record<string, { version?: string }> };
  const lockedVersion = (pkg: string): string | undefined => lock.packages[`node_modules/${pkg}`]?.version;
  const workflows = readFiles(listFilesUnder('.github/workflows').filter((rel) => /\.ya?ml$/.test(rel)));
  const ci = '.github/workflows/invariants.yml';
  const text = workflows.get(ci) ?? '';
  const knip = lockedVersion('knip');
  const openspec = lockedVersion('@fission-ai/openspec');
  check('setup: the CI workflow is among the workflows read, and the lockfile resolves knip and openspec', text.includes('runs-on:') && knip !== undefined && openspec !== undefined);
  checkClean('every npx in a CI workflow pins the version package-lock.json resolves', workflowNpxProblems(workflows, lockedVersion));
  const runs = (line: string): Map<string, string> => withFile(workflows, ci, `${text}      - run: ${line}\n`);
  checkCaught('  red: the knip pin a lockfile bump left behind fails', workflowNpxProblems(runs('npx --ignore-scripts --package=knip@6.16.1 knip'), lockedVersion), `npx installs knip@6.16.1, the lockfile resolves ${knip}`);
  checkCaught('  red: a stale scoped pin fails', workflowNpxProblems(runs('npx --ignore-scripts --package=@fission-ai/openspec@0.0.1 openspec validate'), lockedVersion), `npx installs @fission-ai/openspec@0.0.1, the lockfile resolves ${openspec}`);
  checkCaught('  red: a pin with no version fails', workflowNpxProblems(runs('npx --ignore-scripts --package=knip knip'), lockedVersion), `npx installs knip@(none), the lockfile resolves ${knip}`);
  checkCaught('  red: an npx with no pinned package fails closed', workflowNpxProblems(runs('npx knip'), lockedVersion), 'npx runs without a --package=<pkg>@<version> pin');
  checkCaught('  red: a package the lockfile does not resolve fails closed', workflowNpxProblems(runs('npx --ignore-scripts --package=whim-not-a-dependency@1.0.0 tool'), lockedVersion), 'npx installs whim-not-a-dependency, which package-lock.json does not resolve');
  checkClean('  a matching pin passes', workflowNpxProblems(runs(`npx --ignore-scripts --package=knip@${knip} knip`), lockedVersion));
  checkClean('  a matching npm exec pin passes', workflowNpxProblems(runs(`npm exec --package=knip@${knip} -- knip`), lockedVersion));
  checkClean('  npm commands that run no fetched package pass', workflowNpxProblems(runs('npm ci && npm run build && npm exec-not-a-runner'), lockedVersion));
  checkCaught('  red: a stale npm exec pin fails', workflowNpxProblems(runs('npm exec --package=knip@6.16.1 -- knip'), lockedVersion), `npm exec installs knip@6.16.1, the lockfile resolves ${knip}`);
  checkCaught('  red: an unpinned npm exec fails closed', workflowNpxProblems(runs('npm exec knip'), lockedVersion), 'npm exec runs without a --package=<pkg>@<version> pin');
  checkCaught('  red: an unpinned npm x fails closed', workflowNpxProblems(runs('npm x knip'), lockedVersion), 'npm x runs without a --package=<pkg>@<version> pin');
  checkCaught('  red: an unpinned pnpm dlx fails closed', workflowNpxProblems(runs('pnpm dlx knip'), lockedVersion), 'pnpm dlx runs without a --package=<pkg>@<version> pin');
  checkCaught('  red: a stale pnpm dlx pin fails', workflowNpxProblems(runs('pnpm dlx --package=knip@6.16.1 knip'), lockedVersion), `pnpm dlx installs knip@6.16.1, the lockfile resolves ${knip}`);
  checkCaught('  red: an unpinned yarn dlx fails closed', workflowNpxProblems(runs('yarn dlx knip'), lockedVersion), 'yarn dlx runs without a --package=<pkg>@<version> pin');
  checkCaught('  red: an unpinned bunx fails closed', workflowNpxProblems(runs('bunx knip'), lockedVersion), 'bunx runs without a --package=<pkg>@<version> pin');
  checkCaught('  red: an npx after a backtick fails closed', workflowNpxProblems(runs('echo `npx knip`'), lockedVersion), 'npx runs without a --package=<pkg>@<version> pin');
  checkCaught('  red: an npx at the end of its line fails closed', workflowNpxProblems(runs('npx'), lockedVersion), 'npx runs without a --package=<pkg>@<version> pin');
  checkCaught('  red: a stale pin given with -p fails', workflowNpxProblems(runs('npx -p knip@6.16.1 knip'), lockedVersion), `npx installs knip@6.16.1, the lockfile resolves ${knip}`);
}

/** When CI runs (decision #90): every job of the workflow runs in full on a ready pull request and on
 *  a push to main, and is skipped on a draft. GitHub counts a skipped job as a passed required check,
 *  so each job's name is an expression that is the required name only when the job runs; GitHub shows
 *  the expression itself as the name of a skipped job, which is not a required name either. */
function ciTriggerProblems(workflow: string): string[] {
  const code = workflow.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
  const problems: string[] = [];
  const triggers = /^on:\n([\s\S]*?)^jobs:\n/m.exec(code)?.[1]?.trimEnd();
  if (triggers !== '  push:\n    branches: [main]\n  pull_request:\n    types: [opened, synchronize, reopened, ready_for_review]') {
    problems.push(`unexpected triggers: ${JSON.stringify(triggers)}`);
  }
  const jobs = (/^jobs:\n([\s\S]*)$/m.exec(code)?.[1] ?? '').split(/^(?= {2}[\w-]+:$)/m).filter((block) => /^ {2}[\w-]+:/.test(block));
  const ids = jobs.map((block) => /^ {2}([\w-]+):/.exec(block)![1]!);
  for (const required of ['quality-gate', 'isolation-suite']) if (!ids.includes(required)) problems.push(`no ${required} job`);
  jobs.forEach((block, index) => {
    const id = ids[index]!;
    const jobKeys = block.split('\n').filter((line) => /^ {4}\S/.test(line));
    if (!jobKeys.includes(`    name: \${{ github.event.pull_request.draft && '${id} (not run on a draft)' || '${id}' }}`)) problems.push(`${id}: a skipped run could report under the required name`);
    if (!jobKeys.includes('    if: ${{ !github.event.pull_request.draft }}')) problems.push(`${id}: not exactly the draft condition`);
    if (block.includes('continue-on-error:')) problems.push(`${id}: continue-on-error hides a failure`);
    if (/^ {6,8}(?:- )?if:/m.test(block)) problems.push(`${id}: a step is conditional`);
  });
  return problems;
}

function toolingCiTriggerTests(): void {
  section('Tooling: CI runs in full on ready pull requests and main, never on drafts');
  const ci = readRepoFile('.github/workflows/invariants.yml');
  const planted = (from: string, to: string): string[] => ciTriggerProblems(plant(ci, from, to));
  checkClean('the workflow skips drafts, runs everything otherwise, and never reports a skipped job under a required name', ciTriggerProblems(ci));
  checkCaught('  red: a run that marking a PR ready does not start fails', planted(', ready_for_review]', ']'), 'unexpected triggers');
  checkCaught('  red: a push trigger on staging branches fails', planted('branches: [main]', 'branches: [main, "integration/**"]'), 'unexpected triggers');
  checkCaught('  red: a path filter fails', planted('    branches: [main]\n', "    branches: [main]\n    paths-ignore: ['docs/**']\n"), 'unexpected triggers');
  checkCaught('  red: a job with a fixed name fails', planted("github.event.pull_request.draft && 'quality-gate (not run on a draft)' || 'quality-gate'", "'quality-gate'"), 'quality-gate: a skipped run could report under the required name');
  checkCaught('  red: a job that runs on drafts fails', planted('    if: ${{ !github.event.pull_request.draft }}\n', ''), 'quality-gate: not exactly the draft condition');
  checkCaught('  red: a failure-swallowing job fails', planted('  isolation-suite:\n', '  isolation-suite:\n    continue-on-error: true\n'), 'isolation-suite: continue-on-error hides a failure');
  checkCaught('  red: a failure-swallowing step fails', planted('        run: npm run invariants\n', '        continue-on-error: true\n        run: npm run invariants\n'), 'isolation-suite: continue-on-error hides a failure');
  checkCaught('  red: a conditional step fails', planted('        run: npm run invariants\n', '        if: false\n        run: npm run invariants\n'), 'isolation-suite: a step is conditional');
  checkCaught('  red: a renamed required job fails', planted('  isolation-suite:\n', '  isolation:\n'), 'no isolation-suite job');
}

const NATIVE_BUILD_TRIGGERS = `  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
    paths:
      - package.json
      - package-lock.json
      - 'android/**'
      - 'ios/**'
      - 'src/native/**'
      - 'patches/**'
      - Gemfile
      - Gemfile.lock
      - release/whim-release.xcconfig
      - .github/workflows/native-builds.yml
  schedule:
    - cron: '17 4 * * 1'
  workflow_dispatch:`;

/** The command lines that make each native job a build, each as a whole line so nothing appended to
 *  one can swallow its exit code. */
const NATIVE_BUILD_COMMANDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['android-build', ['./gradlew :app:assembleOffline -Dorg.gradle.java.home="$JAVA_HOME"']],
  ['ios-build', [
    'bundle exec pod install --deployment --project-directory=ios',
    'xcodebuild -workspace Whim.xcworkspace -scheme Whim -configuration Release -sdk iphonesimulator -derivedDataPath build/sim ARCHS=arm64 CODE_SIGNING_ALLOWED=NO -quiet build',
  ]],
]);

/** The workflow that compiles both phone apps: it starts on a ready pull request that touches a
 *  native build input, weekly and by hand, cancels only a superseded run of the same pull request,
 *  can read the repository and nothing else, and is never a required check (it is path-filtered, so
 *  a required one would stay unreported and block the merge). */
function nativeBuildCiProblems(workflow: string): string[] {
  const code = workflow.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
  const problems: string[] = [];
  const topLevel = (key: string): string | undefined => new RegExp(`^${key}:\\n((?: .*\\n|\\n)*)`, 'm').exec(code)?.[1]?.trimEnd();
  if (topLevel('on') !== NATIVE_BUILD_TRIGGERS) problems.push(`unexpected triggers: ${JSON.stringify(topLevel('on'))}`);
  if (topLevel('permissions') !== '  contents: read' || /^ +permissions:/m.test(code)) problems.push('permissions are not exactly contents: read');
  if (topLevel('concurrency') !== '  group: native-builds-${{ github.event.pull_request.number || github.run_id }}\n  cancel-in-progress: true') problems.push('concurrency does not cancel exactly the superseded runs of one pull request');
  if (/\bsecrets\b/.test(code)) problems.push('reads a secret');
  for (const [, action, ref] of code.matchAll(/\buses: ([^@\s]+)@(\S+)/g)) {
    if (!action!.startsWith('actions/') && !/^[0-9a-f]{40}$/.test(ref!)) problems.push(`${action} is not pinned to a commit`);
  }
  if (/\bnpm ci\b(?! --ignore-scripts$)/m.test(code)) problems.push('npm ci runs dependency lifecycle scripts');
  const jobs = (/^jobs:\n([\s\S]*)$/m.exec(code)?.[1] ?? '').split(/^(?= {2}[\w-]+:$)/m).filter((block) => /^ {2}[\w-]+:/.test(block));
  const ids = jobs.map((block) => /^ {2}([\w-]+):/.exec(block)![1]!);
  if (ids.join() !== [...NATIVE_BUILD_COMMANDS.keys()].join()) problems.push(`unexpected jobs: ${ids.join()}`);
  jobs.forEach((block, index) => {
    const id = ids[index]!;
    const lines = block.split('\n');
    if (!lines.includes('    if: ${{ !github.event.pull_request.draft }}')) problems.push(`${id}: not exactly the draft condition`);
    if (lines.some((line) => /^ {4}name:/.test(line))) problems.push(`${id}: a job name could take a required check's name`);
    if (!/^ {4}timeout-minutes: \d+$/m.test(block)) problems.push(`${id}: no timeout`);
    if (block.includes('continue-on-error:')) problems.push(`${id}: continue-on-error hides a failure`);
    if (/^ {6,8}(?:- )?if:/m.test(block)) problems.push(`${id}: a step is conditional`);
    for (const command of NATIVE_BUILD_COMMANDS.get(id) ?? []) if (!lines.includes(`        run: ${command}`)) problems.push(`${id}: does not run ${command}`);
  });
  return problems;
}

function toolingNativeBuildCiTests(): void {
  section('Tooling: CI compiles both phone apps, unsigned, outside the required checks');
  const ci = readRepoFile('.github/workflows/native-builds.yml');
  const planted = (from: string, to: string): string[] => nativeBuildCiProblems(plant(ci, from, to));
  checkClean('the native workflow has its triggers, permissions, timeouts and both builds', nativeBuildCiProblems(ci));
  checkCaught('  red: a dropped path lets a native change merge unbuilt', planted("      - 'src/native/**'\n", ''), 'unexpected triggers');
  checkCaught('  red: a lost weekly run fails', planted("  schedule:\n    - cron: '17 4 * * 1'\n", ''), 'unexpected triggers');
  checkCaught('  red: a write permission fails', planted('  contents: read\n', '  contents: write\n'), 'permissions are not exactly contents: read');
  checkCaught('  red: a job that widens its own permissions fails', planted('    timeout-minutes: 45\n', '    timeout-minutes: 45\n    permissions: write-all\n'), 'permissions are not exactly contents: read');
  checkCaught('  red: cancelling across pull requests fails', planted('github.event.pull_request.number || github.run_id', 'github.ref'), 'concurrency does not cancel');
  checkCaught('  red: a secret fails', planted('    timeout-minutes: 60\n', '    timeout-minutes: 60\n    env:\n      KEY: ${{ secrets.SIGNING_KEY }}\n'), 'reads a secret');
  checkCaught('  red: a third-party action on a tag fails', nativeBuildCiProblems(ci.replace(/ruby\/setup-ruby@[0-9a-f]{40}/, 'ruby/setup-ruby@v1')), 'ruby/setup-ruby is not pinned to a commit');
  checkCaught('  red: an install that runs lifecycle scripts fails', planted('npm ci --ignore-scripts\n', 'npm ci\n'), 'npm ci runs dependency lifecycle scripts');
  checkCaught('  red: a job that runs on drafts fails', planted('    if: ${{ !github.event.pull_request.draft }}\n', ''), 'android-build: not exactly the draft condition');
  checkCaught('  red: a job renamed to a required check fails', planted('  ios-build:\n', '  ios-build:\n    name: quality-gate\n'), "ios-build: a job name could take a required check's name");
  checkCaught('  red: an unbounded job fails', planted('    timeout-minutes: 60\n', ''), 'ios-build: no timeout');
  checkCaught('  red: a swallowed Gradle failure fails', planted('"$JAVA_HOME"\n', '"$JAVA_HOME" || true\n'), 'android-build: does not run ./gradlew');
  checkCaught('  red: a pod install that may rewrite the lockfile fails', planted('pod install --deployment', 'pod install'), 'ios-build: does not run bundle exec pod install');
  checkCaught('  red: a Debug simulator build fails', planted('-configuration Release', '-configuration Debug'), 'ios-build: does not run xcodebuild');
  checkCaught('  red: a failure-swallowing job fails', planted('  ios-build:\n', '  ios-build:\n    continue-on-error: true\n'), 'ios-build: continue-on-error hides a failure');
  checkCaught('  red: a conditional build step fails', planted('        working-directory: ios\n', '        if: false\n        working-directory: ios\n'), 'ios-build: a step is conditional');
  checkCaught('  red: a missing platform fails', nativeBuildCiProblems(ci.slice(0, ci.indexOf('  ios-build:\n'))), 'unexpected jobs: android-build');
}

function toolingPlaywrightTests(playwrightVersion: string, seccompFiles: readonly string[]): void {
  section('Tooling: Playwright version sites');
  const rels = ['.devcontainer/devcontainer.json', '.devcontainer/run-loop.sh', '.devcontainer/Dockerfile', '.github/workflows/invariants.yml'];
  const files = new Map(rels.map((rel) => [rel, readRepoFile(rel)]));
  const problems = (map: ReadonlyMap<string, string>): string[] => devcontainerPlaywrightProblems(map, playwrightVersion, seccompFiles);
  const stale = '9.99.9';
  const staleSeccomp = (rel: string): Map<string, string> => withFile(files, rel, (files.get(rel) ?? '').replaceAll(playwrightVersion, stale));
  checkClean('the devcontainer, its run-loop, its Dockerfile and the CI workflow all carry the lockfile Playwright version and a vendored seccomp profile', problems(files));
  checkCaught('  red: a devcontainer.json seccomp path on another version fails', problems(staleSeccomp('.devcontainer/devcontainer.json')), '.devcontainer/devcontainer.json: seccomp profile version is 9.99.9');
  checkCaught('  red: a run-loop.sh seccomp path on another version fails', problems(staleSeccomp('.devcontainer/run-loop.sh')), '.devcontainer/run-loop.sh: seccomp profile version is 9.99.9');
  checkCaught('  red: a lockfile Playwright with no vendored seccomp profile fails', devcontainerPlaywrightProblems(files, playwrightVersion, []), `.devcontainer/run-loop.sh: deploy/seccomp/chromium-playwright-${playwrightVersion}.json is not vendored`);
  checkCaught('  red: a devcontainer Dockerfile install on another version fails', problems(staleSeccomp('.devcontainer/Dockerfile')), '.devcontainer/Dockerfile: the image pins playwright@9.99.9');
  checkCaught('  red: a CI install on another version fails', problems(withFile(files, '.github/workflows/invariants.yml', plant(files.get('.github/workflows/invariants.yml') ?? '', `--package=playwright@${playwrightVersion}`, `--package=playwright@${stale}`))), '.github/workflows/invariants.yml: the image pins playwright@9.99.9');
  checkCaught('  red: a CI cache key on another version fails', problems(withFile(files, '.github/workflows/invariants.yml', plant(files.get('.github/workflows/invariants.yml') ?? '', `-${playwrightVersion}\n`, `-${stale}\n`))), '.github/workflows/invariants.yml: browser cache key version is 9.99.9');
  checkCaught('  red: a devcontainer.json without a seccomp path fails closed', problems(withFile(files, '.devcontainer/devcontainer.json', '{}')), '.devcontainer/devcontainer.json: no seccomp profile version found');
  checkCaught('  red: a run-loop.sh without a seccomp path fails closed', problems(withFile(files, '.devcontainer/run-loop.sh', '')), '.devcontainer/run-loop.sh: no seccomp profile version found');
  checkCaught('  red: a Dockerfile without a pinned install fails closed', problems(withFile(files, '.devcontainer/Dockerfile', '')), '.devcontainer/Dockerfile: the image installs no pinned playwright');
  checkCaught('  red: a workflow without the install or cache key fails closed', problems(withFile(files, '.github/workflows/invariants.yml', '')), '.github/workflows/invariants.yml: no browser cache key version found');
}

// ---------------------------------------------------------------------------------------------

function imageTests(files: ReadonlyMap<string, string>, playwrightVersion: string): void {
  section('Deploy artifacts: image');
  const dockerfile = files.get('deploy/Dockerfile') ?? '';
  checkClean('the Dockerfile pins every base by digest, pins Playwright to the lockfile, runs non-root and copies no env file', dockerfileProblems(dockerfile, playwrightVersion));
  checkCaught('  red: a root final user fails', dockerfileProblems(plant(dockerfile, 'USER 10001:10001', 'USER root'), playwrightVersion), 'not a fixed non-root uid');
  const loadtestDockerfile = files.get('deploy/loadtest/Dockerfile') ?? '';
  checkClean('the load-test Dockerfile pins its build base by digest and builds its runtime on the SERVER_IMAGE build arg', loadtestDockerfileProblems(loadtestDockerfile));
  checkCaught('  red: an unpinned load-test build base fails', loadtestDockerfileProblems(plant(loadtestDockerfile, /@sha256:[0-9a-f]{64}/.exec(loadtestDockerfile)?.[0] ?? '', '')), 'is not pinned by digest');
  checkCaught('  red: a runtime base with a default tag fails', loadtestDockerfileProblems(plant(loadtestDockerfile, 'ARG SERVER_IMAGE', 'ARG SERVER_IMAGE=node:latest')), 'FROM ${SERVER_IMAGE}');
  checkClean('.dockerignore keeps env files, credentials, VCS data and node_modules out of the build context', requiredLineProblems('.dockerignore', files.get('.dockerignore') ?? '', ['.git', '**/node_modules', '**/.env', '**/.env.*', '**/*.env', '**/.tmp-bundles']));
  checkClean('.gcloudignore honours .gitignore and keeps env files out of the upload', requiredLineProblems('.gcloudignore', files.get('.gcloudignore') ?? '', ['#!include:.gitignore', '.git', '**/node_modules', '**/.env']));
  checkClean('cloudbuild.yaml builds linux/amd64 tagged with the commit SHA, with a pinned builder and no secret', cloudbuildProblems(files.get('deploy/cloudbuild.yaml') ?? ''));
  checkCaught('  red: a build-time secret fails', cloudbuildProblems(`${files.get('deploy/cloudbuild.yaml') ?? ''}availableSecrets: {}\n`), 'availableSecrets');
  const cloudbuild = files.get('deploy/cloudbuild.yaml') ?? '';
  checkCaught('  red: a second build arg fails', cloudbuildProblems(plant(cloudbuild, `      - ${COMMIT_BUILD_ARG}\n`, `      - ${COMMIT_BUILD_ARG}\n      - --build-arg=NODE_ENV=development\n`)), '--build-arg other than');
  checkCaught('  red: a commit build arg not taken from $COMMIT_SHA fails', cloudbuildProblems(plant(cloudbuild, COMMIT_BUILD_ARG, '--build-arg=WHIM_COMMIT=$_LAST_GOOD')), '--build-arg other than');
  checkCaught('  red: a build without the commit arg fails', cloudbuildProblems(plant(cloudbuild, `      - ${COMMIT_BUILD_ARG}\n`, '')), `lacks ${COMMIT_BUILD_ARG}`);
  checkClean('the runtime stage bakes the build arg into WHIM_COMMIT, "unknown" by default', commitBakeProblems(dockerfile));
  checkCaught('  red: a runtime stage that drops the ENV fails', commitBakeProblems(plant(dockerfile, 'ENV WHIM_COMMIT=$WHIM_COMMIT\n', '')), 'lacks ENV WHIM_COMMIT');
  checkClean('no deploy file outside the image build names WHIM_COMMIT', runtimeCommitProblems(files));
  checkCaught('  red: a compose environment setting WHIM_COMMIT fails', runtimeCommitProblems(withFile(files, 'deploy/compose.yaml', `${files.get('deploy/compose.yaml') ?? ''}# WHIM_COMMIT=${TAG}\n`)), 'deploy/compose.yaml names WHIM_COMMIT');
}

/** The real lockfile with every `server/node_modules/…` package moved to the root, replacing a root
 *  package of the same name: the layout npm writes when nothing the server needs conflicts. */
function hoistedLock(lock: LockPackages): Record<string, LockEntry> {
  const hoisted: Record<string, LockEntry> = Object.fromEntries(Object.entries(lock).filter(([location]) => !location.startsWith('server/node_modules/')));
  for (const [location, entry] of Object.entries(lock)) {
    if (location.startsWith('server/node_modules/')) hoisted[location.slice('server/'.length)] = entry;
  }
  return hoisted;
}

/** The real lockfile with a second, root copy of `name` that the root package `consumer` imports: the
 *  version conflict npm resolves by nesting the server's copy under server/node_modules. */
function conflictingLock(lock: LockPackages, consumer: string, name: string): Record<string, LockEntry> {
  const entry = lock[consumer];
  if (!entry || !lock[`server/node_modules/${name}`] || lock[`node_modules/${name}`]) {
    throw new Error(`setup: the conflict needs ${consumer} and server/node_modules/${name} without node_modules/${name}`);
  }
  return { ...lock, [consumer]: { ...entry, dependencies: { ...entry.dependencies, [name]: '^0.0.1' } }, [`node_modules/${name}`]: {} };
}

function imageClosureTests(files: ReadonlyMap<string, string>): void {
  section('Deploy artifacts: the image carries the production dependency closure where Node resolves it');
  const dockerfile = files.get('deploy/Dockerfile') ?? '';
  const lock = (JSON.parse(readRepoFile('package-lock.json')) as { packages: LockPackages }).packages;
  const runtimePackages = declaredRuntimePackages(path.join(ROOT, 'server'));
  const nestedCopy = 'COPY --from=deps /deps/server/node_modules ./server/node_modules\n';
  checkClean(
    'every runtime package in server/package.json, and everything it imports, resolves from /app/server to the copy npm installed (package-lock.json layout through the Dockerfile COPYs)',
    imageClosureProblems(dockerfile, lock, runtimePackages),
  );
  // A later re-resolution may move packages between the root and server/node_modules: the same
  // Dockerfile must carry the layouts npm can write, not just today's.
  const conflicting = conflictingLock(lock, 'node_modules/hono', 'pino');
  checkClean('the same Dockerfile carries a layout where the root holds another version of a package the server nests', imageClosureProblems(dockerfile, conflicting, runtimePackages));
  const hoisted = hoistedLock(lock);
  checkClean('the same Dockerfile carries a fully hoisted layout (nothing under server/node_modules)', imageClosureProblems(dockerfile, hoisted, runtimePackages));

  const onlyRoot = imageClosureProblems(plant(dockerfile, nestedCopy, ''), lock, runtimePackages);
  checkCaught('  red: copying only /deps/node_modules (the image that failed to boot) leaves pino behind', onlyRoot, 'pino (server/node_modules/pino) is not copied into the runtime image');
  checkCaught('  red: ... and the server entry cannot resolve pino', onlyRoot, 'pino, imported from the server entry (/app/server), resolves to nothing in the image');
  checkCaught(
    '  red: copying server/node_modules under ./node_modules/server fails',
    imageClosureProblems(plant(dockerfile, nestedCopy, 'COPY --from=deps /deps/server/node_modules ./node_modules/server\n'), lock, runtimePackages),
    'pino, imported from the server entry (/app/server), resolves to nothing in the image',
  );
  checkCaught(
    '  red: a runtime package the lockfile does not install fails, naming it',
    imageClosureProblems(dockerfile, lock, [...runtimePackages, 'left-pad']),
    'left-pad, imported from server, is not a production package in package-lock.json',
  );
  checkCaught(
    '  red: flattening server/node_modules into /app/node_modules overwrites the root copy in the conflicting layout',
    imageClosureProblems(plant(dockerfile, nestedCopy, 'COPY --from=deps /deps/server/node_modules /app/node_modules\n'), conflicting, runtimePackages),
    'node_modules/pino and server/node_modules/pino are both copied to /app/node_modules/pino',
  );
  checkCaught(
    '  red: without mkdir -p, the hoisted layout copies a directory npm never made',
    imageClosureProblems(plant(dockerfile, '&& mkdir -p node_modules server/node_modules \\\n', ''), hoisted, runtimePackages),
    'copies /deps/server/node_modules, which the deps stage may not create',
  );
  checkCaught(
    '  red: a copied directory without the React Native guard fails',
    imageClosureProblems(plant(dockerfile, '  && test ! -e server/node_modules/react-native', ''), lock, runtimePackages),
    'without test ! -e server/node_modules/react-native',
  );
  const nestedReact: LockPackages = {
    ...lock,
    'server/node_modules/pino': { ...lock['server/node_modules/pino'], dependencies: { ...lock['server/node_modules/pino']?.dependencies, react: '*' } },
    'server/node_modules/pino/node_modules/react': {},
  };
  checkCaught(
    '  red: React nested under a runtime package, below the guarded top level, fails',
    imageClosureProblems(dockerfile, nestedReact, runtimePackages),
    "react is in the server's production closure (server/node_modules/pino/node_modules/react)",
  );
  const exec = 'CMD ["node", "--enable-source-maps", "server/main.mjs"]';
  for (const [form, cmd] of [['a shell-form CMD', 'CMD node server/main.mjs'], ['a CMD of arguments only', 'CMD ["--enable-source-maps", "server/main.mjs"]']] as const) {
    checkCaught(`  red: ${form} fails by name`, imageClosureProblems(plant(dockerfile, exec, cmd), lock, runtimePackages), 'no exec-form CMD naming the server entry');
  }
}

function composeTests(files: ReadonlyMap<string, string>, ctx: ComposeContext): void {
  section('Deploy artifacts: compose');
  const compose = files.get('deploy/compose.yaml') ?? '';
  checkClean('compose.yaml runs the server hardened (cap_drop ALL, cap_add exactly SYS_CHROOT, seccomp, no-new-privileges, non-root, no published port) behind a digest-pinned Caddy', composeProblems(compose, ctx));
  const capAdd = '    cap_add:\n      - SYS_CHROOT\n';
  checkCaught('  red: cap_add [SYS_ADMIN] fails', composeProblems(plant(compose, capAdd, '    cap_add: [SYS_ADMIN]\n'), ctx), 'cap_add is [SYS_ADMIN]');
}

function caddyTests(files: ReadonlyMap<string, string>, maxBodyBytes: number, siteFiles: readonly string[]): void {
  section('Deploy artifacts: Caddyfile');
  const caddyfile = files.get('deploy/Caddyfile') ?? '';
  checkClean('the API site proxies with flush_interval -1, no encode, no log and no file serving; the pages site serves exactly the D21 route table', caddyfileProblems(caddyfile, maxBodyBytes, siteFiles));
  const red = (name: string, text: string, needle: string): void => checkCaught(`  red: ${name}`, caddyfileProblems(text, maxBodyBytes, siteFiles), needle);
  red('dropping flush_interval -1 fails', plant(caddyfile, '\t\tflush_interval -1\n', ''), 'flush_interval -1');
  red('dropping font-src \'self\' fails', plant(caddyfile, "; font-src 'self'\"", '"'), 'Content-Security-Policy');
  red('allowing a remote font origin fails', plant(caddyfile, "; font-src 'self'\"", "; font-src 'self' https://fonts.gstatic.com\""), 'Content-Security-Policy');
  red('dropping the / route fails', plant(caddyfile, '\thandle / {\n', '\thandle /home {\n'), 'not the D21 route table');
  red('dropping the /beta/thanks route fails', plant(caddyfile, '\thandle /beta/thanks {\n\t\trewrite * /beta-thanks.html\n', '\thandle /beta/thanks-page {\n\t\trewrite * /beta-thanks.html\n'), 'not the D21 route table');
  red('rewriting /assets/* to a page fails', plant(caddyfile, '\thandle /assets/* {\n', '\thandle /assets/* {\n\t\trewrite * /beta.html\n'), '/assets/* is not served straight');
  const cache = '\t\theader Cache-Control "public, max-age=86400"\n';
  red('dropping the assets Cache-Control fails', plant(caddyfile, cache, ''), '/assets/* sets the headers []');
  red('a longer assets cache fails', plant(caddyfile, cache, cache.replace('86400', '31536000')), 'max-age=31536000');
  const referrer = `\t\tReferrer-Policy ${PAGES_REFERRER_POLICY}\n`;
  red('dropping the pages Referrer-Policy fails', plant(caddyfile, referrer, ''), `Referrer-Policy ${PAGES_REFERRER_POLICY}`);
  red('a no-referrer pages policy (signup posts would carry Origin: null) fails', plant(caddyfile, referrer, '\t\tReferrer-Policy no-referrer\n'), `Referrer-Policy ${PAGES_REFERRER_POLICY}`);

  const cloudRunCaddyfile = files.get('deploy/cloudrun/Caddyfile') ?? '';
  checkClean('the Cloud Run pages Caddyfile, the one production runs, serves exactly the D21 route table from /srv/site with the pages CSP, nosniff and Referrer-Policy', cloudRunCaddyfileProblems(cloudRunCaddyfile, siteFiles));
  const cloudRed = (name: string, text: string, needle: string): void => checkCaught(`  red: ${name}`, cloudRunCaddyfileProblems(text, siteFiles), needle);
  cloudRed('dropping the Cloud Run assets Cache-Control fails', plant(cloudRunCaddyfile, cache, ''), '/assets/* sets the headers []');
  cloudRed('dropping the Cloud Run Referrer-Policy fails', plant(cloudRunCaddyfile, referrer, ''), `Referrer-Policy ${PAGES_REFERRER_POLICY}`);
  cloudRed('a same-origin Cloud Run policy (signup posts would carry Origin: null) fails', plant(cloudRunCaddyfile, referrer, '\t\tReferrer-Policy same-origin\n'), `Referrer-Policy ${PAGES_REFERRER_POLICY}`);
  const pageHandle = (route: string, file: string): string => `\thandle ${route} {\n\t\trewrite * /${file}\n\t\tfile_server {\n\t\t\tdisable_canonical_uris\n\t\t}\n\t}\n`;
  for (const [route, file] of [['/', 'index.html'], ['/beta/thanks', 'beta-thanks.html']] as const) {
    cloudRed(`dropping the Cloud Run ${route} route fails`, plant(cloudRunCaddyfile, pageHandle(route, file), ''), 'not the D21 route table');
  }
  cloudRed('a Cloud Run / that serves another page fails', plant(cloudRunCaddyfile, 'rewrite * /index.html', 'rewrite * /beta.html'), '/ does not rewrite to /index.html');
  cloudRed('rewriting the Cloud Run /robots.txt to a page fails', plant(cloudRunCaddyfile, '\thandle /robots.txt {\n', '\thandle /robots.txt {\n\t\trewrite * /not-found.html\n'), '/robots.txt is not served straight');
  cloudRed('a Cloud Run catch-all that answers 200 fails', plant(cloudRunCaddyfile, '\t\t\tstatus 404\n', ''), 'does not answer 404');
  cloudRed('a Cloud Run file_server that can redirect fails', plant(cloudRunCaddyfile, '\t\trewrite * /index.html\n\t\tfile_server {\n\t\t\tdisable_canonical_uris\n\t\t}\n', '\t\trewrite * /index.html\n\t\tfile_server\n'), 'it lacks disable_canonical_uris');
  cloudRed('a Cloud Run root the image does not fill fails', plant(cloudRunCaddyfile, 'root * /srv/site\n', 'root * /srv/site/current\n'), 'root is not /srv/site');
  cloudRed('a page the build does not publish fails', plant(cloudRunCaddyfile, 'rewrite * /support.html', 'rewrite * /help.html'), '/support does not rewrite to /support.html');

  checkClean("Caddy's default logger deletes the request headers and the client's address from a real reverse-proxy line", caddyLogProblems(caddyfile, CADDY_PROXY_ABORT_LINE));
  const logRed = (name: string, text: string, needle: string): void => checkCaught(`  red: ${name}`, caddyLogProblems(text, CADDY_PROXY_ABORT_LINE), needle);
  logRed('keeping the request headers ships the device id', plant(caddyfile, '\t\t\t\trequest>headers delete\n', ''), 'the X-Whim-Device value');
  logRed('keeping client_ip ships the client IP', plant(caddyfile, '\t\t\t\trequest>client_ip delete\n', ''), 'request.client_ip');
  logRed('a filter on a named logger misses the default one', plant(caddyfile, '\tlog default {', '\tlog proxy {'), 'no log for the default logger');
  logRed('a console-wrapped filter fails', plant(caddyfile, 'wrap json', 'wrap console'), 'does not wrap json');
}

/** Knobs for the stubs: `STUB_DOCKER_OK=1` answers docker with success (Docker already installed),
 *  `STUB_CURL_OK=1` lets a download succeed, `STUB_GPG_FINGERPRINT` is the fingerprint gpg reports. */
type VmStubEnv = Readonly<Partial<Record<'STUB_DOCKER_OK' | 'STUB_CURL_OK' | 'STUB_GPG_FINGERPRINT', string>>>;

/** Only stub binaries run: curl (or a refused key) stops bootstrap before disk or service operations. */
function runVmFixture(script: string, args: string[] = [], stubEnv: VmStubEnv = {}): { status: number | null; calls: string[][]; stderr: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-vm-commands-'));
  try {
    const log = path.join(dir, 'calls.jsonl');
    const stub = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.COMMAND_LOG, JSON.stringify([tool, ...args]) + '\\n');
if (tool === 'id') console.log('0');
if (tool === 'gpg') console.log(['fpr', '', '', '', '', '', '', '', '', process.env.STUB_GPG_FINGERPRINT, ''].join(':'));
if (tool === 'curl' && process.env.STUB_CURL_OK !== '1') process.exit(71);
if (tool === 'docker' && process.env.STUB_DOCKER_OK === '1') process.exit(0);
if (tool === 'docker' || args.includes('-L') || args.includes('-D')) process.exit(1);
`;
    for (const tool of ['modprobe', 'iptables', 'ip6tables', 'id', 'docker', 'apt-get', 'install', 'curl', 'gpg', 'systemctl']) {
      fs.writeFileSync(path.join(dir, tool), stub, { mode: 0o755 });
    }
    const file = path.join(dir, 'script.sh');
    fs.writeFileSync(file, script);
    const run = runFromPath('bash', [file, ...args], { encoding: 'utf8', timeout: SPAWN_HANG_MS, env: { PATH: `${dir}:/usr/bin:/bin`, COMMAND_LOG: log, ...stubEnv } });
    if (run.error) throw run.error;
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) : [];
    return { status: run.status, calls, stderr: run.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function firewallProblems(calls: string[][]): string[] {
  const problems: string[] = [];
  // eslint-disable-next-line sonarjs/no-hardcoded-ip -- security-policy destinations
  const dropped = ['169.254.169.254/32', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16'];
  for (const [tool, chain, destinations] of [
    ['iptables', 'WHIM-EGRESS', dropped],
    // eslint-disable-next-line sonarjs/no-hardcoded-ip -- metadata service security-policy address
    ['ip6tables', 'WHIM-EGRESS6', ['fd00:ec2::254/128']],
  ] as const) {
    const commands = calls.filter((call) => call[0] === tool).map((call) => call.slice(2));
    const position = (...args: string[]): number => commands.findIndex((command) => JSON.stringify(command) === JSON.stringify(args));
    const flush = position('-F', chain);
    if (position('-N', chain) < 0 || flush < 0) problems.push(`${tool}: chain must be created and flushed`);
    const rules = commands.filter((command) => command[0] === '-A' && command[1] === chain);
    const subnet = calls.find((call) => call[0] === 'iptables' && call[2] === '-D')?.[5];
    const expectedRules = [
      ['-A', chain, '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'RETURN'],
      ...(tool === 'iptables' ? [['-A', chain, '-d', subnet, '-j', 'RETURN']] : []),
      ...destinations.map((destination) => ['-A', chain, '-d', destination, '-j', 'DROP']),
      ...[['tcp', '443'], ['udp', '53'], ['tcp', '53']].map(([protocol, port]) => ['-A', chain, '-p', protocol, '--dport', port, '-j', 'RETURN']),
      ['-A', chain, '-j', 'DROP'],
    ];
    if (JSON.stringify(rules) !== JSON.stringify(expectedRules)) problems.push(`${tool}: rules allow unintended traffic or omit a required exception`);
    const flushes = commands.filter((command) => command[0] === '-F' && command[1] === chain);
    if (flushes.length !== 1 || commands.findIndex((command) => command[0] === '-A') <= flush) problems.push(`${tool}: rules must be installed after a single flush`);
    const jumps = commands.filter((command) => command[0] === '-I' && command[1] === 'DOCKER-USER');
    const expected = tool === 'iptables' ? ['-I', 'DOCKER-USER', '1', '-s', subnet, '-j', chain] : ['-I', 'DOCKER-USER', '1', '-i', 'br-+', '-j', chain];
    if (JSON.stringify(jumps) !== JSON.stringify([expected])) problems.push(`${tool}: missing or duplicate bridge jump`);
  }
  return problems;
}

function egressIpv6Tests(files: ReadonlyMap<string, string>): void {
  section('Deploy scripts: executed firewall rules');
  const egress = files.get('deploy/vm/whim-egress.sh') ?? '';
  const run = runVmFixture(egress);
  eq('firewall script succeeds against stubbed host commands', run.status, 0);
  checkClean('both families install ordered destination drops, HTTPS/DNS exceptions and a terminal drop', firewallProblems(run.calls));
}

function bootstrapDownloadTests(files: ReadonlyMap<string, string>): void {
  section('Deploy scripts: Docker signing-key download');
  const run = runVmFixture(files.get('deploy/vm/bootstrap.sh') ?? '', ['--region', 'test-region']);
  eq('bootstrap stops at the stubbed download before privileged writes', run.status, 71);
  const curl = run.calls.find((call) => call[0] === 'curl') ?? [];
  check('Docker signing key starts at HTTPS', curl.includes('https://download.docker.com/linux/debian/gpg'));
  for (const option of ['--proto', '--proto-redir']) {
    const index = curl.indexOf(option);
    check(`Docker signing key constrains ${option} to HTTPS`, index >= 0 && curl[index + 1] === '=https', JSON.stringify(curl));
  }
}

// ---------------------------------------------------------------------------------------------
// Container log age cap (legal-surface-v2 review H2): the policy deletes connection data and logs
// within 90 days, and compose.yaml rotates Docker's json-file logs by size only.

const DAY_MS = 86_400_000;
const LOG_AGE_CAP_UNIT = 'whim-log-age-cap';

/** One line as Docker's json-file driver writes it: `log`, `stream`, then `time` in RFC 3339 UTC
 *  with nanoseconds. */
function dockerLogLine(log: string, stream: 'stdout' | 'stderr', daysAgo: number): string {
  const time = new Date(Date.now() - daysAgo * DAY_MS).toISOString().replace(/Z$/, '417302Z');
  return `${JSON.stringify({ log, stream, time })}\n`;
}

/** A Caddy access-log entry and a pino server entry, the two containers' real line shapes. Pino's
 *  own `time` key sits escaped inside `log`. */
function caddyAccess(uri: string): string {
  return `${JSON.stringify({ level: 'info', ts: 1_758_700_000.25, logger: 'http.log.access', msg: 'handled request', request: { remote_ip: '198.51.100.23', proto: 'HTTP/2.0', method: 'POST', uri } })}\n`;
}

function pinoLine(msg: string): string {
  return `${JSON.stringify({ level: 30, time: 1_758_700_000_000, pid: 1, msg, req: { remoteAddress: '203.0.113.9' } })}\n`;
}

function writeAged(file: string, text: string, daysAgo: number): void {
  fs.writeFileSync(file, text);
  const at = new Date(Date.now() - daysAgo * DAY_MS);
  fs.utimesSync(file, at, at);
}

/** docker as the script sees it. Every call is logged. `inspect --format` fills each
 *  `{{ index .Config.Labels "KEY" }}` from the container's labels in STUB_DOCKER_LABELS, and fails
 *  for an unknown id (a removed container) or any other template. `compose` succeeds. */
const LOG_AGE_CAP_DOCKER_STUB = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.DOCKER_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'inspect') {
  const labels = JSON.parse(process.env.STUB_DOCKER_LABELS)[args[args.length - 1]];
  if (labels === undefined) process.exit(1);
  const text = args[args.indexOf('--format') + 1].replace(/\\{\\{ index \\.Config\\.Labels "([^"]+)" \\}\\}/g, (_, key) => labels[key] ?? '');
  if (text.includes('{{')) process.exit(3);
  console.log(text);
}
`;

/** Each fixture container's compose labels, by id: c1 is caddy with old lines in its active log, c2's
 *  lines carry no readable time, c3 is the server with only recent lines. */
const LOG_AGE_CAP_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  c1: { 'com.docker.compose.project': 'whim', 'com.docker.compose.service': 'caddy' },
  c2: { 'com.docker.compose.project': 'whim', 'com.docker.compose.service': 'unreadable-times' },
  c3: { 'com.docker.compose.project': 'whim', 'com.docker.compose.service': 'whim-server' },
};

/** Why a recreate of each fixture service other than caddy is wrong. */
const WRONGLY_RECREATED: Readonly<Record<string, string>> = {
  'unreadable-times': 'a container whose log could not be parsed was recreated',
  'whim-server': 'a service whose log is under the cap was recreated',
};

interface LogAgeCapInputs {
  readonly script: string;
  /** The Ops Agent's include_paths, as absolute globs under /var/lib/docker/containers. */
  readonly tailed: readonly string[];
  /** deploy/lib.sh's WHIM_VM_APP_DIR: where the VM's compose.yaml and .env live. */
  readonly appDir: string;
  /** Adds c4, with old lines and no labels: not a compose service, so the run must fail over it. */
  readonly unlabeled?: boolean;
}

/** The files matching `globs`, re-rooted from /var/lib/docker/containers to `root`, as bash expands them. */
function tailedFiles(globs: readonly string[], root: string): Set<string> | string {
  const prefix = '/var/lib/docker/containers/';
  const outside = globs.find((glob) => !glob.startsWith(prefix));
  if (outside !== undefined) return `the Ops Agent tails ${outside}, outside the containers directory`;
  const matched = new Set<string>();
  for (const glob of globs) {
    const run = runFromPath('bash', ['-c', 'shopt -s nullglob; for f in $1; do printf "%s\\n" "$f"; done', 'glob', path.join(root, glob.slice(prefix.length))], { encoding: 'utf8' });
    for (const file of run.stdout.split('\n').filter((line) => line !== '')) matched.add(file);
  }
  return matched;
}

/** The stand-in containers directory, as written before the run. */
interface LogAgeCapFixture {
  readonly root: string;
  /** Each container's active log with its text and inode before the run. */
  readonly active: ReadonlyMap<string, { readonly text: string; readonly inode: number }>;
  readonly staleRotated: string;
  readonly mixedRotated: string;
  readonly mixedOld: string;
  readonly mixedRecent: string;
  readonly outside: readonly string[];
}

function writeLogAgeCapFixture(root: string, unlabeled: boolean): LogAgeCapFixture {
  for (const id of ['c1', 'c2', 'c3', ...(unlabeled ? ['c4'] : [])]) fs.mkdirSync(path.join(root, id), { recursive: true });
  const container = path.join(root, 'c1');
  const oldLines = [dockerLogLine(caddyAccess('/v1/generate'), 'stderr', 100), dockerLogLine(caddyAccess('/v1/clarify'), 'stderr', 100)];
  writeAged(path.join(container, 'c1-json.log'), [...oldLines, dockerLogLine(caddyAccess('/v1/clarify'), 'stderr', 0)].join(''), 0);
  writeAged(path.join(root, 'c2', 'c2-json.log'), '{"log":"old\\n","stream":"stdout","time":"sometime"}\n{"log":"cut short', 120);
  writeAged(path.join(root, 'c3', 'c3-json.log'), dockerLogLine(pinoLine('request completed'), 'stdout', 10) + dockerLogLine('listening on 8787\n', 'stdout', 0), 0);
  if (unlabeled) writeAged(path.join(root, 'c4', 'c4-json.log'), dockerLogLine(pinoLine('booted'), 'stdout', 100), 100);
  const activeLogs = fs.readdirSync(root).map((id) => path.join(root, id, `${id}-json.log`));
  const active = new Map(activeLogs.map((log) => [log, { text: fs.readFileSync(log, 'utf8'), inode: fs.statSync(log).ino }]));
  const staleRotated = path.join(container, 'c1-json.log.2');
  writeAged(staleRotated, dockerLogLine(pinoLine('booted'), 'stdout', 125) + dockerLogLine(pinoLine('drained'), 'stdout', 120), 120);
  const mixedRotated = path.join(container, 'c1-json.log.1');
  const mixedOld = dockerLogLine(caddyAccess('/v1/rewrite'), 'stderr', 95);
  const mixedRecent = dockerLogLine(caddyAccess('/v1/report'), 'stderr', 5);
  writeAged(mixedRotated, mixedOld + mixedRecent, 5);
  const outside = [path.join(container, 'config.v2.json'), path.join(root, 'stray-json.log.1')];
  for (const file of outside) writeAged(file, dockerLogLine('not a container log\n', 'stdout', 120), 120);
  return { root, active, staleRotated, mixedRotated, mixedOld, mixedRecent, outside };
}

/** Exactly caddy is recreated, once, with the VM's compose command, and the run says so. */
function logAgeCapRecreateProblems(dockerCalls: readonly string[][], stdout: string, appDir: string): string[] {
  const problems: string[] = [];
  const recreates = dockerCalls.filter((call) => call[0] === 'compose');
  const expected = ['compose', '--project-directory', appDir, '--file', `${appDir}/compose.yaml`, 'up', '-d', '--force-recreate', '--no-deps', 'caddy'];
  const caddy = recreates.filter((call) => call.at(-1) === 'caddy');
  if (!caddy.some((call) => call.includes('--force-recreate'))) problems.push('the over-cap service caddy was not recreated');
  if (caddy.length > 1) problems.push('caddy was recreated more than once');
  for (const call of caddy) if (JSON.stringify(call) !== JSON.stringify(expected)) problems.push(`the recreate is not \`docker ${expected.join(' ')}\`: docker ${call.join(' ')}`);
  for (const call of recreates.filter((other) => other.at(-1) !== 'caddy')) {
    problems.push(`${WRONGLY_RECREATED[call.at(-1) ?? ''] ?? 'an unknown service was recreated'}: ${call.at(-1) ?? ''}`);
  }
  if (!stdout.includes('recreated service caddy')) problems.push(`the run does not report the recreate: ${stdout}`);
  return problems;
}

/** Active logs untouched; rotated ones trimmed or deleted, never a file the Ops Agent tails. */
function logAgeCapFileProblems(fixture: LogAgeCapFixture, tailed: readonly string[]): string[] {
  const { root, mixedRotated } = fixture;
  const problems: string[] = [];
  for (const [log, was] of fixture.active) {
    const now = fs.existsSync(log) ? { text: fs.readFileSync(log, 'utf8'), inode: fs.statSync(log).ino } : undefined;
    if (now?.text !== was.text || now.inode !== was.inode) problems.push(`an active log was deleted or changed in place: ${path.relative(root, log)}`);
  }
  if (fs.existsSync(fixture.staleRotated)) problems.push('a rotated log last written 120 days ago survived');
  const mixedText = fs.existsSync(mixedRotated) ? fs.readFileSync(mixedRotated, 'utf8') : '';
  if (mixedText.includes(fixture.mixedOld)) problems.push('a rotated log still holds a line older than the cap');
  if (mixedText !== fixture.mixedRecent) problems.push('a rotated log lost its recent line');
  for (const other of fixture.outside) if (!fs.existsSync(other)) problems.push(`${path.relative(root, other)}, outside the log glob, was deleted`);
  const tailedNow = tailedFiles(tailed, root);
  if (typeof tailedNow === 'string') problems.push(tailedNow);
  else if (mixedText !== fixture.mixedOld + fixture.mixedRecent && tailedNow.has(mixedRotated)) problems.push(`the Ops Agent tails a file trimmed in place: ${path.relative(root, mixedRotated)}`);
  return problems;
}

/** Runs the script against a stand-in for /var/lib/docker/containers with a stubbed docker on PATH,
 *  and reports every way the result breaks the age cap or touches what it must not. */
function logAgeCapRunProblems({ script, tailed, appDir, unlabeled = false }: LogAgeCapInputs): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-log-age-cap-'));
  try {
    const fixture = writeLogAgeCapFixture(path.join(dir, 'containers'), unlabeled);
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'docker'), LOG_AGE_CAP_DOCKER_STUB, { mode: 0o755 });
    const dockerLog = path.join(dir, 'docker.jsonl');
    const file = path.join(dir, 'log-age-cap.sh');
    fs.writeFileSync(file, script);
    const run = runFromPath('bash', [file], {
      encoding: 'utf8',
      timeout: SPAWN_HANG_MS,
      env: { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, LOG_AGE_CAP_ROOT: fixture.root, DOCKER_LOG: dockerLog, STUB_DOCKER_LABELS: JSON.stringify(LOG_AGE_CAP_LABELS) },
    });
    if (run.error) throw run.error;
    const dockerCalls = fs.existsSync(dockerLog) ? fs.readFileSync(dockerLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) : [];
    const problems = [...logAgeCapRecreateProblems(dockerCalls, run.stdout, appDir), ...logAgeCapFileProblems(fixture, tailed)];
    if (unlabeled && (run.status !== 1 || !run.stderr.includes('c4'))) problems.push(`an over-cap container outside the compose project did not fail the run naming it (exit ${run.status}): ${run.stderr}`);
    if (!unlabeled && run.status !== 0) problems.push(`the script exited ${run.status}: ${run.stderr}`);
    return problems;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The cap plus the timer's period is the longest a line lives; it must fit the published maximum. */
function logAgeCapLimitProblems(script: string, timer: string, publishedDays: number): string[] {
  const cap = Number(/^readonly MAX_AGE_DAYS=(\d+)$/m.exec(script)?.[1] ?? Number.NaN);
  const daily = /^OnCalendar=daily$/m.test(timer);
  const problems: string[] = [];
  if (!daily) problems.push('the timer does not run daily');
  if (!/^Persistent=true$/m.test(timer)) problems.push('the timer does not catch up runs missed while the VM was down');
  if (!Number.isInteger(cap) || cap < 1) problems.push('the script declares no MAX_AGE_DAYS');
  else if (cap + 1 > publishedDays) problems.push(`MAX_AGE_DAYS ${cap} plus the one-day timer period exceeds the published ${publishedDays} days`);
  return problems;
}

/** Runs bootstrap's install step against stubbed install/systemctl and checks the installed units. */
function logAgeCapInstallProblems(bootstrap: string, service: string): string[] {
  const problems: string[] = [];
  if (!/^install_log_age_cap$/m.test(bootstrap)) problems.push('bootstrap never calls install_log_age_cap');
  const step = /^install_log_age_cap\(\) \{\n[\s\S]*?\n\}$/m.exec(bootstrap)?.[0];
  if (!step) return [...problems, 'bootstrap defines no install_log_age_cap'];
  const vm = path.join(ROOT, 'deploy', 'vm');
  const run = runVmFixture(`set -euo pipefail\nhere='${vm}'\n${step}\ninstall_log_age_cap\n`);
  if (run.status !== 0) problems.push(`the install step exited ${run.status}`);
  const installed = new Map(run.calls.filter((call) => call[0] === 'install').map((call) => [call[call.length - 2], call[call.length - 1]]));
  const execStart = /^ExecStart=(\S+)$/m.exec(service)?.[1];
  if (!execStart || installed.get(path.join(vm, 'log-age-cap.sh')) !== execStart) problems.push('the service does not start the installed script');
  for (const unit of [`${LOG_AGE_CAP_UNIT}.service`, `${LOG_AGE_CAP_UNIT}.timer`]) {
    if (installed.get(path.join(vm, unit)) !== `/etc/systemd/system/${unit}`) problems.push(`${unit} is not installed`);
  }
  const systemctl = run.calls.filter((call) => call[0] === 'systemctl').map((call) => call.slice(1).join(' '));
  const reload = systemctl.indexOf('daemon-reload');
  const enable = systemctl.indexOf(`enable --now ${LOG_AGE_CAP_UNIT}.timer`);
  if (enable < 0) problems.push('the timer is not enabled and started');
  else if (reload < 0 || reload > enable) problems.push('systemd is not reloaded before the timer is enabled');
  return problems;
}

function logAgeCapTests(files: ReadonlyMap<string, string>): void {
  section('Deploy scripts: container log age cap');
  const script = files.get('deploy/vm/log-age-cap.sh') ?? '';
  const timer = files.get(`deploy/vm/${LOG_AGE_CAP_UNIT}.timer`) ?? '';
  const service = files.get(`deploy/vm/${LOG_AGE_CAP_UNIT}.service`) ?? '';
  const bootstrap = files.get('deploy/vm/bootstrap.sh') ?? '';
  const published = keepLimit(MANIFESTS[latestVersion()], 'connection-logs');
  check('the live manifest publishes a maximum for connection logs, counted from collection', published?.after === 'collection' && published.days > 0, JSON.stringify(published));
  const publishedDays = published?.days ?? 0;
  checkClean('the cap plus the daily timer fits the manifest\'s connection-logs maximum', logAgeCapLimitProblems(script, timer, publishedDays));
  checkCaught('  red: a cap of 91 days fails', logAgeCapLimitProblems(plant(script, 'MAX_AGE_DAYS=89', 'MAX_AGE_DAYS=91'), timer, publishedDays), 'exceeds the published');
  checkCaught('  red: a cap of 90 days fails (the timer adds up to a day)', logAgeCapLimitProblems(plant(script, 'MAX_AGE_DAYS=89', 'MAX_AGE_DAYS=90'), timer, publishedDays), 'exceeds the published');
  checkCaught('  red: a weekly timer fails', logAgeCapLimitProblems(script, plant(timer, 'OnCalendar=daily', 'OnCalendar=weekly'), publishedDays), 'does not run daily');

  const tailed = yamlList(yamlChild(yamlChild(yamlChild(yamlEntries((files.get('deploy/vm/ops-agent.yaml') ?? '').split('\n')), 'logging'), 'receivers'), 'docker').get('include_paths'));
  const appDir = /^readonly WHIM_VM_APP_DIR=(\S+)$/m.exec(files.get('deploy/lib.sh') ?? '')?.[1] ?? '';
  const capRun = (text: string, overrides: Partial<LogAgeCapInputs> = {}): string[] => logAgeCapRunProblems({ script: text, tailed, appDir, ...overrides });
  checkClean(
    'an active log with old lines gets exactly its compose service recreated and is never edited; under-cap and unparseable containers stay; rotated logs are trimmed or deleted',
    capRun(script),
  );
  checkClean('an over-cap container that is no compose service fails the run, naming it, and the rest is still capped', capRun(script, { unlabeled: true }));
  const activeLoop = 'for log in "$CONTAINERS_ROOT"/*/*-json.log; do\n  if [[ -f "$log" ]] && [[ ! -L "$log" ]]; then\n    mark_over_cap "$log"';
  checkCaught(
    '  red: trimming the active log in place (the truncate-and-append variant) fails',
    capRun(plant(script, activeLoop, activeLoop.replace('mark_over_cap', 'prune_old_lines'))),
    'an active log was deleted or changed in place: c1/c1-json.log',
  );
  const regardless = capRun(plant(script, '  [[ "$drop" -gt 0 ]] || return 0\n  id=', '  id='));
  checkCaught('  red: recreating every service, whatever its log holds, fails', regardless, 'a service whose log is under the cap was recreated');
  checkCaught('  ... and names the container whose log could not be parsed', regardless, 'a container whose log could not be parsed was recreated');
  checkCaught(
    '  red: deleting stale active logs whole by their mtime fails',
    capRun(plant(script, "-name '*-json.log.[0-9]*'", "-name '*-json.log*'")),
    'an active log was deleted or changed in place: c2/c2-json.log',
  );
  const rotatedLoop = 'for log in "$CONTAINERS_ROOT"/*/*-json.log.[0-9]*; do\n  if [[ -f "$log" ]] && [[ ! -L "$log" ]]; then\n    prune_old_lines "$log"\n  fi\ndone\n';
  checkCaught('  red: judging rotated logs by their mtime alone fails', capRun(plant(script, rotatedLoop, '')), 'a rotated log still holds a line older than the cap');
  checkCaught('  red: an Ops Agent that also tails rotated logs fails the in-place trim', capRun(script, { tailed: [`${DOCKER_JSON_LOGS}*`] }), 'the Ops Agent tails a file trimmed in place');
  checkCaught('  red: a recreate outside the VM\'s compose project directory fails', capRun(script, { appDir: '/srv/whim' }), 'the recreate is not');

  const missing = runFromPath('bash', [path.join(ROOT, 'deploy/vm/log-age-cap.sh')], { encoding: 'utf8', env: { PATH: process.env.PATH, LOG_AGE_CAP_ROOT: path.join(os.tmpdir(), 'whim-no-such-containers-root') } });
  eq('the script succeeds when the containers directory does not exist', missing.status, 0);

  checkClean('bootstrap installs the script, the service and the daily timer, and enables the timer', logAgeCapInstallProblems(bootstrap, service));
  checkCaught('  red: bootstrap without the install step fails', logAgeCapInstallProblems(plant(bootstrap, 'install_egress_firewall\ninstall_log_age_cap\n', 'install_egress_firewall\n'), service), 'never calls install_log_age_cap');
  checkCaught('  red: an install step that never enables the timer fails', logAgeCapInstallProblems(plant(bootstrap, `  systemctl enable --now ${LOG_AGE_CAP_UNIT}.timer\n`, ''), service), 'the timer is not enabled');
}

const OPS_AGENT_KEY_URL = 'https://packages.cloud.google.com/apt/doc/apt-key.gpg';

/** A key whose fingerprint is not Google's signer: bootstrap stops before the apt source, the
 *  package or any service is touched. */
function bootstrapOpsAgentKeyTests(files: ReadonlyMap<string, string>): void {
  section('Deploy scripts: Ops Agent signing key');
  const forged = 'F'.repeat(40);
  const run = runVmFixture(files.get('deploy/vm/bootstrap.sh') ?? '', ['--region', 'test-region'], {
    STUB_DOCKER_OK: '1',
    STUB_CURL_OK: '1',
    STUB_GPG_FINGERPRINT: forged,
  });
  eq('bootstrap refuses an Ops Agent key with another fingerprint', run.status, 1);
  check('  ... naming the fingerprint it got', run.stderr.includes(`Ops Agent apt key has fingerprint '${forged}'`), run.stderr);
  const touched = run.calls.filter((call) => call[0] === 'apt-get' || call[0] === 'systemctl' || call.some((arg) => arg.includes('google-cloud-ops-agent/config.yaml')));
  check('  ... before installing the agent, its config or restarting a service', touched.length === 0, JSON.stringify(touched));
  const curl = run.calls.find((call) => call[0] === 'curl' && call.includes(OPS_AGENT_KEY_URL)) ?? [];
  check('Ops Agent signing key starts at HTTPS', curl.length > 0, JSON.stringify(run.calls));
  for (const option of ['--proto', '--proto-redir']) {
    const index = curl.indexOf(option);
    check(`Ops Agent signing key constrains ${option} to HTTPS`, index >= 0 && curl[index + 1] === '=https', JSON.stringify(curl));
  }
}

// ---------------------------------------------------------------------------------------------
// Log shipping (developer-observability D8): deploy/vm/ops-agent.yaml, read with the compose-subset
// parser above. Its level regex and severity map run over the server's real pino lines, the way
// fluent-bit applies them to the `log` field of a Docker json-file record.

const DOCKER_JSON_LOGS = '/var/lib/docker/containers/*/*-json.log';

/** A one-level YAML flow map (`{a: b, "c": d}`), possibly continued on more-indented lines. */
function yamlFlowMap(entry: YamlEntry | undefined): Map<string, string> {
  const text = [entry?.inline ?? '', ...(entry?.body ?? []).map((line) => line.trim())].join(' ').trim();
  if (!text.startsWith('{') || !text.endsWith('}')) throw new Error(`not a flow map: ${text.slice(0, 40)}`);
  return new Map(
    text
      .slice(1, -1)
      .split(',')
      .map((pair) => pair.trim())
      .filter((pair) => pair !== '')
      .map((pair): [string, string] => {
        const colon = pair.indexOf(':');
        return [unquote(pair.slice(0, colon).trim()), unquote(pair.slice(colon + 1).trim())];
      }),
  );
}

/** What the config does with one Docker `log` field: the severity it assigns, or undefined. */
type SeverityOf = (logField: string) => string | undefined;

function agentSeverity(processors: ReadonlyMap<string, YamlEntry>, order: readonly string[]): SeverityOf {
  const regexName = order.find((name) => {
    const processor = yamlChild(processors, name);
    return yamlScalar(processor, 'type') === 'parse_regex' && yamlScalar(processor, 'field') === 'log';
  });
  if (!regexName) throw new Error('no parse_regex processor on the log field');
  const severityName = order.find((name) => yamlChild(yamlChild(processors, name), 'fields').has('severity'));
  if (!severityName) throw new Error('no processor sets severity');
  const severity = yamlChild(yamlChild(yamlChild(processors, severityName), 'fields'), 'severity');
  const group = /^jsonPayload\.(\w+)$/.exec(yamlScalar(severity, 'move_from'))?.[1];
  if (!group) throw new Error(`severity is not moved from a captured field: ${yamlScalar(severity, 'move_from')}`);
  // fluent-bit's regex engine (Onigmo, Ruby syntax) anchors ^ and $ at line boundaries: the `m` flag.
  const regex = new RegExp(yamlScalar(yamlChild(processors, regexName), 'regex'), 'm');
  const values = yamlFlowMap(severity.get('map_values'));
  return (logField) => {
    const groups = regex.exec(logField)?.groups ?? {};
    // After the regex, the JSON parser merges the line's own fields into the same payload.
    const payload: Record<string, unknown> = { ...groups, ...(JSON.parse(groups.log ?? logField) as Record<string, unknown>) };
    const value = payload[group];
    // map_values compiles to a Lua string comparison: pino's number 30 never matches "30".
    return typeof value === 'string' ? values.get(value) : undefined;
  };
}

function composeLoggingProblems(composeText: string, label: string): string[] {
  const services = yamlChild(yamlEntries(composeText.split('\n')), 'services');
  return [...services.keys()].flatMap((name) => {
    const logging = yamlChild(yamlChild(services, name), 'logging');
    const driver = yamlScalar(logging, 'driver');
    const labels = yamlScalar(yamlChild(logging, 'options'), 'labels');
    return [
      ...(driver === 'json-file' ? [] : [`${name} logs with ${driver || 'the default driver'}, not json-file, so the agent's receiver and docker compose logs miss it`]),
      ...(labels === label ? [] : [`${name} logging options label ${JSON.stringify(labels)}, not ${label}, which the agent copies into labels.compose_service`]),
    ];
  });
}

/** The agent ships every container's json-file log with pino's severity, and nothing from the host. */
function opsAgentProblems(configText: string, composeText: string, pinoLines: readonly string[]): string[] {
  try {
    const logging = yamlChild(yamlEntries(configText.split('\n')), 'logging');
    const metrics = yamlChild(yamlEntries(configText.split('\n')), 'metrics');
    const receiver = yamlChild(yamlChild(logging, 'receivers'), 'docker');
    const pipelines = yamlChild(yamlChild(logging, 'service'), 'pipelines');
    const docker = yamlChild(pipelines, 'docker');
    const order = yamlList(docker.get('processors'));
    const processors = yamlChild(logging, 'processors');
    const problems: string[] = [];
    if (yamlScalar(receiver, 'type') !== 'files' || !sameList(yamlList(receiver.get('include_paths')), [DOCKER_JSON_LOGS])) {
      problems.push(`the docker receiver's include_paths are not exactly Docker's json-file logs (${DOCKER_JSON_LOGS})`);
    }
    if (!sameList(yamlList(docker.get('receivers')), ['docker'])) problems.push('the docker pipeline does not read the docker receiver');
    for (const name of order) if (!processors.has(name)) problems.push(`the docker pipeline names an undefined processor ${name}`);
    for (const [where, defaults] of [['logging', pipelines], ['metrics', yamlChild(yamlChild(metrics, 'service'), 'pipelines')]] as const) {
      const receivers = yamlFlowMap(defaults.get('default_pipeline')).get('receivers');
      if (receivers !== '[]') problems.push(`the ${where} default_pipeline is not off (receivers ${receivers ?? 'unset'}), so the agent ships host data`);
    }
    const severityOf = agentSeverity(processors, order);
    for (const line of pinoLines) {
      const pino = JSON.parse(line) as { level: number; severity?: string };
      const shipped = severityOf(line);
      if (shipped === undefined || shipped !== pino.severity) {
        problems.push(`the agent maps pino level ${pino.level} to ${shipped ?? 'no severity'}, but the line says ${pino.severity ?? 'nothing'}`);
      }
    }
    const fields = yamlChild(yamlChild(processors, order.find((name) => yamlChild(yamlChild(processors, name), 'fields').has('severity')) ?? ''), 'fields');
    const label = /^jsonPayload\.attrs\."([^"]+)"$/.exec(yamlScalar(yamlChild(fields, 'labels.compose_service'), 'copy_from'))?.[1];
    if (!label) problems.push('labels.compose_service is not copied from a Docker log label');
    return [...problems, ...composeLoggingProblems(composeText, label ?? '(none)')];
  } catch (error) {
    return [`ops-agent.yaml does not parse: ${(error as Error).message}`];
  }
}

/** One line per pino level, from the server's own logger — the lines the agent will read. */
function realPinoLines(): string[] {
  const lines: string[] = [];
  const logger = createServerLogger({
    level: 'trace',
    destination: {
      write(line: string): void {
        lines.push(line);
      },
    },
  });
  for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const) logger[level]({ status: 500 }, 'shipping probe');
  return lines;
}

/** A real Caddy 2.11.4 admin line (`caddy reload` inside the container), which names its caller's
 *  address at the top level. */
const CADDY_ADMIN_LINE = JSON.stringify({
  level: 'info',
  ts: 1790258832.973255,
  logger: 'admin.api',
  msg: 'received request',
  method: 'POST',
  host: 'localhost:2019',
  uri: '/load',
  remote_ip: CADDY_CLIENT_IP,
  remote_port: '55190',
  headers: { 'Content-Type': ['application/json'], 'User-Agent': ['Go-http-client/1.1'] },
});

/** A value at a filter path: `jsonPayload.a.b` or `jsonPayload.attrs."dotted.key"`. */
function atFilterPath(payload: Readonly<Record<string, unknown>>, fieldPath: string): unknown {
  const segments = fieldPath.match(/"[^"]*"|[^.]+/g) ?? [];
  if (segments.shift() !== 'jsonPayload') throw new Error(`setup: filter path ${fieldPath} is not under jsonPayload`);
  return segments.map(unquote).reduce<unknown>((at, key) => (at !== null && typeof at === 'object' ? (at as Record<string, unknown>)[key] : undefined), payload);
}

/** The agent's filter language, in the one form the config's omissions use: `path =~ "regex"`
 *  terms joined by OR (a regex on a missing or non-string field never matches). Any other form
 *  throws, so a new one gets a case here instead of passing unread. */
function agentFilterMatches(filter: string, payload: Readonly<Record<string, unknown>>): boolean {
  return filter.split(' OR ').some((term) => {
    const match = /^(\S+) =~ "([^"]*)"$/.exec(term);
    if (!match) throw new Error(`setup: agent filter term ${term} is not understood`);
    const value = atFilterPath(payload, match[1]!);
    return typeof value === 'string' && new RegExp(match[2]!).test(value);
  });
}

/** The payload the agent ships for one container line: the line's JSON after every in-place
 *  omission (`X: {move_from: X, omit_if: …}`) of the pipeline's modify_fields processors, in order.
 *  Omissions are the only part emulated; the severity and labels are `agentSeverity`'s. */
function agentShippedPayload(configText: string, line: string): Record<string, unknown> {
  const logging = yamlChild(yamlEntries(configText.split('\n')), 'logging');
  const processors = yamlChild(logging, 'processors');
  const order = yamlList(yamlChild(yamlChild(yamlChild(logging, 'service'), 'pipelines'), 'docker').get('processors'));
  const payload = JSON.parse(line) as Record<string, unknown>;
  for (const name of order) {
    const processor = yamlChild(processors, name);
    if (yamlScalar(processor, 'type') !== 'modify_fields') continue;
    const omitted = [...yamlChild(processor, 'fields')].filter(([field, entry]) => {
      const options = yamlEntries(entry.body);
      return field.startsWith('jsonPayload.') && yamlScalar(options, 'move_from') === field && options.has('omit_if') && agentFilterMatches(yamlScalar(options, 'omit_if'), payload);
    });
    for (const [field] of omitted) {
      const keys = field.split('.').slice(1);
      if (keys.length !== 1) throw new Error(`setup: omitting the nested field ${field} is not emulated`);
      delete payload[keys[0]!];
    }
  }
  return payload;
}

/** No Caddy line reaches Cloud Logging with the device id or a client address, even if Caddy's
 *  own filter were gone: the agent's omissions run over the unfiltered real lines. */
function opsAgentClientDataProblems(configText: string): string[] {
  try {
    return [CADDY_PROXY_ABORT_LINE, CADDY_ADMIN_LINE].flatMap((line) => {
      const shipped = agentShippedPayload(configText, line);
      const { msg } = JSON.parse(line) as { msg: string };
      return [
        ...(shipped.msg === msg ? [] : [`the agent drops the "${msg}" line's message`]),
        ...(shipped.request === undefined ? [] : [`the agent ships the "${msg}" line's request object`]),
        ...['remote_ip', 'client_ip'].filter((name) => name in shipped).map((name) => `the agent ships the "${msg}" line's ${name}`),
        ...clientDataLeaks(shipped).map((leak) => `the agent ships ${leak} from the "${msg}" line`),
      ];
    });
  } catch (error) {
    return [`ops-agent.yaml does not parse: ${(error as Error).message}`];
  }
}

function logShippingTests(files: ReadonlyMap<string, string>): void {
  section('Deploy artifacts: log shipping (Ops Agent)');
  const config = files.get('deploy/vm/ops-agent.yaml') ?? '';
  const compose = files.get('deploy/compose.yaml') ?? '';
  const lines = realPinoLines();
  check('deploy/vm/ops-agent.yaml is present', config !== '');
  eq('the probe produced one pino line per level', lines.length, 6);
  checkClean('the agent tails the json-file logs, maps every pino level to the severity the line carries, ships no host data, and both services keep json-file with the service label', opsAgentProblems(config, compose, lines));
  const red = (name: string, configText: string, composeText: string, needle: string): void => checkCaught(`  red: ${name}`, opsAgentProblems(configText, composeText, lines), needle);
  red('mapping pino 50 to WARNING fails', plant(config, '"50": ERROR', '"50": WARNING'), compose, 'maps pino level 50 to WARNING');
  red('mapping from pino\'s numeric level field fails', plant(config, 'move_from: jsonPayload.level_text', 'move_from: jsonPayload.level'), compose, 'maps pino level 50 to no severity');
  red('a severity map without pino 30 fails', plant(config, '"30": INFO, ', ''), compose, 'maps pino level 30 to no severity');
  red('shipping the host syslog fails', plant(config, 'default_pipeline: {receivers: []}', 'default_pipeline: {receivers: [syslog]}'), compose, 'logging default_pipeline is not off');
  red('tailing another path fails', plant(config, DOCKER_JSON_LOGS, '/var/log/syslog'), compose, 'include_paths');
  red('a server on the gcplogs driver fails', config, plant(compose, 'driver: json-file', 'driver: gcplogs'), 'whim-server logs with gcplogs');
  red('a server without the service label fails', config, plant(compose, '        labels: com.docker.compose.service\n', ''), 'whim-server logging options label');

  checkClean("the agent drops a real Caddy line's request object and client address before shipping, keeping the line", opsAgentClientDataProblems(config));
  const dropRed = (name: string, configText: string, needle: string): void => checkCaught(`  red: ${name}`, opsAgentClientDataProblems(configText), needle);
  dropRed('a pipeline without the drop ships the device id', plant(config, ', severity_and_labels, client_data]', ', severity_and_labels]'), 'the X-Whim-Device value');
  const requestDrop = config.slice(config.indexOf('        jsonPayload.request:\n'), config.indexOf('        jsonPayload.remote_ip:\n'));
  dropRed('dropping only the top-level addresses ships the request', plant(config, requestDrop, ''), 'request object');
  dropRed('keeping a top-level remote_ip ships it', plant(config, "          omit_if: 'jsonPayload.remote_ip =~ \".\"'\n", ''), 'line\'s remote_ip');
}

function scanTests(files: ReadonlyMap<string, string>, serverSources: ReadonlyMap<string, string>): void {
  section('Deploy artifacts: secrets, sandbox, hostnames');
  checkClean('no deploy file sets a secret-named variable to a value or holds a key-shaped value', secretProblems(files));
  checkCaught('  red: a filled server.env.example fails', secretProblems(withFile(files, 'deploy/server.env.example', 'OPENROUTER_API_KEY=abc\n')), 'deploy/server.env.example:1 sets secret-named OPENROUTER_API_KEY');
  checkCaught('  red: a secret-named value in ops-agent.yaml still fails', secretProblems(withFile(files, 'deploy/vm/ops-agent.yaml', `${files.get('deploy/vm/ops-agent.yaml') ?? ''}api_key: abc\n`)), 'sets secret-named api_key');
  checkCaught('  red: time_key outside ops-agent.yaml still fails', secretProblems(withFile(files, 'deploy/cloudbuild.yaml', 'time_key: abc\n')), 'deploy/cloudbuild.yaml:1 sets secret-named time_key');
  checkClean('no deploy artifact disables the Chromium sandbox', sandboxFlagProblems(files));
  checkCaught('  red: --no-sandbox in the Dockerfile fails', sandboxFlagProblems(withFile(files, 'deploy/Dockerfile', 'CMD ["chromium", "--no-sandbox"]\n')), 'deploy/Dockerfile disables');
  const apexDomain = apexDomainOf(Object.fromEntries(envEntries(files.get('deploy/defaults.env') ?? '')).WHIM_WEB_HOST ?? '');
  checkClean('server/src names no public hostname; deploy files name none outside deploy/defaults.env', hostnameProblems(serverSources, files, apexDomain));
  checkCaught('  red: a hostname in server code fails naming the file', hostnameProblems(withFile(serverSources, 'server/src/app.ts', `const host = 'api.${apexDomain}';`), files, apexDomain), 'server/src/app.ts names a public hostname');
  checkClean('the production Dockerfile, cloudbuild, compose, deploy and resize files never reference the load test', loadtestProblems(files));
  checkCaught('  red: a loadtest reference in compose.yaml fails', loadtestProblems(withFile(files, 'deploy/compose.yaml', `${files.get('deploy/compose.yaml') ?? ''}# loadtest\n`)), 'deploy/compose.yaml references the load test');
  checkClean('no deploy file writes association file content', associationWriteProblems(files));
  checkCaught('  red: a script writing assetlinks.json fails', associationWriteProblems(withFile(files, 'deploy/deploy.sh', 'echo "[]" > "$site/.well-known/assetlinks.json"\n')), 'writes into a .well-known path');
  checkClean('no deploy file sets a retention variable', retentionProblems(files));
  checkClean('no script creates a secret version, passes key data or creates a static address', keySettingProblems(files));
  checkCaught('  red: adding a secret version fails', keySettingProblems(withFile(files, 'deploy/provision.sh', 'gcloud secrets versions add whim-openrouter-api-key\n')), 'versions add');
}

function valuesTests(files: ReadonlyMap<string, string>): void {
  section('Deploy artifacts: deploy-time values');
  const defaults = Object.fromEntries(envEntries(files.get('deploy/defaults.env') ?? ''));
  const accepted = deployValueKeys();
  check('default keys are accepted deployment inputs', Object.keys(defaults).every((key) => accepted.has(key)));
  withSandbox((sandbox) => {
    const result = runFromPath('bash', ['-c', 'source "$1"; whim_load_values; whim_require_host_values; for key in $WHIM_VALUE_KEYS; do printf "%s=%s\\n" "$key" "${!key}"; done', 'values-test', path.join(sandbox.repo, 'deploy/lib.sh')], {
      encoding: 'utf8', env: { PATH: process.env.PATH, HOME: sandbox.home },
    });
    eq('defaults load and meet host requirements', result.status, 0);
    const loaded = Object.fromEntries(envEntries(result.stdout));
    for (const [key, value] of Object.entries(defaults)) eq(`default ${key} propagates through the loader`, loaded[key], value);
  });
  eq('deploy/defaults.env WHIM_API_HOST is "api." + WHIM_WEB_HOST', defaults.WHIM_API_HOST, `api.${defaults.WHIM_WEB_HOST}`);
}

function profileTests(files: ReadonlyMap<string, string>): void {
  section('Deploy artifacts: capacity profiles');
  const readKeys = keysReadByLoadServerConfig();
  check('loadServerConfig is observed reading WHIM_MAX_CONCURRENT_GENERATIONS (the key recorder works)', readKeys.has('WHIM_MAX_CONCURRENT_GENERATIONS') && readKeys.has('WHIM_SYNTHRUN_CONCURRENCY'));
  const profiles = new Map([...files].filter(([rel]) => rel.startsWith('deploy/profiles/') && rel.endsWith('.env')).map(([rel, text]) => [path.basename(rel, '.env'), text]));
  check('deploy/profiles holds standard and event', profiles.has('standard') && profiles.has('event'), [...profiles.keys()].join(', '));
  for (const [name, text] of profiles) {
    checkClean(`profile ${name}: allowed keys only, loads through loadServerConfig, synthrun concurrency within vCPUs and the generation cap`, profileProblems(name, text, readKeys));
  }
  const machineTypes = [...profiles.values()].map((text) => Object.fromEntries(envEntries(text)).WHIM_PROFILE_MACHINE_TYPE);
  eq('profile machine types are unique', new Set(machineTypes).size, machineTypes.length);
  const eventText = profiles.get('event') ?? '';
  checkCaught('  red: a retention variable in a profile fails', profileProblems('event', `${eventText}WHIM_REPORT_RETENTION_DAYS=30\n`, readKeys), 'WHIM_REPORT_RETENTION_DAYS');
  checkCaught('  red: a minimum build in a profile fails', profileProblems('event', `${eventText}WHIM_MIN_BUILD_IOS=382000\n`, readKeys), 'sets WHIM_MIN_BUILD_IOS, which no profile may set');
  checkCaught('  red: a beta signup limit in a profile fails', profileProblems('event', `${eventText}WHIM_BETA_LIMIT_PER_DAY=5000\n`, readKeys), 'sets WHIM_BETA_LIMIT_PER_DAY, which no profile may set');
  checkCaught('  red: a usage idle period in a profile fails', profileProblems('event', `${eventText}WHIM_USAGE_IDLE_DAYS=30\n`, readKeys), 'sets WHIM_USAGE_IDLE_DAYS, which no profile may set');
}

function scriptSyntaxTests(files: ReadonlyMap<string, string>): void {
  section('Deploy scripts: syntax');
  const scripts = [...files.keys()].filter((rel) => rel.endsWith('.sh'));
  check(
    'deploy/ holds the provision, deploy, smoke, resize, VM and Cloud Run scripts',
    ['deploy/provision.sh', 'deploy/deploy.sh', 'deploy/smoke.sh', 'deploy/resize.sh', 'deploy/vm/bootstrap.sh', 'deploy/vm/whim-egress.sh', 'deploy/cloudrun/deploy.sh', 'deploy/cloudrun/smoke.sh'].every((rel) => scripts.includes(rel)),
    scripts.join(', '),
  );
  for (const rel of scripts) {
    const result = runFromPath('bash', ['-n', path.join(ROOT, rel)], { encoding: 'utf8' });
    check(`bash -n ${rel}`, result.status === 0, result.stderr);
    check(`${rel} sets -euo pipefail`, (files.get(rel) ?? '').includes('\nset -euo pipefail\n'));
  }
}

/** Every `deploy/*.sh` path the runbook names (specs/server-deployment "The runbook matches the scripts"). */
function runbookScriptPaths(text: string): string[] {
  return [...new Set(text.match(/deploy\/[A-Za-z0-9_./-]+\.sh/g) ?? [])];
}

/** Every `WHIM_*` name the runbook names, however it's formatted (backticked or in a code fence). */
function runbookVariables(text: string): string[] {
  return [...new Set(text.match(/WHIM_[A-Z0-9_]+/g) ?? [])];
}

function deployValueKeys(): Set<string> {
  const result = runFromPath('bash', ['-c', 'source deploy/lib.sh; printf "%s" "$WHIM_VALUE_KEYS"'], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return new Set(result.stdout.trim().split(/\s+/));
}

function runbookTests(): void {
  section('Runbook: accepted configuration and executable paths');
  const text = readRepoFile('docs/deploy.md');
  const accepted = new Set([...deployValueKeys(), ...keysReadByLoadServerConfig(), ...Object.keys(releaseConfig)]);
  const problems = (content: string): string[] => [
    ...runbookVariables(content).filter((name) => !accepted.has(name)).map((name) => `unaccepted: ${name}`),
    ...runbookScriptPaths(content).filter((rel) => {
      const result = runFromPath('bash', ['-n', path.join(ROOT, rel)], { encoding: 'utf8' });
      return result.status !== 0;
    }).map((rel) => `invalid script: ${rel}`),
  ];
  checkClean('documented variables belong to accepted contracts and scripts pass bash -n', problems(text));
  checkCaught('red: a nonexistent runbook script fails', problems(`${text}\n deploy/missing-script.sh`), 'invalid script:');
}

export async function runDeployConfigTests(): Promise<void> {
  await runWebSiteTests();

  const files = deployFiles();
  const serverSources = readFiles(listFilesUnder('server/src'));
  const playwrightVersion = lockfileVersion('playwright');
  const defaults = loadServerConfig({});
  const defaultHealth = await realHealthBody({ WHIM_COMMIT: HEALTH_COMMIT });
  const health: HealthBodies = {
    defaults: defaultHealth,
    androidRaised: await realHealthBody({ WHIM_COMMIT: HEALTH_COMMIT, WHIM_MIN_BUILD_ANDROID: '382000' }),
    preGate: withoutMinBuild(defaultHealth),
    unbuilt: await realHealthBody({}),
  };
  const egressSubnet = /^readonly SUBNET=(\S+)$/m.exec(files.get('deploy/vm/whim-egress.sh') ?? '')?.[1] ?? '(none)';
  const composeContext: ComposeContext = {
    playwrightVersion,
    minStopGraceMs: defaults.drainTimeoutMs + 30_000,
    egressSubnet,
    imageUid: imageUidOf(files.get('deploy/Dockerfile') ?? ''),
    seccompFiles: fs.readdirSync(path.join(ROOT, 'deploy', 'seccomp')),
  };
  const maxBodyBytes = Math.max(defaults.maxBodyBytesUnary, defaults.maxBodyBytesGenerate, defaults.maxBodyBytesReport);
  const siteFiles = fs.readdirSync(path.join(ROOT, 'deploy', 'site'), { recursive: true, encoding: 'utf8' });

  imageTests(files, playwrightVersion);
  toolingPlaywrightTests(playwrightVersion, composeContext.seccompFiles);
  toolingNpxPinTests();
  toolingCiTriggerTests();
  toolingNativeBuildCiTests();
  imageClosureTests(files);
  imageResolveStepTests(files);
  composeTests(files, composeContext);
  caddyTests(files, maxBodyBytes, siteFiles);
  egressIpv6Tests(files);
  bootstrapDownloadTests(files);
  bootstrapOpsAgentKeyTests(files);
  logShippingTests(files);
  logAgeCapTests(files);
  scanTests(files, serverSources);
  valuesTests(files);
  profileTests(files);
  scriptSyntaxTests(files);
  deployPreflightTests();
  deploySecretTests();
  deploySiteOnlyTests();
  deployFullTests(health);
  cloudRunStoreTests();
  cloudRunDeploySmokeTests();
  smokeTests(health);
  await smokeBetaTests();
  await cloudRunSmokeTests();
  resizeTests();
  loadtestStartTests();
  loadtestDriveTests();
  provisionTests();
  provisionMonitoringTests();
  monitoringPolicyShapeTests();
  monitoringTargetTests(files);
  await alertFilterTests();
  await runLoadTestTests();
  runbookTests();
}
