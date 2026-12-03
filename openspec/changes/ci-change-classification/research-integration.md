# Research digest: where `ci-change-classification` attaches (checks/, scripts/, knip, gate, closure poll, specs)

Second researcher pass, saved condensed. research.md covers which prose files CI reads.

## Relevant files
- `.github/workflows/invariants.yml`: the only workflow; jobs `quality-gate` (:24), `isolation-suite` (:56); `actions/checkout@v5` at default shallow depth (:27, :61); `on:` push to `main` + `integration/**`, and `pull_request` (:16-21).
- `checks/test/acceptance.ts`: the checks:test entry; imports repo suites (:31-43), calls them from `main()` (:1453-1484). `checks/test/run.mjs` bundles it with esbuild (`external: ['typescript']`, `tsconfigRaw: '{}'`, :32-36).
- `scripts/lib/only-filter.mjs`: `--only` filters suite calls in the entry's source text.
- `checks/test/repo/tracked-weight.suite.ts`, `checks/test/repo/binding-provenance.ts` (+ `.suite.ts`): repo-wide suite patterns.
- `checks/test/repo/dependency-pins.suite.ts`, `checks/test/repo/deps-audit.suite.ts`: checks suites testing `scripts/*.mjs` modules.
- `scripts/gate.sh`, `scripts/gate-full.sh`, `scripts/removal-ratchet.mjs`, `scripts/fixloop.sh` (`checkverdict`).
- `knip.json`; knip 6.47.0 github-actions plugin.
- `server/test/deploy-config.suite.ts`: the only suite reading workflow text.
- `docs/harness.md:110` (CI row), §4.3; `invariants/sandbox-isolation/README.md:81`.

## Current behavior
- **Adding a repo suite:** a `*.suite.ts` exporting `run(): Promise<void>`, using `test`/`assert` from `../harness` (tracked-weight.suite.ts:15,104); registered by an import (`import { run as runX } from './repo/x.suite'`, acceptance.ts:37) and an `await runX()` in `main()` (:1477). Pure logic may sit in a sibling non-suite module (binding-provenance.ts exports `auditSource`/`auditRepo`; its suite imports them, :9). `checks/index.ts` `PASSES` is for mini-app passes only (binding-provenance.ts:3-5).
- **File enumeration:** tracked-weight uses `execFileSync('git', ['ls-files','-z'])` (:81, with a reasoned eslint-disable for `sonarjs/no-os-command-from-path`, :80). binding-provenance walks with recursive `fs.readdirSync` from `process.cwd()` (:177-198), skipping dot-dirs, `node_modules`, top-level `android`, `ios`, `openspec`, `docs` (:53), matching `/\.(?:[cm]?[jt]s|tsx)$/` (:50), skipping `.d.ts`, with a text pre-filter (:190).
- **Parser:** the TypeScript compiler API (`import ts from 'typescript'`, binding-provenance.ts:27; `ts.createSourceFile(..., true, scriptKind)` + `ts.forEachChild`, :147-171).
- **`--only`:** each `runX()` is named by its import specifier minus `./` (`repo/tracked-weight.suite`) and its punctuation-free function name (only-filter.mjs:52-57, :91); case-insensitive substring; no match exits 1 (:63-69). `--only tracked-weight` selects exactly one unit.
- **Build dependency:** the full checks:test needs `npm run build` (webview-floor.suite.ts:35 asserts the gitignored `src/runtime/generated/runtime-artifacts.json`). A filtered run probably does not (the filter drops calls, not imports); not confirmed by running.
- **scripts/:** no `scripts/ci/` exists; standalone `.mjs` scripts in `scripts/`, helpers in `scripts/lib/`. No workflow step invokes a repo script today (every step is `npm run …` or `node_modules/.bin/…`). `scripts/test/*.test.mjs` are framework-free (`node:assert/strict`) and run only by gate.sh (:86-90), never by CI. The CI-reaching pattern is a checks suite: dependency-pins.suite.ts:12 imports `scripts/lib/dependency-pins.mjs`; deps-audit.suite.ts:16,58 spawns `scripts/deps-audit.mjs`. ESLint covers `**/*.mjs` (eslint.config.mjs:94).
- **knip:** the root `project` globs (knip.json:37-45) exclude `scripts/**`, so knip never reports a scripts file unused; `checks/test/**` is an entry (:32). The github-actions plugin parses each `run:` with `optionalBinaries: true` (index.js:9,39); inferred, not tested: `node scripts/ci/x.mjs` becomes an entry and a bare `git` is not reported.
- **CONFIG_SET tripwire** (gate.sh:27-35): `scripts/gate.sh scripts/gate-full.sh scripts/fixloop.sh scripts/git-cleanup-check.sh scripts/sync-codex.mjs scripts/worktree.sh scripts/removal-ratchet.mjs .claude/hooks .claude/settings.json .claude/agents .claude/commands .claude/fixloop/grants .codex build invariants`. Not `.github/**`, `checks/**` or `scripts/ci/**` (#87).
- **Removal ratchet:** only `CODE = /\.(?:tsx?|mjs|cjs|js|sh)$/` files (removal-ratchet.mjs:77), so workflow step edits are invisible to it. It counts assertions/tests under any `test/` dir; deletion-only for `checks/` outside `test/`; skips `fixtures/`, `invariants/` (:80-87). An import of a `*.suite` module counts as one test declaration (harness.md:175). Dropping a `runX()` call is a documented gap (harness.md:191-192; #78).
- **Closure poll:** staging-integration-lane spec.md:119-125: the poll SHALL wait while any required check is pending or no checks exist, and conclude only when every required check has reported an explicit pass or fail; scenarios :127-140. Implementation `scripts/fixloop.sh checkverdict <rc> <file>` (:311-360) over `gh pr checks <n>` (apply.md:51, no `--required`, so every check counts): `pass|success|skipping|skipped|neutral` settle as pass (:344); `fail|failure|error|cancelled|…` fail (:345); `pending|queued|in_progress|…` wait (:347); unknown = pending; zero checks = exit 8. fixloop-preflight.test.sh:507-508 asserts a skipped check settles.

## Constraints and invariants
- deploy-config.suite.ts requires: `invariants.yml` contains `runs-on:` (:3825); every `npx`/`npm exec` in any workflow carries a lockfile-version `--package=` pin (:3795-3826); `--package=playwright@<lock version>` present (:242); a `playwright-${{ runner.os }}-<version>` cache key present (:243, :3865). No suite asserts the set of steps (all test dirs grepped).
- Specs that say what CI runs: generation-server spec.md:278-285 (`server:test` SHALL be a blocking CI gate "alongside the existing `build` + `invariants` gates (which it MUST NOT modify)"; scenario: CI fails "while the pre-existing `build` + `invariants` jobs remain unchanged"); generation-contract spec.md:250 (`guard:metro` "SHALL run in CI as a blocking gate"); generation-pipeline spec.md:175 (SDK-export and few-shot tripwires "SHALL gate this in CI"); staging-integration-lane spec.md:43 (ruleset requires status checks), :71 (`pull_request` jobs run on every push; `gh pr checks` is trigger and verdict). No spec names `quality-gate` or `isolation-suite`.
- The workflow header (:12-13) calls a diff to it security-critical (#28). deploy-config.suite.ts:3785-3791: workflow tools are the lockfile's binaries, never unpinned npx.

## Integration points
- New `checks/test/repo/<name>.suite.ts` (+ optional sibling logic module), import at acceptance.ts:31-43, call in `main()` :1453-1484.
- A classifier module test reaches CI only through checks:test (direct import or spawn precedent).
- Workflow `on:` block and both jobs; checkout depth.
- Docs describing CI: harness.md:110; invariants/sandbox-isolation/README.md:81; historical only: DEVLOG.md:322, :655, decisions.md:394.

## Risks and unknowns
- harness.md:110 is already wrong: it says "every Node suite" (CI omits vstore:test, sdk:test, evals:test, `scripts/test/*`) and "all three Chromium invariant runners" (CI runs two; gate-full runs more).
- A shallow checkout has no base commit to diff; a first push to a new branch has an all-zero `before`. I did not check how event payloads supply base SHAs.
- Required check names live in the live ruleset; ruleset-probe.mjs:47 only checks `required_status_checks` exists. (Main thread verified 2026-12-03 via the API: ruleset "Protect main" requires `SonarCloud Code Analysis`, `quality-gate`, `isolation-suite`, strict.)
- I did not verify the tracked-weight path without `npm run build`, or knip on a `node scripts/ci/x.mjs` step.
- A third job adds one more check to `gh pr checks`; classified like the others.

## Open questions for the planner
1. Classifier known-answer test in CI (checks suite) or gate.sh only?
2. Does the ruleset need to list the classifier job?
3. Do generation-server :285 "remain unchanged" and generation-pipeline :175 need delta edits?
