## ADDED Requirements

### Requirement: A CI change is classified prose only when every changed path is allowlisted prose
CI SHALL classify every run's change as `prose` or `code` before any other job does work. A change SHALL be `prose` only when every changed path matches a prose glob and matches no exception. Otherwise it SHALL be `code`. The prose globs SHALL be `openspec/**`, `docs/**`, top-level `*.md` files and `.claude/**/*.md`. The exceptions SHALL include every prose path that code in the repo reads, and each exception SHALL name a reader. At introduction they are `docs/sdk-reference.md`, `docs/content-policy.md`, `docs/deploy.md`, `docs/design/system.md`, `docs/design/mockups/**`, `docs/design/system-v1/palette.json` and `docs/store/**`, plus any the prose-reads check finds. The globs, the exceptions and the classification function SHALL live in one dependency-free module, `scripts/lib/change-classification.mjs`, which both the CI classifier and the prose-reads check import.

#### Scenario: A spec-and-docs-only change is prose
- **WHEN** a PR changes only `openspec/changes/x/tasks.md`, `docs/decisions.md` and `DEVLOG.md`
- **THEN** the change is classified `prose`

#### Scenario: One code path makes the whole change code
- **WHEN** a PR changes `docs/harness.md` and `scripts/gate.sh`
- **THEN** the change is classified `code`

#### Scenario: A prose file a suite reads is code
- **WHEN** a PR changes only `docs/sdk-reference.md`
- **THEN** the change is classified `code`

#### Scenario: Non-markdown files under .claude are code
- **WHEN** a PR changes only `.claude/hooks/some-hook.py`
- **THEN** the change is classified `code`

### Requirement: The classifier fails to code on anything it cannot establish
The classifier SHALL diff a `pull_request` change against the merge base of the PR's base and head commits, and a push to an `integration/**` branch against the push's `before` commit. It SHALL treat a rename as a deletion of the old path plus an addition of the new path, and judge both. It SHALL classify the change `code` when any of the following holds: `before` is all zeros, a base commit is not in the fetched history, the diff command fails, the diff is empty, the event is of any other kind, or the classifier throws. It SHALL write its verdict as a job output and SHALL name the deciding path or reason in the run's step summary.

#### Scenario: A rename out of the exceptions is code
- **WHEN** a PR's only change is renaming `docs/deploy.md` to `docs/archive/deploy.md`
- **THEN** the change is classified `code`, because the deleted path is an exception

#### Scenario: A new branch's first push is code
- **WHEN** a push to `integration/x` carries an all-zero `before`
- **THEN** the change is classified `code` with the reason that no base exists

#### Scenario: A classifier error is code
- **WHEN** the diff command exits non-zero
- **THEN** the classifier still writes the verdict `code` and names the error

### Requirement: Every push to main runs the full pipeline
A push to `main` SHALL be classified `code` whatever its diff contains, so every merged change gets the full pipeline. A prose change that a classifier mistake let through therefore still meets the full pipeline on `main`.

#### Scenario: A prose-only merge still runs the full pipeline on main
- **WHEN** a PR classified `prose` merges and its commit is pushed to `main`
- **THEN** the run on `main` executes every full-pipeline step

### Requirement: Required checks always conclude with an explicit verdict and fail closed
The required jobs `quality-gate` and `isolation-suite` SHALL run on every change, including when the classifier job failed, and SHALL conclude with success or failure, never skipped. Each step of the full pipeline SHALL run unless the classifier's output equals exactly `prose`, so a missing, empty or unexpected output runs the full pipeline. On a `prose` change, `quality-gate` SHALL run the dependency install, the build, `openspec validate --all --strict` and the tracked-weight check. On a `prose` change, `isolation-suite` SHALL run a step that records the change as prose only. The workflow's step set SHALL stay a superset of the full pipeline it replaces.

#### Scenario: A prose change finishes on the reduced path
- **WHEN** a PR classified `prose` runs CI
- **THEN** `quality-gate` runs only the install, the build, OpenSpec validation and tracked-weight, `isolation-suite` runs only its record step, and both report success

#### Scenario: A crashed classifier runs everything
- **WHEN** the classifier job fails and produces no output
- **THEN** both required jobs still run and execute every full-pipeline step

#### Scenario: A heavy artifact in a prose change still fails
- **WHEN** a PR classified `prose` adds a `.png` under `openspec/changes/`
- **THEN** `quality-gate` fails on the tracked-weight check

### Requirement: Code reading a prose path fails the gate until an exception covers it
A repo-wide static check in `checks/` SHALL parse every tracked JS/TS source file with the TypeScript compiler API. It SHALL collect the literal paths passed to file-system read calls, `path.join`/`path.resolve` and `new URL(…, import.meta.url)`, including same-file `const` string bindings and template-literal text. It SHALL fail, naming the file, line and path, when such a path or a directory containing it is classified `prose`. The check SHALL prove that it is not vacuous: with the exception list emptied, it SHALL report every exception path that a reader names in the same file that reads it. An exception that is reachable only through cross-file flow (at introduction, `docs/design/system-v1/palette.json`, whose path constant `scripts/lib/design-tokens.ts` exports to another file's computed lookup) SHALL stay in the exception list and SHALL be named as such beside its entry in the rules module.

#### Scenario: A new suite reading a doc fails until it is excepted
- **WHEN** a suite adds `readFileSync(join(ROOT, 'docs', 'evals.md'))` and `docs/evals.md` is not an exception
- **THEN** the prose-reads check fails naming that file, line and `docs/evals.md`

#### Scenario: Emptying the exceptions exposes the known readers
- **WHEN** the check runs with the exception list emptied
- **THEN** its findings include `docs/sdk-reference.md`, `docs/content-policy.md`, `docs/deploy.md` and `docs/design/system.md`
