## ADDED Requirements

### Requirement: CI runs in full on ready pull requests and on main, never on drafts

The CI workflow SHALL run every job in full on a pull request that is not a draft, on each push to it and when it is marked ready for review, and on every push to `main`. It SHALL run no job on a draft pull request and SHALL NOT run on a push to any other branch. It SHALL NOT vary what it runs by which files changed. A job skipped on a draft SHALL NOT report under a name the `main` ruleset requires, because GitHub counts a skipped job as a passed required check.

#### Scenario: A push to a draft

- **WHEN** a commit is pushed to a draft pull request
- **THEN** no CI job runs, and `quality-gate` and `isolation-suite` are unreported on that commit

#### Scenario: A draft is marked ready

- **WHEN** a draft pull request is marked ready for review
- **THEN** both jobs run in full on its current commit, and the ruleset blocks the merge until they pass

#### Scenario: A docs-only commit on a ready pull request

- **WHEN** a commit that changes only documentation is pushed to a ready pull request
- **THEN** both jobs run in full

## MODIFIED Requirements

### Requirement: External quality iteration happens on a draft PR from the staging branch

The orchestrator SHALL push the staging branch and open a draft PR against `main` (`gh pr create --draft`) so SonarCloud automatic analysis runs on every push; the CI jobs do not run on a draft. The orchestrator SHALL poll the PR's checks (`gh pr checks`) as the trigger and verdict, naming the checks it waits for, and SHALL NOT read a skipped or unreported check as a pass; on a red quality gate it SHALL ingest findings via the sonar-issue-ingestion capability and dispatch a fix-loop round whose integration target is the staging branch, then re-push and re-poll until green. Draft status is the "not yet reviewable" signal: the PR SHALL be flipped to ready-for-review (`gh pr ready`) only after Sonar is green, history cleanup has been applied and force-pushed, and the post-cleanup re-analysis has reported green on the new SHAs. The flip starts CI on the commits to be merged. The orchestrator SHALL notify the human that the PR is ready for their review only once every required check has passed on them, and SHALL return the PR to draft when one fails. Closure SHALL run on the attended host (never the deny-egress container); the human's presence is required, their execution is not.

#### Scenario: Sonar findings round

- **WHEN** SonarCloud reports a red quality gate on the staging-branch PR
- **THEN** findings are ingested programmatically, run through the fix loop with `FIXLOOP_INTEGRATION_BRANCH=integration/<run-id>`, merged serially into the staging branch, and the branch is re-pushed for re-analysis — with no human transcription or push execution

#### Scenario: Ready flip gated on final green

- **WHEN** cleanup has been force-pushed and the re-analysis has not yet reported on the new SHAs
- **THEN** the PR stays in draft until SonarCloud reports green, and only then is flipped to ready-for-review

#### Scenario: CI fails after the ready flip

- **WHEN** a required CI job fails on the PR after it was marked ready
- **THEN** the PR goes back to draft, the failure goes through the fix loop, and the human is not told the PR is ready
