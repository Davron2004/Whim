## Context

CI is one workflow, `.github/workflows/invariants.yml`, with two jobs: `quality-gate` and `isolation-suite`. Both run in full on every push and PR, with no path filter (research-integration.md). The live ruleset "Protect main" requires three checks by name: `quality-gate`, `isolation-suite` and `SonarCloud Code Analysis` (strict). A workflow-level `paths-ignore` would leave the two required checks pending forever, so the jobs must always run and decide for themselves what to do.

What a prose diff can break is mapped in research.md:
- Seven files under `docs/` are inputs to CI suites, and so are `release/store/**`, `deploy/**` and `.github/**`.
- One check covers every tracked file: tracked-weight, which flags files over 1 MB and banned or heavy artifacts under `openspec/changes/`.
- The linters, tsc, knip and the build never read `.md` files, `docs/` or `openspec/`.

## Goals / Non-Goals

**Goals:**
- A prose-only change finishes CI in about 1½ minutes instead of about 9½. Its required checks conclude with an explicit success.
- **Never fail open.** A code change, a prose file a suite reads, a missing base or a classifier failure all run the full pipeline.
- The exception list cannot silently go stale. A new read of a prose path by code fails `checks:test` until an exception covers it.
- A misclassification that slips through is caught on the push to `main`.

**Non-Goals:**
- Finer-grained selection, such as running only the suites a code change touches. That is a dependency-graph problem and a separate change.
- Changing what the full pipeline runs. The steps CI omits today (sdk:test, vstore:test and so on) stay omitted. harness.md is corrected to say so.
- Changing SonarCloud, which runs outside the workflow.

## Decisions

**D1. One shared rules module, one CLI, one classifier job.**
- `scripts/lib/change-classification.mjs` is dependency-free and holds the prose globs, the exceptions (each with the reader that requires it), a minimal glob matcher (`**`, `*`, literal segments) and `classifyPaths(paths) → { kind, offending }`.
- `scripts/ci/classify-change.mjs` is the CLI. It reads the event from the environment, diffs, and writes `kind=prose|code` to `$GITHUB_OUTPUT`. It also writes a step summary naming the deciding path or reason.
- The CLI runs as a new first job, `classify`. It needs no `npm ci`, so it is fast and doesn't depend on the lockfile.
- The static check (D5) imports the same rules module, so the classifier and its guard can't disagree.
- Alternative considered: each job classifies for itself. Rejected because it duplicates logic and means two answers that could differ.

**D2. The diff base for each event; every unknown is `code`.**
- `pull_request`: `git diff --name-status --no-renames <base.sha>...<head.sha>`, the merge-base diff, against a full-history checkout (`fetch-depth: 0`) in the classify job only.
- Push to `integration/**`: `<before>..<after>`. An all-zero `before` (a new branch), or a `before` that isn't in the history (a force-push), gives `code`.
- Push to `main` always gives `code` (D4).
- Any other event, a git error, an empty diff or any thrown exception gives `code`. The script catches everything and still writes `kind=code`.
- `--no-renames` turns a rename into a delete plus an add, so moving `docs/deploy.md` to `docs/old/deploy.md` is judged by both paths.

**D3. Required jobs always run and fail closed on a missing answer.**
- `quality-gate` and `isolation-suite` gain `needs: classify` and `if: ${{ !cancelled() }}`. They therefore run even when `classify` failed.
- The reduced steps are guarded by `needs.classify.outputs.kind == 'prose'`, and every full-path step by `!= 'prose'`.
- A crashed classifier yields no output. An empty value is not `'prose'`, so the full path runs.
- Alternative rejected: a job-level `if: kind == 'code'`. Its skipped job would report success, and when `classify` fails its dependents are skipped, which would turn a classifier crash into a green merge.
- The reduced `quality-gate` runs checkout, setup-node, `npm ci`, `npm run build`, `node_modules/.bin/openspec validate --all --strict` and `npm run checks:test -- --only tracked-weight`. The build costs about 0.3 s and removes any doubt about what a filtered `checks:test` needs.
- The reduced `isolation-suite` runs one step that prints "prose-only change: <n> paths; full suite runs on push to main".
- Both still conclude with an explicit success, never `skipped`, which keeps the closure poll's explicit-verdict rule (staging-integration-lane) met unchanged.

**D4. A push to `main` is always full.** Prevention comes from the classifier plus D5, and detection from the post-merge run on `main`. A misclassified merge then shows as a red `main` within minutes, not as a latent hole. Nobody waits on that run, so it costs nothing.

**D5. A static check keeps the exceptions complete.**
- Two files: `checks/test/repo/prose-reads.ts` holds the logic and `prose-reads.suite.ts` is the suite.
- It walks tracked source files (`git ls-files`, `/\.(?:[cm]?[jt]s|tsx)$/`, excluding `.d.ts` and generated output) and parses them with the TypeScript compiler API, the binding-provenance pattern.
- It collects candidate paths from:
  - the arguments of `fs` read calls (`readFileSync`, `readFile`, `existsSync`, `readdirSync`, `statSync`, `createReadStream`, `opendir`, and their `fs/promises` forms)
  - `path.join`/`path.resolve`/`join`/`resolve`
  - `new URL(x, import.meta.url)`
- Candidates are built from string literals, template-literal text and same-file `const` string bindings. Non-literal parts such as `__dirname` or `ROOT` act as unknown prefixes.
- Each candidate is tested as written, resolved against its file's directory, and from every suffix that begins at a prose root. A directory candidate counts when any prose path that isn't covered by an exception lies under it.
- A candidate classified `prose` is a finding that names the file, the line and the path.
- **Every read counts, not just reads in CI-run code.** That is deliberate: it overshoots toward `code` (`.claude/agents/**` becomes an exception because `sync-codex.mjs` reads it), never toward a skip, and it needs no list of which files CI runs.
- **Non-vacuity:** the suite runs the check with the exception list emptied and asserts that the findings include every exception that research.md's census found. That proves the detector sees the real reads. Fixtures in the suite cover const indirection, template literals, `new URL` relative paths and a directory read.

**D6. Tests reach CI through `checks:test`.**
- `checks/test/repo/change-classification.suite.ts` imports the rules module (the dependency-pins precedent) and spawns the CLI against a temporary git repo (the deps-audit precedent).
- It asserts a known-answer table and every fallback in D2.
- It also checks the workflow text, which is the point where fail-closed depends on spelling:
  - Both required jobs carry `needs: classify` and `if: ${{ !cancelled() }}`.
  - Every condition that references the classify output uses exactly `== 'prose'` or `!= 'prose'`.
  - Every step the full pipeline runs today is still present under `!= 'prose'`, so a reworded condition can't silently drop it.
- `scripts/test/*.test.mjs` was rejected because CI never runs it (research-integration.md).

**D7. Spec wording.** generation-server's "Blocking server suite in CI" still says the `build` and `invariants` jobs MUST NOT be modified, and its scenario says they "remain unchanged". That was written for the server-suite change and now contradicts this one, so a MODIFIED delta restates it in terms of `code` changes. The other "gates CI" requirements stay as they are: guard:metro (generation-contract) and the prompt tripwires (generation-pipeline). Their inputs are code, plus `docs/sdk-reference.md`, which is an exception, so every change that can turn them red still runs them. The new spec states that rule once.

## Risks / Trade-offs

- **[Risk]** A test reads a prose file through a path the static check can't see, such as a computed string, a glob library or `git ls-files`.
  → **Mitigation:** D4 catches it on `main`. Every such read found today is an exception or a whole-repo check (tracked-weight) that the prose path keeps. A reviewer checks any new dynamic read.
- **[Risk]** The prose path skips knip, lint and tsc. A `.md`-only diff can't change their result: none of them reads markdown (research.md).
  → **Mitigation:** `.claude/**` is prose only for `*.md`, and code anywhere else runs in full.
- **[Risk]** The deploy-config suite's workflow-text rules (the npx pin, the Playwright version string and the cache key) must keep holding.
  → **Mitigation:** the new steps use `node` and `node_modules/.bin/` only, and the Playwright lines are kept as they are.
- **[Trade-off]** `classify` adds a third check to every PR and needs a full-history checkout (a few seconds on this repo). It is not a required check, and the closure poll counts it like any other.
- **[Risk]** A new kind of prose that people edit often, such as a new top-level docs folder, gets full runs until someone adds it to the allowlist. This is the intended default: allowlisting is a reviewed edit to the rules module.

## Migration Plan

- The change lands as one PR; nothing else needs migrating.
- **Rollback:** revert the workflow edit. The rules module and the checks are inert without it.
- **End-to-end verification, before closure:** open two scratch PRs into the staging branch, so the PR diff contains only the scratch commit.
  - A docs-only commit must take the reduced path, finish in about 2 minutes or less, and show both required checks as success.
  - A one-line code commit must take the full path.
  - Both scratch PRs are then closed unmerged. The record goes in progress.md.

## Review fixes (added after the whole-change review, 2026-12-03)

**D8. The base revision's classifier decides.** The reviewer found that the PR's own copy of the classifier decides whether that PR's tests run. A PR that breaks the classifier could therefore classify itself `prose` and skip the suite that tests it, and break the push-to-`main` rule along with it.
- The `classify` job checks out the diff base into a second worktree (`git worktree add "$RUNNER_TEMP/base" <base>`) and runs that copy of `scripts/ci/classify-change.mjs`.
- The base is trusted: `main` for a PR, and the merge base with `origin/main` for a push.
- If the base has no classifier (the PR that introduces it, or a base older than it), the classify step writes `kind=code`, adds a step-summary line "base revision has no classifier: full pipeline" and exits 0 (job green). A failed base checkout or merge-base, or a crashing base classifier, leaves the job red with no `kind`, and the full path runs.
- The workflow also forces `kind` to `code` for a push to `main` in its output expression, independently of any script.

**D9. A push is classified against the merge base with `main`.** Classifying against `before` let a ledger-only push to a staging branch post a reduced `quality-gate`, while the PR run on the same commit ran in full. Both now diff from the merge base with `origin/main`, so they agree.

**D10. A prose extension list.** A `.ts` or `.json` under `docs/` is read by tsc, ESLint or code. Prose now also requires an extension from a fixed list (spec); anything else is code wherever it lives.

**D11. Detector blind spots closed.**
- Leading `.`/`..` segments after a non-literal root no longer hide a top-level `*.md`. This was a live case: `sync-codex.mjs` reaches `AGENTS.md` through `join(ROOT, '..')`.
- Static and dynamic import specifiers count as reads.
- The cross-file `palette.json` read stays the one documented, hand-kept exception.
