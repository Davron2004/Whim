# gate-preconditions

## Purpose

Created by syncing the `harden-gate-preconditions` change. The verification harness checks its own
preconditions and postconditions before trusting a result, and fails with the *accurate* cause
rather than a misleading downstream symptom.

The motivating defect: `git checkout` reports success per invocation, not per file — when it cannot
write a tracked path it warns, updates everything it can, and still exits `0`. A half-applied tree
then reached the gate, whose tamper tripwire compared it against the pinned baseline and reported a
verification-config mismatch, so an operator had to disprove a tamper accusation to discover a
failed checkout. A verification harness that can silently half-apply is worse than one that refuses
to run: everything downstream inherits "the gate passed" as an unverified assumption.

## Requirements

### Requirement: A partial success is never reported as success

Any harness command or documented procedure making a multi-step state change SHALL verify the change
actually landed before reporting success or passing control to a later verification step. Where an
underlying tool reports success despite partial failure, the harness SHALL NOT inherit that verdict.

An **absent** result SHALL be treated the same as a partial one: a step SHALL establish that the
verdict it is waiting on has actually been produced, and SHALL NOT read the absence of a failure
signal as success. This requirement binds runbook procedures as well as scripts — a step written in
markdown that an operator or orchestrator executes is subject to it exactly as shell code is.

#### Scenario: Underlying tool exits zero after a partial write

- **WHEN** a harness command runs an underlying tool that fails to write one or more target files but still exits `0`
- **THEN** the harness SHALL detect the incomplete result and fail with a non-zero exit, rather than proceeding as if the step succeeded

#### Scenario: Complete state change

- **WHEN** the state change applies in full
- **THEN** the harness SHALL proceed silently, adding no output to the success path

#### Scenario: Verdict has not been produced yet

- **WHEN** a step waits on an external verdict and the underlying tool reports that no verdict exists yet, exiting `0`
- **THEN** the step SHALL treat that as *not yet settled* and keep waiting within its bounded timeout, and SHALL NOT report success

#### Scenario: Procedure documented in a runbook

- **WHEN** a runbook step instructs a wait, a check, or a multi-step state change
- **THEN** it SHALL state the positive condition that must hold before proceeding, rather than a condition whose absence is taken to imply success

### Requirement: The full gate judges the committed tip in a worktree of its own

`gatefull` SHALL run the full gate in a worktree created for that run at the branch's committed tip,
outside every other checkout, and SHALL remove it afterwards whatever the outcome. It SHALL leave the
primary checkout and the branch's own worktree unread and unchanged, and SHALL NOT require either to be
clean. Runs SHALL be able to overlap.

#### Scenario: Other checkouts are mid-edit

- **WHEN** `gatefull` runs while the primary checkout is dirty or on another branch, or the branch's own worktree holds uncommitted, untracked or ignored files
- **THEN** the gate sees only the committed tip, and both checkouts are afterwards as they were

#### Scenario: The run ends early

- **WHEN** the gate fails, refuses or is stopped by a signal
- **THEN** its worktree is removed and the exit status is non-zero

#### Scenario: A killed run left its worktree

- **WHEN** an earlier run was killed before it could remove its worktree
- **THEN** the next `gatefull` names it with the command that removes it, and does not delete it itself

### Requirement: A harness checkout is verified to have fully applied

`gatefull` SHALL verify that its worktree holds exactly the target commit, with no untracked file and no
ignored one except `node_modules`, before the gate runs. If it does not, the command SHALL fail and the
message SHALL name the paths and identify an incomplete checkout as the cause, so that the difference is
never reported as a verification-config mismatch. A run that changes a tracked file SHALL NOT pass.

#### Scenario: Checkout cannot write protected paths

- **WHEN** the checkout cannot write one or more tracked files and the resulting tree differs from the target commit
- **THEN** `gatefull` SHALL fail identifying an incomplete checkout and naming the affected paths, and the gate's tamper tripwire SHALL NOT be the reporting mechanism

#### Scenario: Checkout applies completely

- **WHEN** the worktree holds exactly the target commit
- **THEN** `gatefull` SHALL proceed to run the full gate

#### Scenario: The gate edits its own tree

- **WHEN** a check changes a tracked file and every check exits 0
- **THEN** `gatefull` SHALL fail and name the file

### Requirement: A parallel gate passes only when the serial gate's checks all passed

The parallel gate SHALL take its checks from the gate scripts' own `check` lines, with their tripwires
run, and SHALL pass only when every one of them exited 0. A run that only lists the checks SHALL NOT exit
0. When a suite is split, the gate SHALL establish from the shards' own reports that every suite call was
run by exactly one of them, without a hard-coded count.

#### Scenario: A suite call is lost in the split

- **WHEN** every shard exits 0 and a suite call was kept by none of them, or by two
- **THEN** the gate fails and names the call

#### Scenario: A new check or suite

- **WHEN** a `check` line is added to a gate script, or a suite to a split entry
- **THEN** the parallel gate runs it with no other edit

#### Scenario: Memory cap

- **WHEN** the checks together exceed the memory cap
- **THEN** the largest is killed with its children and the gate fails, naming the cap

### Requirement: Harness worktrees resolve packages only from their own install

`scripts/worktree.sh create` SHALL put a worktree where no parent directory holds a `node_modules`, and
SHALL refuse to create one elsewhere. Existing worktrees inside the primary checkout SHALL keep working.

#### Scenario: A package only the primary checkout has

- **WHEN** code in a created worktree imports a package that is installed only in the primary checkout
- **THEN** the import fails, as it would in a clean checkout

### Requirement: Verification runs assert their preconditions

`gatefull` SHALL verify before running that the target branch is related to the configured integration
branch. A run whose baseline cannot be established correctly SHALL fail with that reason stated, rather
than proceeding to produce a verdict against a wrong baseline.

#### Scenario: Target branch unrelated to the integration branch

- **WHEN** the target branch has no ancestry relationship with the configured integration branch, so the derived baseline would not reflect the change under test
- **THEN** `gatefull` SHALL refuse and state that the baseline could not be established

#### Scenario: Baseline helper invoked in a command substitution

- **WHEN** a helper that resolves the baseline is invoked inside a command substitution, where a non-zero exit cannot terminate the calling shell
- **THEN** the caller SHALL check the helper's status explicitly, and SHALL NOT proceed with an empty baseline

### Requirement: Diagnostic signal is preserved, and failure messages name the actual cause

The harness SHALL NOT discard the error output of commands whose failure it can report. A failure
message SHALL identify the condition that actually occurred rather than a downstream symptom, and
SHALL NOT report a failure when the operation succeeded.

#### Scenario: Underlying command emits diagnostics on failure

- **WHEN** a command invoked by the harness writes diagnostics to standard error while failing
- **THEN** those diagnostics SHALL reach the operator rather than being redirected to `/dev/null`

### Requirement: The precondition behaviour is locked by a non-vacuous suite

A suite SHALL assert these behaviours and run in the fast gate. It SHALL assert on failure-message
content, not solely on exit status, because a correct refusal stating the wrong cause is the defect
being prevented. It SHALL include a negative control proving the assertions do not fire on a valid
run.

#### Scenario: Correct refusal with the wrong stated cause

- **WHEN** the harness refuses correctly but attributes the failure to the wrong cause
- **THEN** the suite SHALL fail, because exit status alone does not distinguish the two

#### Scenario: Negative control

- **WHEN** the suite runs against a complete, valid checkout
- **THEN** every precondition assertion SHALL pass, demonstrating the suite is not vacuously failing

### Requirement: The sandbox constraint on control-plane paths is documented as measured

Harness documentation SHALL describe the sandbox's treatment of control-plane paths as measured
rather than as assumed, and SHALL NOT claim that a per-command sandbox exclusion grants write
access to those paths. Where the distinction between documented behaviour, inference, and
unresolved question exists, the documentation SHALL preserve it.

#### Scenario: Documentation describes the carve-out

- **WHEN** harness documentation explains how commands needing control-plane writes or network access are run
- **THEN** it SHALL state that operations writing under the control-plane path require an attended explicit sandbox override or the container, and SHALL NOT attribute that capability to a per-command exclusion list
