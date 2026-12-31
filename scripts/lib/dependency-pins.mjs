/**
 * The dependency register (`dependency-pins.json`, spec `dependency-currency`) and what reads
 * it: the offline check the fast gate runs (`checks/test/repo/dependency-pins.suite.ts`) and the
 * networked `npm run deps:audit` (`scripts/deps-audit.mjs`).
 *
 * Every direct dependency of every workspace resolves to its npm `latest` dist-tag, or the register
 * holds an entry for it. The file has two lists. `pins` holds one flat object per package held back:
 *
 *   { "package": "@babel/core", "range": "^7", "reason": "<the blocker>", "lift": "<the event>" }
 *
 * `overrides` holds one per npm override in the root `package.json`, named by its path:
 *
 *   { "override": "firebase-tools > gaxios > uuid", "reason": "<why>", "lift": "<the event>" }
 *
 * `range` is a semver range the lockfile's resolved version must satisfy. The matcher below covers
 * what a register needs (`^`, `~`, exact, x-ranges, `>= <` comparators, `||`) and refuses anything
 * else rather than guessing. As in semver, a prerelease version satisfies a range only through a
 * comparator that names a prerelease of the same major.minor.patch.
 */
import fs from 'node:fs';
import path from 'node:path';

export const PIN_REGISTER_FILE = 'dependency-pins.json';

const PIN_FIELDS = new Set(['package', 'range', 'reason', 'lift']);
const OVERRIDE_FIELDS = new Set(['override', 'reason', 'lift']);
const REGISTER_LISTS = ['pins', 'overrides'];
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const OPERATOR = /^(\^|~|>=|<=|>|<|=)?v?/;
const NUMBER = /^\d+$/;
const WILDCARD = /^[xX*]$/;

/** `{ major, minor, patch, pre }` for a full version, or null when `text` is not one. */
function parseVersion(text) {
  const m = VERSION.exec(String(text).trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] };
}

/** semver's prerelease identifier order: numbers numerically and before words, words in ASCII order. */
function compareIdentifier(a, b) {
  const numeric = [NUMBER.test(a), NUMBER.test(b)];
  if (numeric[0] && numeric[1]) return Number(a) - Number(b);
  if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function comparePre(a, b) {
  if (a.length === 0 || b.length === 0) return b.length - a.length; // a release sorts after its prereleases
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareIdentifier(a[i], b[i]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

function compareParsed(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || comparePre(a.pre, b.pre);
}

/** Negative, zero or positive as version `a` sorts before, with or after `b`. Throws on a non-version. */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) throw new Error(`not a version: ${pa ? b : a}`);
  return compareParsed(pa, pb);
}

const v = (major, minor, patch, pre = []) => ({ major, minor, patch, pre });
const at = (op, version) => ({ op, version });
const unsupported = (term) => new Error(`unsupported range term "${term}"`);

/** A range term split into its operator and its (possibly partial) version: `major`, `minor` and
 *  `patch` are null where omitted or wild. `1.x.3` and a prerelease on a partial are refused. */
function parsePartial(term) {
  const [prefix, op = ''] = OPERATOR.exec(term);
  const [core, ...preParts] = term.slice(prefix.length).split('+')[0].split('-');
  const parts = core.split('.');
  if (parts.length > 3 || parts.some((p) => !NUMBER.test(p) && !WILDCARD.test(p))) throw unsupported(term);
  const [major, minor, patch] = [0, 1, 2].map((i) => (parts[i] === undefined || WILDCARD.test(parts[i]) ? null : Number(parts[i])));
  const pre = preParts.length > 0 ? preParts.join('-').split('.') : [];
  if ((major === null && minor !== null) || (minor === null && patch !== null) || (pre.length > 0 && patch === null)) throw unsupported(term);
  return { op, major, minor, patch, pre };
}

/** The exclusive top of a partial version: the next major for `1`, the next minor for `1.2`. */
const partialCeiling = ({ major, minor }) => (minor === null ? v(major + 1, 0, 0) : v(major, minor + 1, 0));

/** `^`: the next major, except that below 1.0.0 the first non-zero part is the one that may not change. */
function caretCeiling({ major, minor, patch }) {
  if (major !== 0 || minor === null) return v(major + 1, 0, 0);
  if (minor !== 0 || patch === null) return v(0, minor + 1, 0);
  return v(0, 0, patch + 1);
}

/** Per operator: the primitive comparators for a partial `p` whose missing parts read as 0 (`floor`). */
const TERM_COMPARATORS = {
  '^': (p, floor) => [at('>=', floor), at('<', caretCeiling(p))],
  '~': (p, floor) => [at('>=', floor), at('<', partialCeiling(p))],
  '>=': (p, floor) => [at('>=', floor)],
  '<': (p, floor) => [at('<', floor)],
  '>': (p, floor) => [p.patch === null ? at('>=', partialCeiling(p)) : at('>', floor)],
  '<=': (p, floor) => [p.patch === null ? at('<', partialCeiling(p)) : at('<=', floor)],
  '=': (p, floor) => (p.patch === null ? [at('>=', floor), at('<', partialCeiling(p))] : [at('=', floor)]),
};

/** One range term (`^1.2`, `>=1.4.1`, `1.x`, `*`, …) as primitive `{ op, version }` comparators. */
function termComparators(term) {
  const p = parsePartial(term);
  const op = p.op === '' ? '=' : p.op;
  if (p.major !== null) return TERM_COMPARATORS[op](p, v(p.major, p.minor ?? 0, p.patch ?? 0, p.pre));
  if (['=', '>=', '<='].includes(op)) return []; // `*`, `x`, `>=*`: any version
  throw unsupported(term);
}

/** The range as alternatives (`||`), each a list of primitive comparators. Throws on a range this
 *  matcher does not understand. */
function parseRange(range) {
  const text = String(range).trim();
  if (text === '') throw new Error('empty range');
  return text.split('||').map((alt) => {
    const terms = alt.trim().split(/\s+/).filter(Boolean);
    if (terms.length === 0) throw new Error(`empty alternative in range "${text}"`);
    return terms.flatMap(termComparators);
  });
}

const HOLDS = {
  '=': (c) => c === 0,
  '>': (c) => c > 0,
  '>=': (c) => c >= 0,
  '<': (c) => c < 0,
  '<=': (c) => c <= 0,
};

const sameTriple = (a, b) => a.major === b.major && a.minor === b.minor && a.patch === b.patch;

/** Whether `version` satisfies `range`. Throws when either is not something this matcher reads. */
export function satisfies(version, range) {
  const parsed = parseVersion(version);
  if (!parsed) throw new Error(`not a version: ${version}`);
  return parseRange(range).some(
    (comparators) =>
      comparators.every((c) => HOLDS[c.op](compareParsed(parsed, c.version))) &&
      (parsed.pre.length === 0 || comparators.some((c) => c.version.pre.length > 0 && sameTriple(c.version, parsed))),
  );
}

/** Why this matcher cannot read `range`, or null when it can. */
function rangeProblem(range) {
  try {
    parseRange(range);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Whether every `||` alternative of a readable `range` has an upper bound (`<`, `<=` or an exact
 *  version). A pin is held below a `latest`, so a range without a ceiling holds nothing back. */
function hasUpperBound(range) {
  return parseRange(range).every((comparators) => comparators.some((c) => ['<', '<=', '='].includes(c.op)));
}

/** The finding for a range this check cannot read or that has no ceiling, or null when it is usable. */
function rangeFindingFor(name, range) {
  const problem = rangeProblem(range);
  if (problem !== null) return `${PIN_REGISTER_FILE}: ${name}: range "${range}" is not one this check reads (${problem})`;
  if (!hasUpperBound(range)) return `${PIN_REGISTER_FILE}: ${name}: range "${range}" has no upper bound, so it holds nothing below the latest`;
  return null;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Every workspace (root first, as `.`), with its manifest. Workspace globs are refused: this repo
 *  lists its workspaces by name. */
export function readWorkspaces(root) {
  const rootManifest = readJson(path.join(root, 'package.json'));
  const dirs = Array.isArray(rootManifest.workspaces) ? rootManifest.workspaces : [];
  for (const dir of dirs) if (/[*?{]/.test(dir)) throw new Error(`workspace glob "${dir}" is not supported`);
  return [{ dir: '.', manifest: rootManifest }, ...dirs.map((dir) => ({ dir, manifest: readJson(path.join(root, dir, 'package.json')) }))];
}

/** One row per declared dependency/devDependency of every workspace, workspace packages excluded. */
export function declaredDependencies(workspaces) {
  const internal = new Set(workspaces.map((w) => w.manifest.name));
  const rows = [];
  for (const { dir, manifest } of workspaces) {
    for (const field of ['dependencies', 'devDependencies']) {
      for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
        if (!internal.has(name)) rows.push({ workspace: dir, name, spec });
      }
    }
  }
  return rows;
}

/** The version the lockfile resolves `name` to for `workspace` (its own nested copy first, then the
 *  hoisted one), or null. */
export function resolvedVersion(lock, workspace, name) {
  const packages = lock.packages ?? {};
  const keys = workspace === '.' ? [`node_modules/${name}`] : [`${workspace}/node_modules/${name}`, `node_modules/${name}`];
  for (const key of keys) {
    const entry = packages[key];
    if (entry && typeof entry.version === 'string' && !entry.link) return entry.version;
  }
  return null;
}

/** The register's two lists. Throws when the file is missing, is not JSON, or is not that object. */
function readRegister(root) {
  const register = readJson(path.join(root, PIN_REGISTER_FILE));
  const lists = register !== null && typeof register === 'object' && !Array.isArray(register) ? Object.keys(register) : [];
  if (lists.length !== REGISTER_LISTS.length || !REGISTER_LISTS.every((name) => Array.isArray(register[name]))) {
    throw new Error(`${PIN_REGISTER_FILE} must be a JSON object with exactly the arrays "pins" and "overrides"`);
  }
  return register;
}

/** The register's pin entries; throws as `readRegister` does. */
export function readPinRegister(root) {
  return readRegister(root).pins;
}

const filled = (value) => typeof value === 'string' && value.trim() !== '';

/** The entries of one list that name their subject in `key`, each checked for unknown fields, empty
 *  `required` ones and duplicates. */
function namedEntries(entries, { list, key, fields, required }, findings) {
  const named = [];
  const seen = new Map();
  entries.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      findings.push(`${PIN_REGISTER_FILE}: ${list} entry #${index + 1} is not an object`);
      return;
    }
    const name = entry[key];
    if (!filled(name)) {
      findings.push(`${PIN_REGISTER_FILE}: ${list} entry #${index + 1} has a missing or empty "${key}"`);
      return;
    }
    seen.set(name, (seen.get(name) ?? 0) + 1);
    for (const field of Object.keys(entry)) {
      if (!fields.has(field)) findings.push(`${PIN_REGISTER_FILE}: ${name}: unknown field "${field}"`);
    }
    for (const field of required) {
      if (!filled(entry[field])) findings.push(`${PIN_REGISTER_FILE}: ${name}: missing or empty "${field}"`);
    }
    named.push(entry);
  });
  for (const [name, count] of seen) {
    if (count > 1) findings.push(`${PIN_REGISTER_FILE}: ${name}: duplicate entry (${count} entries name it)`);
  }
  return named;
}

/** Every override in an npm `overrides` object as the list of package names on its path. A key may
 *  carry a version selector (`foo@^1`), and `.` stands for the package of the enclosing key. */
function overridePaths(overrides, above = []) {
  return Object.entries(overrides).flatMap(([key, value]) => {
    const selector = key.indexOf('@', 1);
    const chain = key === '.' ? above : [...above, selector === -1 ? key : key.slice(0, selector)];
    return typeof value === 'object' && value !== null ? overridePaths(value, chain) : [chain];
  });
}

/** The lockfile key `name` resolves to for the package installed at `from`, the way Node walks up. */
function lockKeyFor(packages, from, name) {
  let dir = from;
  while (dir !== '') {
    const key = `${dir}/node_modules/${name}`;
    if (Object.hasOwn(packages, key)) return key;
    const above = dir.lastIndexOf('node_modules/');
    dir = above > 0 ? dir.slice(0, above - 1) : '';
  }
  const hoisted = `node_modules/${name}`;
  return Object.hasOwn(packages, hoisted) ? hoisted : null;
}

/** Every package installed at or below `starts` in the dependency graph, as lockfile keys. */
function reachableFrom(packages, starts) {
  const found = new Set();
  const queue = [...starts];
  while (queue.length > 0) {
    const from = queue.pop();
    const entry = packages[from];
    const names = Object.keys({ ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies });
    for (const name of names) {
      const key = lockKeyFor(packages, from, name);
      if (key !== null && !found.has(key)) {
        found.add(key);
        queue.push(key);
      }
    }
  }
  return [...found];
}

/** Whether the lockfile still installs the path: its first package, then each next one somewhere in
 *  the dependencies of the one before. An override of a path that is gone changes nothing. */
function installsPath(lock, chain) {
  const packages = lock.packages ?? {};
  const named = (keys, name) => keys.filter((key) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`));
  let matches = named(Object.keys(packages), chain[0]);
  for (const name of chain.slice(1)) matches = named(reachableFrom(packages, matches), name);
  return matches.length > 0;
}

/** Every way the `overrides` list and the root manifest's npm overrides disagree. */
function overrideFindings(entries, rootManifest, lock) {
  const findings = [];
  const shape = { list: 'overrides', key: 'override', fields: OVERRIDE_FIELDS, required: ['reason', 'lift'] };
  const registered = new Set(namedEntries(entries, shape, findings).map((entry) => entry.override));
  const declared = new Map(overridePaths(rootManifest.overrides ?? {}).map((chain) => [chain.join(' > '), chain]));
  for (const [name, chain] of declared) {
    if (!registered.has(name)) findings.push(`${PIN_REGISTER_FILE}: ${name}: package.json overrides it, and no "overrides" entry says why`);
    if (!installsPath(lock, chain)) findings.push(`${PIN_REGISTER_FILE}: ${name}: stale override, the lockfile installs no such package: drop it from package.json`);
  }
  for (const name of registered) {
    if (!declared.has(name)) findings.push(`${PIN_REGISTER_FILE}: ${name}: stale entry, package.json has no such override`);
  }
  return findings;
}

/** Every way the pin entries break the spec: an unreadable or unbounded range, a stale entry (no
 *  workspace declares the package) or a lockfile version outside the entry's range. */
function pinFindings(entries, declared, lock) {
  const findings = [];
  const shape = { list: 'pins', key: 'package', fields: PIN_FIELDS, required: ['range', 'reason', 'lift'] };
  for (const entry of namedEntries(entries, shape, findings)) {
    const name = entry.package;
    const users = declared.filter((d) => d.name === name);
    if (users.length === 0) {
      findings.push(`${PIN_REGISTER_FILE}: ${name}: stale entry, no workspace package.json declares it`);
      continue;
    }
    if (!filled(entry.range)) continue;
    const rangeFinding = rangeFindingFor(name, entry.range);
    if (rangeFinding !== null) {
      findings.push(rangeFinding);
      continue;
    }
    for (const { workspace } of users) {
      const resolved = resolvedVersion(lock, workspace, name);
      if (resolved === null) findings.push(`${PIN_REGISTER_FILE}: ${name}: the lockfile resolves no version for workspace ${workspace}`);
      else if (!satisfies(resolved, entry.range)) {
        findings.push(`${PIN_REGISTER_FILE}: ${name}: the lockfile resolves ${resolved} (workspace ${workspace}), outside the pinned range ${entry.range}`);
      }
    }
  }
  return findings;
}

/** Every way the register at `root` breaks the spec, one message per finding, each naming the
 *  package or the override. */
export function pinRegisterFindings(root) {
  let register;
  try {
    register = readRegister(root);
  } catch (err) {
    return [`${PIN_REGISTER_FILE}: ${err instanceof Error ? err.message : String(err)}`];
  }
  const workspaces = readWorkspaces(root);
  const lock = readJson(path.join(root, 'package-lock.json'));
  return [
    ...pinFindings(register.pins, declaredDependencies(workspaces), lock),
    ...overrideFindings(register.overrides, workspaces[0].manifest, lock),
  ];
}
