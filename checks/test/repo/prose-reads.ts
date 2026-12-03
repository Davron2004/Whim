/**
 * Prose-reads check (spec `ci-change-classification`: "Code reading a prose path fails the gate
 * until an exception covers it"). CI skips the code pipeline for a prose-only change, which is only
 * sound while no code reads a prose path. This finds every literal path the repo's code hands to a
 * file-system read, `join`/`resolve`, `new URL(x, import.meta.url)` or a module specifier (static
 * `import`/`export … from`, `require`, dynamic `import()`; a relative one resolved against its
 * file), and reports each one that is prose and not covered by an exception in
 * `scripts/lib/change-classification.mjs`.
 *
 * AST-only, over every tracked JS/TS source file. A path expression is folded into pieces: string
 * literal and template text are known, anything else (`__dirname`, `ROOT`, `process.cwd()`) is a
 * hole. A same-file `const` bound to a string expression is followed, and so is a same-file
 * function whose parameter reaches a read (`readRepoFile('docs/deploy.md')` is a read of that
 * path, reported at the call). Each run of known text is tested as written, resolved against its
 * file's directory when it is relative, and from every segment that starts a prose root. A run cut
 * short by a hole names a directory, which counts when uncovered prose can lie under it. After a
 * hole, a single `*.md` segment is a top-level file, also behind leading `.`/`..` segments
 * (`join(ROOT, '..', 'AGENTS.md')`).
 *
 * It overshoots on purpose: every read anywhere in the repo counts, not only code CI runs. A
 * `join` that only names the target of a write (`mkdirSync`, `writeFileSync`, …) or the base of
 * an enclosing `join` is not a read on its own.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { exceptionFor, isProsePath, type ProseException } from '../../../scripts/lib/change-classification.mjs';

export interface ProseReadFinding {
  /** Repo-relative, `/`-separated. */
  readonly file: string;
  /** 1-based. */
  readonly line: number;
  /** The repo-relative prose path (or directory) the code reads. */
  readonly path: string;
}

export interface ProseReadOptions {
  /** Replaces the rules module's exception list (`[]` asks what the exceptions are hiding). */
  readonly exceptions?: readonly ProseException[];
}

export interface RepoAudit {
  /** How many source files were parsed. */
  readonly scanned: number;
  readonly findings: ProseReadFinding[];
}

const SOURCE_FILE = /\.(?:[cm]?[jt]s|tsx)$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const GENERATED_DIRS = ['src/runtime/generated/', 'build/generated/'];

/** fs calls whose first argument is a path the call reads (callback, sync and `fs/promises` forms). */
const READ_CALLS = new Set([
  'readFile', 'readFileSync', 'existsSync', 'exists', 'readdir', 'readdirSync', 'stat', 'statSync',
  'lstat', 'lstatSync', 'createReadStream', 'opendir', 'opendirSync', 'access', 'accessSync',
  'open', 'openSync', 'readlink', 'readlinkSync', 'realpath', 'realpathSync', 'copyFile',
  'copyFileSync', 'cp', 'cpSync',
]);
/** fs calls whose first argument is only written, created or removed, never read. */
const WRITE_CALLS = new Set([
  'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'createWriteStream', 'mkdir',
  'mkdirSync', 'mkdtemp', 'mkdtempSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync', 'unlink',
  'unlinkSync', 'rename', 'renameSync',
]);
const JOIN_CALLS = new Set(['join', 'resolve']);
/** Segments a prose glob starts with; a top-level `*.md` is handled on its own. */
const PROSE_ROOTS = new Set(['docs', 'openspec', '.claude']);
/** A segment no real file has, to ask whether prose can lie under a directory. */
const PROBE = '\u0000';
/** Folding a path expression multiplies alternatives (a const declared twice); past this, stop. */
const MAX_ALTERNATIVES = 64;
/** How many same-file reader functions deep a call is followed. */
const MAX_CALL_DEPTH = 4;

/** One folded path: known text, or `null` for a part the source does not spell out. */
type Piece = string | null;
/** Identifiers bound to folded values: a reader function's parameters at one call. */
type Env = ReadonlyMap<string, Piece[][]>;

/**
 * What a relative path is relative to: `cwd` (an fs path: tested as written, and against the file
 * when it starts with `./` or `../`), `file` (`new URL(x, import.meta.url)`: both), `module` (an
 * import specifier: a relative one against the file only, a bare one names a package).
 */
type Base = 'cwd' | 'file' | 'module';

/** A node that hands a path to a read: a built-in read, or a call to a same-file reader function. */
type Site =
  | { readonly kind: 'builtin'; readonly node: ts.Node; readonly expr: ts.Expression; readonly base: Base }
  | { readonly kind: 'call'; readonly node: ts.CallExpression; readonly callee: string };

interface FunctionLike {
  readonly name: string;
  /** Parameter names by position; a destructured parameter is `''`. */
  readonly params: readonly string[];
  readonly body: ts.Node;
}

interface Reader {
  readonly params: readonly string[];
  /** The sites in its body whose path depends on a parameter. */
  readonly sites: readonly Site[];
}

interface FileContext {
  readonly sf: ts.SourceFile;
  readonly fileDir: string;
  /** Same-file `const` initializers by name (a name declared in two scopes has two). */
  readonly consts: ReadonlyMap<string, readonly ts.Expression[]>;
  readonly readers: ReadonlyMap<string, readonly Reader[]>;
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  return /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
}

function unwrap(node: ts.Expression): ts.Expression {
  let e = node;
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) {
    e = e.expression;
  }
  return e;
}

function calleeName(callee: ts.Expression): string | undefined {
  const e = unwrap(callee);
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) return e.argumentExpression.text;
  return undefined;
}

function isJoinCall(node: ts.Node): boolean {
  return ts.isCallExpression(node) && JOIN_CALLS.has(calleeName(node.expression) ?? '');
}

function isConstDeclaration(node: ts.Node): node is ts.VariableDeclaration & { name: ts.Identifier; initializer: ts.Expression } {
  return (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer !== undefined &&
    ts.isVariableDeclarationList(node.parent) &&
    node.parent.getFirstToken()?.kind === ts.SyntaxKind.ConstKeyword
  );
}

function isImportMetaUrl(node: ts.Expression): boolean {
  const e = unwrap(node);
  return (
    ts.isPropertyAccessExpression(e) &&
    e.name.text === 'url' &&
    ts.isMetaProperty(e.expression) &&
    e.expression.keywordToken === ts.SyntaxKind.ImportKeyword
  );
}

function isDirnameCall(node: ts.Node, arg: ts.Node): boolean {
  return ts.isCallExpression(node) && calleeName(node.expression) === 'dirname' && node.arguments[0] === arg;
}

/** A `join` whose value goes straight (or through `dirname`) into an enclosing `join` or a
 *  write is not a read itself. */
function joinFeedsNonRead(call: ts.CallExpression): boolean {
  let child: ts.Node = call;
  let parent = call.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent) || isDirnameCall(parent, child)) {
    child = parent;
    parent = parent.parent;
  }
  if (!ts.isCallExpression(parent) || parent.expression === child) return false;
  return isJoinCall(parent) || (WRITE_CALLS.has(calleeName(parent.expression) ?? '') && parent.arguments[0] === child);
}

/** `require(x)` or a dynamic `import(x)`. */
function isModuleCall(node: ts.CallExpression): boolean {
  return node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require');
}

/** The specifier of a static `import`/`export … from`/`import x = require(…)`, if any. */
function staticSpecifier(node: ts.Node): ts.Expression | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) return node.moduleReference.expression;
  return undefined;
}

/** A `join`/`resolve`, an fs read, `require` or `import()` that reads a path. */
function callSite(node: ts.CallExpression): Site | undefined {
  const name = calleeName(node.expression) ?? '';
  if (JOIN_CALLS.has(name)) return joinFeedsNonRead(node) ? undefined : { kind: 'builtin', node, expr: node, base: 'cwd' };
  const first = node.arguments[0];
  if (first === undefined || ts.isSpreadElement(first)) return undefined;
  if (isModuleCall(node)) return { kind: 'builtin', node, expr: first, base: 'module' };
  return READ_CALLS.has(name) ? { kind: 'builtin', node, expr: first, base: 'cwd' } : undefined;
}

function builtinSite(node: ts.Node): Site | undefined {
  const specifier = staticSpecifier(node);
  if (specifier !== undefined) return { kind: 'builtin', node, expr: specifier, base: 'module' };
  if (ts.isCallExpression(node)) return callSite(node);
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
    const [target, base] = node.arguments ?? [];
    if (target !== undefined && base !== undefined && isImportMetaUrl(base)) return { kind: 'builtin', node, expr: target, base: 'file' };
  }
  return undefined;
}

/** Every potential site, every `const` and every named function in one pass. */
function scan(sf: ts.SourceFile): { sites: Site[]; consts: Map<string, ts.Expression[]>; functions: FunctionLike[] } {
  const sites: Site[] = [];
  const consts = new Map<string, ts.Expression[]>();
  const functions: FunctionLike[] = [];
  const paramNames = (fn: ts.SignatureDeclarationBase): string[] => fn.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : ''));
  const visit = (node: ts.Node): void => {
    const site = builtinSite(node);
    if (site !== undefined) sites.push(site);
    else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) sites.push({ kind: 'call', node, callee: node.expression.text });
    if (isConstDeclaration(node)) {
      consts.set(node.name.text, [...(consts.get(node.name.text) ?? []), node.initializer]);
      const init = unwrap(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) functions.push({ name: node.name.text, params: paramNames(init), body: init.body });
    }
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) {
      functions.push({ name: node.name.text, params: paramNames(node), body: node.body });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { sites, consts, functions };
}

/** Whether `node` mentions one of `names`, following same-file consts. */
function dependsOn(node: ts.Node, names: ReadonlySet<string>, consts: ReadonlyMap<string, readonly ts.Expression[]>, seen: Set<string>): boolean {
  if (ts.isIdentifier(node)) {
    if (names.has(node.text)) return true;
    if (seen.has(node.text)) return false;
    seen.add(node.text);
    return (consts.get(node.text) ?? []).some((init) => dependsOn(init, names, consts, seen));
  }
  return ts.forEachChild(node, (child) => (dependsOn(child, names, consts, seen) ? true : undefined)) ?? false;
}

/** Same-file functions with a parameter that reaches a read, found to a fixpoint (a function
 *  handing its parameter to another reader is a reader too). */
function findReaders(sites: readonly Site[], consts: ReadonlyMap<string, readonly ts.Expression[]>, functions: readonly FunctionLike[]): Map<string, Reader[]> {
  const readerSites = new Map<FunctionLike, Site[]>();
  const readers = (): Map<string, Reader[]> => {
    const byName = new Map<string, Reader[]>();
    for (const [fn, own] of readerSites) byName.set(fn.name, [...(byName.get(fn.name) ?? []), { params: fn.params, sites: own }]);
    return byName;
  };
  for (let changed = true; changed; ) {
    changed = false;
    const known = readers();
    for (const fn of functions) {
      const params = new Set(fn.params.filter((p) => p !== ''));
      const own = sites.filter((site) => {
        if (site.node.pos < fn.body.pos || site.node.end > fn.body.end) return false;
        if (site.kind === 'builtin') return dependsOn(site.expr, params, consts, new Set());
        return known.has(site.callee) && site.node.arguments.some((arg) => dependsOn(arg, params, consts, new Set()));
      });
      if (own.length > (readerSites.get(fn)?.length ?? 0)) {
        readerSites.set(fn, own);
        changed = true;
      }
    }
  }
  return readers();
}

/** Every concatenation of one alternative from `a` with one from `b`, capped. */
function product(a: readonly Piece[][], b: readonly Piece[][]): Piece[][] {
  const out: Piece[][] = [];
  for (const left of a) {
    for (const right of b) {
      if (out.length >= MAX_ALTERNATIVES) return out;
      out.push([...left, ...right]);
    }
  }
  return out;
}

function foldJoin(args: readonly ts.Expression[], ctx: FileContext, env: Env, seen: ReadonlySet<string>): Piece[][] {
  let alts: Piece[][] = [[]];
  args.forEach((arg, i) => {
    if (i > 0) alts = product(alts, [['/']]);
    alts = product(alts, ts.isSpreadElement(arg) ? [[null]] : fold(arg, ctx, env, seen));
  });
  return alts;
}

function foldIdentifier(name: string, ctx: FileContext, env: Env, seen: ReadonlySet<string>): Piece[][] {
  const bound = env.get(name);
  if (bound !== undefined) return bound;
  const inits = ctx.consts.get(name);
  if (inits === undefined || seen.has(name)) return [[null]];
  const next = new Set(seen).add(name);
  return inits.flatMap((init) => fold(init, ctx, env, next)).slice(0, MAX_ALTERNATIVES);
}

/** A path expression as its alternative piece lists. */
function fold(node: ts.Expression, ctx: FileContext, env: Env, seen: ReadonlySet<string>): Piece[][] {
  const e = unwrap(node);
  if (ts.isStringLiteralLike(e)) return [[e.text]];
  if (ts.isTemplateExpression(e)) {
    let alts: Piece[][] = [[e.head.text]];
    for (const span of e.templateSpans) alts = product(product(alts, fold(span.expression, ctx, env, seen)), [[span.literal.text]]);
    return alts;
  }
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return product(fold(e.left, ctx, env, seen), fold(e.right, ctx, env, seen));
  }
  if (ts.isIdentifier(e)) return foldIdentifier(e.text, ctx, env, seen);
  if (ts.isCallExpression(e) && isJoinCall(e)) return foldJoin(e.arguments, ctx, env, seen);
  return [[null]];
}

interface Read {
  readonly pieces: Piece[];
  readonly base: Base;
}

/** The folded paths a site reads, following a call into its reader function's own sites. */
function readsAt(site: Site, ctx: FileContext, env: Env, depth: number): Read[] {
  if (site.kind === 'builtin') return fold(site.expr, ctx, env, new Set()).map((pieces) => ({ pieces, base: site.base }));
  if (depth >= MAX_CALL_DEPTH) return [];
  return (ctx.readers.get(site.callee) ?? []).flatMap((reader) => {
    const bound = new Map<string, Piece[][]>();
    reader.params.forEach((param, i) => {
      const arg = site.node.arguments[i];
      if (param !== '') bound.set(param, arg === undefined || ts.isSpreadElement(arg) ? [[null]] : fold(arg, ctx, env, new Set()));
    });
    return reader.sites.flatMap((inner) => readsAt(inner, ctx, bound, depth + 1));
  });
}

interface Run {
  readonly text: string;
  /** A hole precedes the run: its first segment is partial (or empty, after a `/`). */
  readonly afterHole: boolean;
  /** A hole follows the run: its last segment is partial. */
  readonly beforeHole: boolean;
}

function runsOf(pieces: readonly Piece[]): Run[] {
  const runs: Run[] = [];
  let text: string | null = null;
  let afterHole = false;
  for (const piece of pieces) {
    if (piece === null) {
      if (text !== null) runs.push({ text, afterHole, beforeHole: true });
      text = null;
      afterHole = true;
    } else {
      text = (text ?? '') + piece;
    }
  }
  if (text !== null) runs.push({ text, afterHole, beforeHole: false });
  return runs;
}

/** A repo-relative path, or null when it is absolute, escapes the repo or is the root itself. */
function normalizeRel(p: string): string | null {
  const normal = path.posix.normalize(p);
  const n = normal.endsWith('/') ? normal.slice(0, -1) : normal;
  if (n === '' || n === '.' || n.startsWith('/') || n === '..' || n.startsWith('../')) return null;
  return n.startsWith('./') ? n.slice(2) : n;
}

/** The paths one run of known text may name (null entries are paths outside the repo). */
function runPaths(run: Run, base: Base, fileDir: string): (string | null)[] {
  let text = run.text;
  if (run.beforeHole) {
    const cut = text.lastIndexOf('/');
    if (cut < 0) return [];
    text = text.slice(0, cut);
  }
  if (base === 'module' && !run.afterHole) {
    // A bare specifier names a package; only a relative one names a file, and only from this file.
    return /^\.\.?\//.test(text) ? [normalizeRel(path.posix.join(fileDir, text))] : [];
  }
  const out: (string | null)[] = [];
  const segments = run.afterHole ? text.split('/').slice(1) : text.split('/');
  if (!run.afterHole) {
    out.push(normalizeRel(text));
    if (base === 'file' || /^\.\.?(?:\/|$)/.test(text)) out.push(normalizeRel(path.posix.join(fileDir, text)));
  }
  segments.forEach((segment, i) => {
    if (PROSE_ROOTS.has(segment)) out.push(normalizeRel(segments.slice(i).join('/')));
  });
  if (run.afterHole) {
    // `join(ROOT, '..', 'AGENTS.md')`: the hole may be any directory, so `.`/`..` right after it
    // can land at the repo root.
    const rest = segments.slice(segments.findIndex((segment) => segment !== '.' && segment !== '..'));
    if (rest.length === 1 && rest[0].endsWith('.md')) out.push(rest[0]);
  }
  return out;
}

/** The repo-relative paths one folded path may name. */
function candidatePaths(read: Read, fileDir: string): string[] {
  const out = runsOf(read.pieces).flatMap((run) => runPaths(run, read.base, fileDir));
  return [...new Set(out.filter((p): p is string => p !== null))];
}

/** Whether reading `p` reads prose: a file that is prose, or a directory prose can lie under. */
function readsProse(p: string, options: ProseReadOptions): boolean {
  const last = p.slice(p.lastIndexOf('/') + 1);
  if (last.lastIndexOf('.') > 0) return isProsePath(p, options);
  if (exceptionFor(p, options) !== null) return false;
  return [p, `${p}/${PROBE}.md`, `${p}/${PROBE}`, `${p}/${PROBE}/${PROBE}.md`].some((probe) => isProsePath(probe, options));
}

/** Audit one file's source text. `file` is the repo-relative path; its extension picks the parser. */
export function auditSource(file: string, text: string, options: ProseReadOptions = {}): ProseReadFinding[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const { sites, consts, functions } = scan(sf);
  const ctx: FileContext = { sf, fileDir: path.posix.dirname(file), consts, readers: findReaders(sites, consts, functions) };
  const findings: ProseReadFinding[] = [];
  const reported = new Set<string>();
  for (const site of sites) {
    const line = sf.getLineAndCharacterOfPosition(site.node.getStart(sf)).line + 1;
    for (const read of readsAt(site, ctx, new Map(), 0)) {
      for (const p of candidatePaths(read, ctx.fileDir)) {
        const key = `${line}\0${p}`;
        if (reported.has(key) || !readsProse(p, options)) continue;
        reported.add(key);
        findings.push({ file, line, path: p });
      }
    }
  }
  return findings;
}

/** Tracked JS/TS source files, minus declarations and generated output. */
export function trackedSourceFiles(root: string): string[] {
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- intentional: the checks run inside the repo's own dev/CI toolchain, which always has a trustworthy `git` on PATH (same call shape as checks/test/repo/tracked-weight.suite.ts)
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out
    .split('\0')
    .filter((rel) => SOURCE_FILE.test(rel) && !DECLARATION_FILE.test(rel) && !GENERATED_DIRS.some((dir) => rel.startsWith(dir)));
}

/** Audit every tracked source file under `root` (default: the working directory). A tracked file
 *  deleted from the working tree is skipped: it has no source to read. */
export function auditRepo(options: ProseReadOptions & { readonly root?: string } = {}): RepoAudit {
  const root = options.root ?? process.cwd();
  const findings: ProseReadFinding[] = [];
  let scanned = 0;
  for (const rel of trackedSourceFiles(root)) {
    const full = path.join(root, rel);
    if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) continue;
    scanned++;
    findings.push(...auditSource(rel, fs.readFileSync(full, 'utf8'), options));
  }
  return { scanned, findings };
}
