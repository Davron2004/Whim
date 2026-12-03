## 1. Classification rules and CLI

- [x] 1.1 Add `scripts/lib/change-classification.mjs`, dependency-free.
  - Exports the prose globs, the exceptions as `{ glob, readBy }` entries and a minimal glob matcher (`**`, `*`, literal segments).
  - `classifyPaths(paths)` returns `{ kind: 'prose' | 'code', offending }`; `isProsePath(path)` tests one path.
  - Seed the exceptions from research.md's census, each naming its reader (design D1).
- [x] 1.2 Add `scripts/ci/classify-change.mjs`, the CLI.
  - Reads `GITHUB_EVENT_NAME`, the ref, the base/head SHAs (pull_request) and before/after (push) from the environment.
  - Diffs with `git diff --name-status --no-renames` and takes both paths of every entry.
  - Applies every fallback to `code` in design D2; a push to `main` is always `code` (D4).
  - Wraps everything in a catch that still writes `kind=code`.
  - Writes `kind=` to `$GITHUB_OUTPUT` and a markdown step summary (the verdict, the deciding path or reason, the path count) to `$GITHUB_STEP_SUMMARY` when set; prints both to stdout otherwise.
- [x] 1.3 Add `checks/test/repo/change-classification.suite.ts` and register it in `checks/test/acceptance.ts` (an import plus an `await` in `main()`).
  - A known-answer table: every scenario in the spec's classification requirement, an exception directory glob, a top-level `.md` against a nested `README.md` outside the prose roots, and a `.claude` markdown file against a non-markdown one.
  - Spawn the CLI against a temporary git repo for: a prose-only PR, a code PR, a rename out of an exception, an all-zero `before`, an unknown base SHA, an empty diff, a push to `main`, an unknown event and a failing git (bad `PATH`). Each asserts the `$GITHUB_OUTPUT` content.
- [x] 1.4 Red-check 1.3. Make `classifyPaths` return `prose` for an unmatched path, and make the CLI's catch write nothing; the suite must fail on each. Record the result in the chain report.

## 2. Prose-reads static check

- [x] 2.1 Add `checks/test/repo/prose-reads.ts`, the logic module (design D5).
  - Enumerate tracked source files with `git ls-files`, using the tracked-weight precedent with its reasoned eslint-disable.
  - Parse with the TypeScript compiler API.
  - Collect candidate paths from fs read calls, `join`/`resolve` and `new URL(x, import.meta.url)`, resolving same-file `const` string bindings and template-literal text.
  - Test each candidate as written, resolved against its file's directory, and from every suffix that starts at a prose root. A directory candidate counts when uncovered prose lies under it.
  - Classify through `scripts/lib/change-classification.mjs` and return findings as `{ file, line, path }`.
- [x] 2.2 Add `checks/test/repo/prose-reads.suite.ts`, registered in `acceptance.ts`.
  - The real repo yields zero findings.
  - With exceptions emptied, the findings include `docs/sdk-reference.md`, `docs/content-policy.md`, `docs/deploy.md` and `docs/design/system.md`.
  - In-memory fixtures for const indirection, a template literal, a relative `new URL`, a directory read and a `join(ROOT, 'docs', 'evals.md')` read are each flagged.
  - A non-read string mention (a log message naming `docs/harness.md`) is not flagged.
- [x] 2.3 Run the check over the repo and add an exception, with its reader, for every real prose read it reports (for example `.claude/agents/**` via `scripts/sync-codex.mjs`). Do not narrow the detector to make a finding go away. Each new exception is listed in the chain report.
- [x] 2.4 Red-check 2.2. Delete the `docs/sdk-reference.md` exception; the real-repo assertion must fail naming `server/src/generation/prompts/inputs.ts`. Then restore it.

## 3. Workflow, workflow-shape test and docs

- [x] 3.1 Rewrite `.github/workflows/invariants.yml` (design D2–D4).
  - Add a `classify` job: full-history checkout (`fetch-depth: 0`), setup-node 26 with no `npm ci`, run `node scripts/ci/classify-change.mjs`, output `kind`.
  - Give `quality-gate` and `isolation-suite` `needs: classify` and `if: ${{ !cancelled() }}`.
  - Guard every existing step with `needs.classify.outputs.kind != 'prose'`.
  - Add the reduced `quality-gate` steps under `== 'prose'`: install, build, `node_modules/.bin/openspec validate --all --strict`, `npm run checks:test -- --only tracked-weight`.
  - Add the `isolation-suite` record step under `== 'prose'`.
  - Keep the Playwright install line, the cache key and every `npx` pin as they are (deploy-config.suite.ts rules).
  - Update the header comment to describe the two paths.
- [x] 3.2 Extend `change-classification.suite.ts` with workflow-shape assertions over `invariants.yml`'s text (design D6).
  - Both required jobs carry `needs: classify` and `if: ${{ !cancelled() }}`.
  - Every expression that references `needs.classify.outputs.kind` compares with exactly `== 'prose'` or `!= 'prose'`.
  - Each of today's full-pipeline commands is present under a `!= 'prose'` step: build, typecheck, lint, knip, openspec validate, the tripwire, server:test, guard:metro, stores:firestore:test, storage:test, bridge:test, launcher:test, checks:test, invariants, bridge:invariants.
  - The `classify` step runs `node scripts/ci/classify-change.mjs`.
- [x] 3.3 Red-check 3.2. Change one guard to `== 'code'`, and separately delete the `bridge:invariants` step; the suite must fail on each.
- [x] 3.4 Rewrite the CI row in `docs/harness.md` (:110) to describe the classify job, the reduced and full paths, the always-full push to `main`, and what CI actually runs (correcting "every Node suite" and "all three Chromium runners"). Update `invariants/sandbox-isolation/README.md:81` to match. Only that line: `invariants/` is owner-authored, so the README line is the only edit there.
- [x] 3.5 Run `./scripts/gate.sh` and the targeted `npm run server:test -- --only deploy-config` on the chain tip, so the deploy-config workflow rules pass against the new workflow. (Amended at dispatch: gate-full runs once on the merged tip, apply step 10.)
- [x] 3.6 Annotate the `docs/design/system-v1/palette.json` exception in `scripts/lib/change-classification.mjs` as reachable only by cross-file flow, so it stays hand-maintained. (Added at dispatch after chain-2's report.)

## 5. Review fixes (chain-4)

- [x] 5.1 Workflow (D8, D4):
  - `classify` checks out the diff base into `$RUNNER_TEMP/base` with `git worktree add` and runs that copy of `scripts/ci/classify-change.mjs`, with the repo checkout as its cwd. A missing base classifier means no `kind` is written, so the full path runs.
  - The job's `kind` output expression forces `code` for a push to `refs/heads/main`.
  - The isolation-suite record step prints the changed-path count, from a new `count` output.
  - Update the shape pins in `change-classification.suite.ts`, including a pin that the classify step runs the base copy and that the `main` force sits in the output expression.
- [x] 5.2 Classifier (D9, D10):
  - A push to `integration/**` diffs from `git merge-base origin/main <after>`; failing to compute it gives `code`. Pull requests are unchanged.
  - Add the prose extension list to `isProsePath`.
  - Known-answer cases: `docs/notes/x.ts`, `docs/x.json`, `openspec/changes/x/.openspec.yaml` (prose), a dotfile.
  - CLI cases: a ledger-only push on a branch whose merge-base diff contains code is `code`; a path with a space and a unicode name; a push to a non-integration branch; a non-SHA `after`; an unwritable `GITHUB_OUTPUT` (exit 1, no `kind`).
  - Move the temp-dir creation ahead of the `try` so no fixture leaks.
- [x] 5.3 Prose-reads (D11):
  - Strip leading `.`/`..` segments after a hole before the top-level `*.md` rule.
  - Treat `import`/`require`/dynamic `import()` specifiers as reads relative to their file.
  - Add the exceptions the repo then reports, with their readers (at least `AGENTS.md`, read by `scripts/sync-codex.mjs`).
  - Fixtures: `join(ROOT, '..', 'README.md')`, an import of a `.md`/`.json` under `docs/`.
- [x] 5.4 `docs/harness.md` CI row:
  - Name the base-revision classifier and the merge-base diff.
  - Add the codex-mirror check to "not in CI".
  - Leave `invariants/sandbox-isolation/README.md` unchanged; its wording is owner-approved.
- [x] 5.5 Red-check:
  - Make the PR-copy classifier return `prose` for everything, and show the shape pin and a known-answer test fail.
  - Revert the `..`-stripping, and show the AGENTS.md fixture fails.
  - Run `./scripts/gate.sh` and the targeted `server:test -- --only deploy-config`.

## 4. End-to-end verification on GitHub (orchestrator, at closure)

- [ ] 4.1 After the staging branch is pushed, open scratch PR A from a branch off the staging tip into the staging branch, with one docs-only commit (a line in `docs/harness-feedback/README.md`).
  - Confirm `classify` says `prose`, `quality-gate` and `isolation-suite` succeed on the reduced path, and total wall time is ≤ about 2½ minutes.
  - Record the run URL and timings in progress.md.
- [ ] 4.2 Open scratch PR B the same way, with a one-line code commit (a comment in `scripts/lib/change-classification.mjs`).
  - Confirm `classify` says `code` and every full-pipeline step runs. Record the run URL.
- [ ] 4.3 Close both scratch PRs unmerged and delete their branches. Confirm the staging PR into `main` ran the full pipeline.
