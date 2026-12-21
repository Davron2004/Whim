## Why

CI took about 9½ minutes on every push, docs-only pushes and drafts included. The owner rarely needs CI on a draft. The first answer, a classifier that shortened CI for prose-only changes (PR #315), was large and could let untested code reach `main` with green checks.

## What Changes

- CI runs in full on a ready pull request and on pushes to `main`. A draft runs nothing, and staging branches no longer run CI on push.
- A job skipped on a draft never reports under a name the ruleset requires.
- Closure runs CI once, after the ready flip. `fixloop.sh checkverdict` takes the names of the checks it waits for and no longer settles on skipped jobs.

## Impact

`.github/workflows/invariants.yml`, `scripts/fixloop.sh`, the closure runbooks, `docs/harness.md`, decision #90, and the `staging-integration-lane` spec. No product code.
