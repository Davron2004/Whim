# Contract: change classifier (chain-1)

## Rules module — `scripts/lib/change-classification.mjs` (types: `change-classification.d.mts`)
Dependency-free (no imports at all). Paths are repo-relative POSIX, as git reports them.

```ts
export interface ProseException { glob: string; readBy: string } // readBy: repo-relative reader file
export interface ClassifyOptions { exceptions?: readonly ProseException[] } // replaces PROSE_EXCEPTIONS
export interface Classification { kind: 'prose' | 'code'; offending: string | null }
export declare const PROSE_GLOBS: readonly string[];            // openspec/**, docs/**, *.md, .claude/**/*.md
export declare const PROSE_EXCEPTIONS: readonly ProseException[];
export declare function matchGlob(glob: string, path: string): boolean;
export declare function exceptionFor(path: string, options?: ClassifyOptions): ProseException | null;
export declare function isProsePath(path: string, options?: ClassifyOptions): boolean;
export declare function classifyPaths(paths: readonly string[], options?: ClassifyOptions): Classification;
```
- Glob syntax: `**` = zero or more whole segments; `*` = any run inside one segment; all else literal.
- `isProsePath` = matches a prose glob AND `exceptionFor` is null. Run with `{ exceptions: [] }` to
  ask "would this be prose without the exceptions".
- `classifyPaths`: `prose` iff non-empty and every path is prose; `offending` = first non-prose path;
  `[]` → `{ kind: 'code', offending: null }`.
- Adding an exception (chain-2): append `{ glob, readBy }` to `PROSE_EXCEPTIONS`. `readBy` must be an
  existing repo file (the suite asserts it exists) and the glob must lie inside a prose glob.

## CLI — `scripts/ci/classify-change.mjs`
Run `node scripts/ci/classify-change.mjs` from the repo root of a full-history checkout. No args.

Env inputs:
| var | used for |
|---|---|
| `GITHUB_EVENT_NAME` | `pull_request` or `push`; anything else → `code` |
| `GITHUB_REF` | push: `refs/heads/main` → `code` always; only `refs/heads/integration/**` is diffed, other pushes → `code` |
| `CLASSIFY_BASE_SHA`, `CLASSIFY_HEAD_SHA` | pull_request: `git diff --name-status --no-renames -z base...head` |
| `CLASSIFY_BEFORE`, `CLASSIFY_AFTER` | push: `before..after`; empty or all-zero `before` → `code` ("no base") |
| `GITHUB_OUTPUT`, `GITHUB_STEP_SUMMARY` | where the verdict goes; each falls back to stdout when unset |

Falls back to `code` on: a SHA not matching `/^[0-9a-f]{7,64}$/`, a commit absent from the clone
(`git cat-file -e`), git failing to start or exiting non-zero, an empty diff, anything thrown.
Every path of every diff entry is judged (both sides of an R/C line).

Outputs:
- `$GITHUB_OUTPUT` gets exactly one line appended: `kind=prose` or `kind=code`.
- `$GITHUB_STEP_SUMMARY` gets markdown: `### Change classification: \`<kind>\``, then
  `- Deciding path: \`<path>\`` (code by path only), `- Reason: <text>`, `- Changed paths: <n>`.
- Exit 0 whenever the output line was written (including every fallback); exit 1 only when
  `$GITHUB_OUTPUT` cannot be written.

Workflow wiring (chain-3): pull_request → `CLASSIFY_BASE_SHA=${{ github.event.pull_request.base.sha }}`,
`CLASSIFY_HEAD_SHA=${{ github.event.pull_request.head.sha }}`; push → `CLASSIFY_BEFORE=${{ github.event.before }}`,
`CLASSIFY_AFTER=${{ github.event.after }}`. Checkout needs `fetch-depth: 0`.

## Suite — `checks/test/repo/change-classification.suite.ts`
Exports `run(): Promise<void>`; registered in `checks/test/acceptance.ts` (`runChangeClassification`).
Targeted run: `npm run checks:test -- --only change-classification`.
To add assertions: add `await test('<title>', () => { ... })` blocks inside `run()` using `test`/`assert`
from `../harness`. Put repo-file checks (e.g. workflow shape, reading `.github/workflows/*.yml` from
`ROOT = process.cwd()`) before the `const fixture = makeFixture()` line; CLI scenarios go inside its
`try` and use `classify(fixture, pullRequest(base, head) | push(ref, before, after), pathOverride?)`
plus `assertVerdict(run, kind, summaryNeedle, label)`. Fixture commits: c0 root; c1 prose-only;
c2 adds `scripts/gate.sh`; c3 renames `docs/deploy.md` → `docs/archive/deploy.md`; c4 empty; `orphan` unrelated root.
