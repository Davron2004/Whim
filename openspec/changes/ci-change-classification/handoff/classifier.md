# Contract: change classifier

## Rules module — `scripts/lib/change-classification.mjs` (types: `change-classification.d.mts`)
Dependency-free (no imports at all). Paths are repo-relative POSIX, as git reports them.

```ts
export interface ProseException { glob: string; readBy: string } // readBy: repo-relative reader file
export interface ClassifyOptions { exceptions?: readonly ProseException[] } // replaces PROSE_EXCEPTIONS
export interface Classification { kind: 'prose' | 'code'; offending: string | null }
export declare const PROSE_GLOBS: readonly string[];
export declare const PROSE_EXCEPTIONS: readonly ProseException[];
export declare function matchGlob(glob: string, path: string): boolean;
export declare function exceptionFor(path: string, options?: ClassifyOptions): ProseException | null;
export declare function isProsePath(path: string, options?: ClassifyOptions): boolean;
export declare function classifyPaths(paths: readonly string[], options?: ClassifyOptions): Classification;
```
- `isProsePath` = matches a prose glob AND `exceptionFor` is null.
- `classifyPaths`: `prose` iff non-empty and every path is prose; `offending` = first non-prose path;
  `[]` → `{ kind: 'code', offending: null }`. A new exception's `readBy` must exist (suite asserts it).

## CLI — `scripts/ci/classify-change.mjs`
`node <copy>/scripts/ci/classify-change.mjs`, cwd = repo root of a full-history checkout. No args.

| env | used for |
|---|---|
| `GITHUB_EVENT_NAME` | `pull_request` or `push`; anything else → `code` |
| `GITHUB_REF` | push: `refs/heads/main` → `code`; only `refs/heads/integration/**` is diffed, other refs → `code` |
| `CLASSIFY_BASE_SHA`, `CLASSIFY_HEAD_SHA` | pull_request: `git diff --name-status --no-renames -z base...head` |
| `CLASSIFY_BEFORE` | push: empty or all-zero → `code` ("no base"); otherwise unused |
| `CLASSIFY_AFTER` | push: diffed as `$(git merge-base origin/main after)..after` |
| `GITHUB_OUTPUT`, `GITHUB_STEP_SUMMARY` | verdict sinks; each falls back to stdout when unset |

`code` on: a SHA not matching `/^[0-9a-f]{7,64}$/`, a commit absent from the clone, no merge base
with `origin/main`, git failing to start or exiting non-zero, an empty diff, anything thrown.
Both paths of an R/C entry are judged.

Outputs:
- `$GITHUB_OUTPUT` gets `kind=<prose|code>\n` then `count=<changed paths>\n` (`count=0` on a fallback).
- `$GITHUB_STEP_SUMMARY`: `### Change classification: \`<kind>\``, `- Deciding path: \`<path>\`` (code by
  path only), `- Reason: <text>`, `- Changed paths: <n>`.
- Exit 0 once the output is written; exit 1 only when `$GITHUB_OUTPUT` cannot be written.

## Workflow wiring — `.github/workflows/invariants.yml`, job `classify`
1. `actions/checkout` with `fetch-depth: 0`; setup-node 26; no install.
2. Base checkout step (env `CLASSIFY_BASE_SHA`, `CLASSIFY_AFTER`): `base="$CLASSIFY_BASE_SHA"` on
   pull_request, else `base="$(git merge-base origin/main "$CLASSIFY_AFTER")"`; then
   `git worktree add --detach "$RUNNER_TEMP/base" "$base"`. Its failure leaves the job red, no kind.
3. Step `id: classify` (env: all four `CLASSIFY_*`) runs the BASE copy, never the change's own:
   - `$RUNNER_TEMP/base/scripts/ci/classify-change.mjs` missing → writes exactly `kind=code` (no
     `count=`), summary line `base revision has no classifier: full pipeline`, `exit 0` (job green).
   - otherwise `node "$RUNNER_TEMP/base/scripts/ci/classify-change.mjs"`; a crash → job red, no kind.
4. Job outputs: `kind` forced to `code` for a push to main, else `steps.classify.outputs.kind`;
   `count: ${{ steps.classify.outputs.count }}`.
Required jobs (`quality-gate`, `isolation-suite`): `needs: classify`, `if: ${{ !cancelled() }}`; every
step guarded `!= 'prose'` (full) or `== 'prose'` (reduced). A missing/empty kind runs the full path.

## Suite — `checks/test/repo/change-classification.suite.ts`
`npm run checks:test -- --only change-classification`. Pins the workflow shape above (text parser),
runs the classify step's script under bash for the missing and crashing base copy, and spawns the
CLI against a temporary git repo per event shape and fallback.
