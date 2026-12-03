## Why

Every push and PR runs the whole CI pipeline, whatever it touches. A change that only edits specs, docs or archived change folders waits about 9½ minutes for the build, the Node suites and three headless-Chromium suites (PR #313: quality-gate 2m08s, isolation-suite 9m29s). Almost none of that can go red on prose. CI should tell prose-only changes from code changes and run only what prose can break. It must never mark a code change, or a prose file some test reads, as safe to skip.

## What Changes

- A new **change classifier** runs as the first job of `.github/workflows/invariants.yml`. It is a dependency-free Node script that lists the changed paths and labels the change `prose` or `code`.
  - A change is `prose` only when every changed path matches the prose allowlist and none matches an exception.
  - Renames count as a delete plus an add, so both paths are judged.
  - A missing base, an unreadable diff or any error yields `code`.
- **The prose allowlist:** `openspec/**`, `docs/**`, root-level `*.md` and `.claude/**/*.md`.
- **The exceptions,** prose files a CI suite reads (research.md):
  - `docs/sdk-reference.md`, `docs/content-policy.md`, `docs/deploy.md`
  - `docs/design/system.md`, `docs/design/mockups/**`, `docs/design/system-v1/palette.json`
  - `docs/store/**`
- **Both required checks keep their names and always run** (`quality-gate`, `isolation-suite`). Each finishes with an explicit success or failure, never `skipped`.
  - On a `prose` change, `quality-gate` runs `npm ci`, `openspec validate --all --strict` and the tracked-weight check, and `isolation-suite` runs one step recording that the change is prose only.
  - A `code` change, or a classifier that failed or gave no output, runs the full pipeline exactly as today.
- **Pushes to `main` always run the full pipeline,** whatever the classifier says. A misclassified change is caught right after it merges.
- **A new static check in `checks/`** finds every literal path the code reads (`readFileSync`, `readFile`, `existsSync`, `readdirSync`, `path.join`, `path.resolve`, `new URL` and similar). It fails when a read path is classified `prose`, naming the path. A test that starts reading a doc therefore forces a new exception before it can merge.
- A **known-answer test** pins the classifier's verdicts: prose-only diffs, exception paths, code paths, renames across the boundary, and the error and missing-base fallbacks.
- `docs/harness.md` describes the two CI paths.

## Capabilities

### New Capabilities
- `ci-change-classification`:
  - The prose/code classification of a CI change: the allowlist, the exceptions and the fail-to-`code` rule.
  - The reduced prose path, and required checks that always conclude explicitly.
  - The full run on every push to `main`.
  - The static check that keeps the exceptions complete.

### Modified Capabilities
- `generation-server`: "Blocking server suite in CI" no longer freezes the CI jobs. `server:test` stays a blocking gate on every change classified `code`. The closure poll's explicit-verdict rule (staging-integration-lane) is met unchanged, because the required checks still conclude success or failure.

## Impact

- `.github/workflows/invariants.yml`: a new first job; both jobs gain a dependency on it plus step conditions.
- `scripts/lib/change-classification.mjs` (the rules) and `scripts/ci/classify-change.mjs` (the CLI), both dependency-free.
- `checks/test/repo/`: the classifier suite and the prose-reads static check, both registered in `checks/test/acceptance.ts`.
- `docs/harness.md` (its CI row, which is already inaccurate) and `invariants/sandbox-isolation/README.md:81`.
- Workflow-content constraints in `server/test/deploy-config.suite.ts` must keep holding: the npx pin rule and the Playwright version rule.
- No product code, SDK, runtime or server behavior changes.
