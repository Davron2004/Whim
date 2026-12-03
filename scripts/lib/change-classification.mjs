/**
// scratch: code-path CI check, never merged
 * Which changed paths are prose (spec `ci-change-classification`). CI classifies every run's change
 * as `prose` or `code` before any other job works (`scripts/ci/classify-change.mjs`); the prose-reads
 * check keeps the exceptions honest. Both import this module, so the rules live in one place.
 *
 * A change is `prose` only when every changed path matches a prose glob, has a prose extension and
 * matches no exception. Any other extension, or none (a dotfile such as `.gitignore`), is code
 * wherever it lives: tsc, ESLint or a script reads a `.ts` or `.json` under `docs/` too. An
 * exception is a prose-looking path that code in the repo reads: changing it can fail a suite, so it
 * runs the full pipeline. Every exception names its reader, a repo-relative file.
 *
 * Paths are repo-relative POSIX, as git reports them. The glob matcher knows `**` (zero or more
 * whole segments), `*` (any run of characters inside one segment) and literal text, nothing else.
 */

/** @type {readonly string[]} */
export const PROSE_GLOBS = Object.freeze(['openspec/**', 'docs/**', '*.md', '.claude/**/*.md']);

/** The extensions (after the last dot of the file name, case-sensitive) a prose path needs. */
const PROSE_EXTENSIONS = new Set([
  'md', 'markdown', 'txt', 'tsv', 'yaml', 'yml', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'pdf', 'html', 'css',
]);

/** @type {readonly { glob: string, readBy: string }[]} */
export const PROSE_EXCEPTIONS = Object.freeze([
  { glob: 'docs/sdk-reference.md', readBy: 'server/src/generation/prompts/inputs.ts' },
  { glob: 'docs/content-policy.md', readBy: 'server/src/generation/prompts/inputs.ts' },
  { glob: 'docs/deploy.md', readBy: 'server/test/deploy-config.suite.ts' },
  { glob: 'docs/design/system.md', readBy: 'scripts/lib/design-tokens.ts' },
  { glob: 'docs/design/mockups/**', readBy: 'scripts/lib/design-tokens.ts' },
  // Reachable only through cross-file flow: design-tokens.ts exports the path as PALETTE_JSON and
  // another file reads it, so the prose-reads check cannot see this read. Keep it by hand, although
  // its `.json` extension already makes it code: the entry records the reader.
  { glob: 'docs/design/system-v1/palette.json', readBy: 'scripts/lib/design-tokens.ts' },
  { glob: 'docs/store/**', readBy: 'checks/test/release/store-listing.suite.ts' },
  { glob: '.claude/agents/**', readBy: 'scripts/sync-codex.mjs' },
  { glob: 'AGENTS.md', readBy: 'scripts/sync-codex.mjs' },
]);

/** One glob segment as an anchored regex: `*` is any run of characters, the rest is literal. */
function segmentPattern(segment) {
  const body = segment
    .split('*')
    .map((part) => part.replaceAll(/[\\^$.|?+()[\]{}]/g, String.raw`\$&`))
    .join('.*');
  return new RegExp(`^${body}$`);
}

function matchSegments(globSegments, pathSegments) {
  if (globSegments.length === 0) return pathSegments.length === 0;
  const [head, ...rest] = globSegments;
  if (head === '**') {
    for (let skip = 0; skip <= pathSegments.length; skip++) {
      if (matchSegments(rest, pathSegments.slice(skip))) return true;
    }
    return false;
  }
  if (pathSegments.length === 0) return false;
  return segmentPattern(head).test(pathSegments[0]) && matchSegments(rest, pathSegments.slice(1));
}

/** Whether the repo-relative `path` matches `glob`. */
export function matchGlob(glob, path) {
  return matchSegments(glob.split('/'), path.split('/'));
}

/** The exception `path` falls under, or null. `options.exceptions` replaces the default list. */
export function exceptionFor(path, options = {}) {
  const exceptions = options.exceptions ?? PROSE_EXCEPTIONS;
  return exceptions.find((entry) => matchGlob(entry.glob, path)) ?? null;
}

/** Whether the file name has a prose extension. A leading dot starts a dotfile's name, not an extension. */
function hasProseExtension(path) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && PROSE_EXTENSIONS.has(name.slice(dot + 1));
}

/** Whether one path is prose: it matches a prose glob, has a prose extension and matches no exception. */
export function isProsePath(path, options = {}) {
  return PROSE_GLOBS.some((glob) => matchGlob(glob, path)) && hasProseExtension(path) && exceptionFor(path, options) === null;
}

/**
 * `{ kind, offending }`: `prose` when every path is prose, otherwise `code` with `offending` the
 * first path that is not. An empty list is `code` with `offending` null: no paths proves nothing.
 */
export function classifyPaths(paths, options = {}) {
  if (paths.length === 0) return { kind: 'code', offending: null };
  const offending = paths.find((path) => !isProsePath(path, options));
  return offending === undefined ? { kind: 'prose', offending: null } : { kind: 'code', offending };
}
