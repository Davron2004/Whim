# The Whim coding harness — canonical reference

> **This is the single source of truth for how Claude Code builds this repo.** Where any other
> document disagrees with this one, this one wins. Superseded design docs (kept for their
> spike evidence and decision rationale): [`archive/harness-build-guide.md`](./archive/harness-build-guide.md)
> (the original sequential single-tree design, June 2026) and
> [`archive/parallel-fix-loop.md`](./archive/parallel-fix-loop.md) (the worktree-parallel redesign
> and its validation log — bare §references elsewhere in the repo point into it).
> Visual pipeline diagrams: [`coding-harness-diagram.md`](./coding-harness-diagram.md).
>
> Runbooks and enforcement live in **real files, not in this doc** — this doc explains the *why*
> and the map; the pointed-at file is always authoritative for the *how*.

## 1. Principles

1. **Exit codes decide, prose reports claim.** The gate scripts and `fixloop.sh` subcommands are
   the definition of done; an agent's "all good" is never evidence.
2. **Information flows through files, never through context.** research.md → proposal artifacts →
   chains.md → handoff contracts → progress.md/dispositions.md ledgers. Every artifact is markdown
   in the repo: versioned, greppable, tool-agnostic.
3. **An agent that must pass the checks can never edit the checks.** The verification layer
   (Class 2, §4) is human-ratified only, enforced by hooks, the gate's own tamper tripwire, and the
   integrity diff. Subagents are categorically denied; an attended root task may apply only an
   exact reviewed patch through the provider's approval lane.
4. **The only trust anchor is a pinned BASE commit SHA.** Every integrity question is
   "diff vs BASE", never "diff vs HEAD" — an agent with commit rights can move HEAD and branch
   refs, but never a recorded SHA.
5. **Bounded autonomy, then escalate — never silent-drop.** Explicit caps everywhere; on
   cap-exhaustion or any protected-file touch, a human decides. Rejected work is PARKed
   (branch renamed `wip/*` + ignored runtime reason note under `.claude/fixloop/`), never deleted.
6. **Verification strength buys process freedom.** Fixers get narrow allowlists because code diffs
   are expensive to verify; the git-cleaner gets near-total freedom because tip-tree identity is
   one cheap check.

## 2. Roles

| Role | Where | Runbook / definition | Job |
|---|---|---|---|
| Proposer | main thread, `/opsx:propose` | `.claude/skills/openspec-propose/` + `openspec/schemas/whim-harness/` | Writes proposal/specs/design/tasks/chains from researcher digests. Never crawls code. |
| Researcher | subagent | `.claude/agents/researcher.md` | Read-only codebase digests, ≤120 lines. The main thread never reads >3 files itself. |
| **Dispatcher** | main thread, **`/opsx:apply`** | `.claude/commands/opsx/apply.md` | Routes by schema; orchestrates the chain dispatch loop; adjudicates; merges. Never implements. |
| Implementer | subagent, one per chain | `.claude/agents/implementer.md` | One context chain in its own worktree; self-gates; commits; reports. |
| Fix orchestrator | main thread, `/fix-loop` | `.claude/commands/fix-loop.md` | The parallel mechanical-fix loop over a findings list. |
| Fix-worker | subagent, one per finding | `.claude/agents/fix-worker.md` | Smallest fix + non-vacuous test in its own worktree. |
| Reviewer | subagent | `.claude/agents/reviewer.md` | Read-only diff-vs-report audit; default-reject; flags check-weakening HIGH. |
| Critic | subagent, `/critic-run` | `.claude/agents/critic.md` | Daily read-only problems report to `openspec/critic/`; fixes nothing. |
| Git-cleaner | subagent, `/git-cleanup` | `.claude/agents/git-cleaner.md` | History rewrite in a dedicated lane; outcome gated on tip-tree identity. |

Structural facts that shape this: subagents cannot spawn subagents (the orchestrator must be the
main thread), and a subagent's context dies with it (its fixed-format report is the entire
interface — hence mandatory report blocks).

**`/dispatch` no longer exists** (folded into `/opsx:apply`, 2026-07-07). The schema picks the
loop: `whim-harness` → chain dispatch, `whim-fixloop` → `/fix-loop`. The routing is recorded in
each schema's `apply.instruction` (`openspec/schemas/*/schema.yaml`), which survives openspec CLI
regeneration of the skill bodies — if a regenerated skill ever tells you to implement inline in
the main thread, the schema instruction wins.

## 3. Trust model

- **The per-run staging branch (`integration/<run-id>`) is the single-writer integration
  target** — the trusted target every fix/chain merges into, serialized, with a fast regate
  after every merge; `main` stays untouched for the run's duration. Exactly one run is active at
  a time (`git branch --list 'integration/*'` empty is the run-start precondition); worktree BASE
  is recorded from the staging tip (`git rev-parse integration/<run-id>`), not `main`.
  `fixloop.sh` reads `FIXLOOP_INTEGRATION_BRANCH` (set to `integration/<run-id>` for the run;
  unset ⇒ legacy direct-to-`main` behavior).
- **`main` is the published branch** — it receives exactly one ratified merge per run, at closure
  (§9), gated on `git merge-base --is-ancestor main integration/<run-id>`. That ancestor check is
  why no post-merge regate runs on `main`: it proves the merged tree already equals the verified
  staging tip. `main` is never force-pushed in the standard flow; a failing ancestor check means
  rebase/restart the staging branch, never surgery on `main`.
- **The main tree is trusted; worktrees under `.claude/worktrees/` are untrusted.** Subagents edit
  and commit freely in their own worktree; nothing is trusted until it passes integrity + the
  authoritative gate and is merged by the orchestrator.
- **BASE is recorded at worktree creation** (`git rev-parse main`) and recovered later as
  `git merge-base <branch> main`. Tamper check = `diff BASE` on protected paths; scope check =
  changed files ⊆ the declared allowlist.
- **The hermetic full gate** (`scripts/fixloop.sh gatefull <branch>`) runs `gate-full.sh` from the
  branch's *committed tip checked out into the main tree* — never the agent's worktree — because
  (a) untracked/gitignored poison in a worktree is invisible to the integrity diff but executed by
  a gate run there, and (b) Metro does not walk up to the primary tree's `node_modules` the way
  Node/esbuild/tsc do, so it cannot bundle from a worktree that has no `node_modules` of its own.
  (b) no longer applies to a worktree made by `scripts/worktree.sh create`, which has its own:
  Metro bundles from it (measured 2026-09-25, §11). (a) alone keeps `gatefull` in the main tree.
  "What you verified == what you tested."
- **Unattended runs** go through `.devcontainer/` (Docker, egress locked to the Anthropic API) —
  the container is the Threat-C boundary. See `.devcontainer/README.md`.

## 4. Enforcement map

The mechanical layer. Protected paths split by blast radius:

- **Class 2 — the control plane (NEVER agent-editable, never grantable):** `scripts/gate.sh`,
  `scripts/gate-full.sh`, `scripts/fixloop.sh`, `scripts/git-cleanup-check.sh`,
  `scripts/sync-codex.mjs`, `scripts/worktree.sh` (the gate runs its `check`),
  `.claude/**` (hooks, settings, agents, commands, grants),
  `.codex/**` (the Codex mirror — its hooks are symlinks into `.claude/hooks/`, so an edit via
  the `.codex` path IS a control-plane edit), `invariants/`, `build/`. These *do the verifying*;
  a bad edit makes every other green check lie.
- **Class 1 — project config (grantable per-task):** `package.json`, `package-lock.json`,
  `tsconfig*.json`, eslint/knip config, `babel.config.js`, `metro.config.js`. Bounded blast
  radius; editable by a subagent only under an orchestrator-written grant
  (`.claude/fixloop/grants/<wt-id>`, agent-unwritable) and always human-ratified at merge.

| Mechanism | File | What it does |
|---|---|---|
| Fast gate | `scripts/gate.sh` | build → typecheck → lint → the Node suites (including independently-discovered `src/sdk/test/*.acceptance.ts(x)` suites) → the tracked bash-policy regression suite → scaffolding tripwires. Runs on every inner-loop attempt, in the agent's worktree. Refuses to run if any control-plane file (gate scripts, hooks, agent briefs, `build/`, `invariants/`) differs from `GATE_BASE` (pinned-BASE tamper tripwire; product config such as `package.json`, tsconfig and eslint left the set on 2026-11-20 and is covered by the reviewer's check-weakening scan), or if the checkout's `node_modules` is not its own (`scripts/worktree.sh check`: missing, symlinked, or a `@whim/*` link resolving into another checkout). Lint includes the sonarjs `recommended` config (2026-07-12; `plugin:sonarjs/recommended-legacy` before the ESLint 9 flat config) — the same SonarJS rule implementations SonarCloud runs, so Sonar findings (cognitive complexity, nested ternaries, …) fail the inner loop locally instead of bouncing off the PR quality gate post-hoc. NOTE: the eslint plugin does NOT honor `// NOSONAR` comments — don't suppress, fix (or add a scoped `eslint.config.mjs` override with a reason, a Class-1 human-ratified edit). |
| Full gate | `scripts/gate-full.sh` | `gate.sh` + knip + `guard:metro` + the three Chromium invariant suites + `openspec validate` + the codex-mirror freshness check. Once per fix/change, pre-merge, main tree. The Chromium suites generate their scenario pages from `src/runtime/generated/runtime-artifacts.json`, emitted by `npm run build` — so invariants always assert against *this* build, never a stale snapshot. |
| CI | `.github/workflows/invariants.yml` | On pushes to `main`/`integration/**` and on PRs. A `classify` job (full-history checkout) runs the **diff base's** copy of `scripts/ci/classify-change.mjs` (rules in `scripts/lib/change-classification.mjs`), checked out with `git worktree add` into `$RUNNER_TEMP/base`, so a change that breaks the classifier cannot classify itself; a base without the classifier writes `kind=code` (step-summary line "base revision has no classifier: full pipeline", job green), while a failed base checkout or a crashing base classifier leaves the job red with no `kind`, so the full path runs. It diffs a PR from its merge base and a push to `integration/**` from `git merge-base origin/main <after>`, so the push and PR runs on one commit agree, and outputs `kind` (`prose` when every changed path is prose, else `code`) and the path `count`. Every classifier failure is `code`, and the job's output expression forces `code` for a push to `main` itself. The two required jobs, `quality-gate` and `isolation-suite`, run with `needs: classify` + `if: !cancelled()` (so even when `classify` failed) and always conclude pass or fail, never skipped. **Full path** (every step guarded `kind != 'prose'`, so a missing output runs it): `quality-gate` = build, typecheck, lint, `node_modules/.bin/knip`, `node_modules/.bin/openspec validate --all --strict` (the lockfile's binaries, never npx), scaffolding tripwires; `isolation-suite` = build, `server:test`, `guard:metro`, `stores:firestore:test`, `storage:test`, `bridge:test`, `launcher:test`, `checks:test`, then the two Chromium suites `invariants` + `bridge:invariants`. Not in CI: `vstore:test`, `sdk:test`, `evals:test`, the bash-policy suite, the codex-mirror check (`sync-codex.mjs --check`), and `gate-full.sh`'s other Chromium/e2e checks — CI is a subset of `gate-full.sh`, not a mirror. **Reduced path** (`kind == 'prose'`): `quality-gate` runs install, build, OpenSpec validation and `checks:test --only tracked-weight`; `isolation-suite` only records the change as prose with its path count — the full suite runs on the push to `main`. `checks/test/repo/change-classification.suite.ts` pins this shape. |
| SonarCloud (external) | GitHub PR quality gate | Automatic analysis on every push to the staging branch's draft PR into `main` — server-side, no repo config (`sonar-project.properties` deliberately absent), not runnable locally or in the deny-egress container. Iteration happens on that draft PR: findings are ingested programmatically by `scripts/sonar-pr-issues.mjs` (Web API, auth-visibility-guarded) into the fix-loop findings format, driving a nested `/fix-loop` on the staging branch, re-pushed until green — orchestrator-executed on the attended host (§11) — before the final ratified merge, never after. The local sonarjs lint (row 1) is the in-loop mirror of its rule set; SonarCloud stays the authoritative external check at PR time. It honors `// NOSONAR`; the local lint does not — keep code clean under the stricter of the two. Every finding fixed this way is appended to `openspec/critic/sonar-ledger.md` (one line per finding per fix round) — the promotion loop is external finding → ledger line → critic recurrence candidate (≥3 distinct fix-round run-ids for the same rule/location pattern) → human-ratified `eslint.config.mjs` promotion, after which the fast gate's lint catches the recurrence in the inner loop. |
| Deterministic toolkit | `scripts/fixloop.sh` | `integrity` (0 clean / 6 sanctioned Class-1 / 3 tamper / 4 scope), `redcheck` (0 RED / 5 vacuous-GREEN), `stale` (0 live / 7 already-fixed), `gatefull`, `park`, `finish`, `status`. Orchestrator-only: its internal git bypasses the hooks. |
| Worktree provisioning | `scripts/worktree.sh` | `create <id> [<base>] [--branch b]` (worktree under `.claude/worktrees/` + its own `node_modules` + build), `provision <checkout>` (the same for a checkout made another way), `check [<checkout>]` (the gate's `node_modules` tripwire). The one place worktrees are made; `fixloop.sh redcheck` calls it. Orchestrator-only, like `fixloop.sh`: `create` runs git unhooked. §11 has the why. |
| Removal ratchet | `scripts/removal-ratchet.mjs` (gate.sh step `removal ratchet`) | Fails when verification code lost a check since `GATE_BASE` (else the merge-base with `main`): a deleted file, or a file whose count of assertion calls or of test declarations dropped. Additions pass untouched. A removal passes only if a commit in `BASE..HEAD` that touches the file carries a `Check-removal: <reason>` trailer. §4.3. |
| Bash policy | `.claude/hooks/bash-policy.sh` | Deterministic allow/deny on the command vocabulary: tier-1 git denies for everyone (config/reflog/clone/remote/ref-rewrites naming `main` anywhere, incl. substrings — fail-closed); **any push naming `main` denied for everyone** (incl. refspec smuggling `integration/x:main`); a **main-thread** push of a non-`main` ref (incl. `--force-with-lease origin integration/<run-id>`) **auto-allows** — the server-side GitHub ruleset on `main` is the human gate, not a per-push `ask` (decision #49); subagents are denied every push form; main-thread `git fetch origin` and `git pull --ff-only origin main` relaxed (closure's teardown) — **bare simple commands only**, see §4.1; `gh` vocabulary — read-only for all callers, `pr create --draft`/`pr ready` main-thread only, `pr merge` denied for all; compound commands are **unrolled by `unroll-command.mjs` and judged by their worst segment** (deny > ask > none > allow), never blanket-prompted, with anything not soundly unrollable (`$()`, backticks, eval-family, …) falling closed to a prompt; scoped git for subagents inside their *own* worktree (owners binding); protected-path shell-writes (incl. `>`/`>>` redirects) denied. |
| Edit/Write policy | `.claude/hooks/protect-harness.sh` | Class 2 blocked for subagents everywhere (incl. inside worktrees); Class 1 blocked unless granted; memory store blocked (report `MEMORY:` field instead); main-thread edits to protected files → `ask` (the human ratifies). |
| Stop gate | `.claude/hooks/gate-on-subagent-stop.sh` | An `implementer` with a dirty main tree, or a `git-cleaner`, cannot finish until its gate passes (attempt-capped). Worktree agents self-gate instead — this hook is the legacy/backstop path. |
| Sandbox + permissions | `.claude/settings.json` | Deny-by-default egress, credential-path denies (`GITHUB_TOKEN`/`GH_TOKEN`/`SONAR_TOKEN`/… stripped from sandboxed commands), `worktree.baseRef: head`, the auto-allow vocabulary. The `permissions.deny` push pattern stays `Bash(git push origin main:*)` (belt-and-braces prefix matcher; the bash-policy hook above is the authoritative layer and runs first). `sandbox.excludedCommands` **declares** the bare-host set (the Chromium suites + `gate-full.sh` + `fixloop.sh`, **plus the closure remote commands — `git push`/`git fetch`/`git pull`, `gh`, and `node scripts/sonar-pr-issues.mjs` / `node scripts/ruleset-probe.mjs`**) — but it was **measured inert on 2026-07-26: no entry took effect**, for filesystem or for network, regardless of invocation form. Those commands therefore run **sandboxed** unless the caller sets an explicit per-command override or uses the devcontainer. See §11 and `openspec/changes/archive/2026-07-27-harden-gate-preconditions/research.md`; do not read this row as "these commands have egress". **The `gh` mechanism is now known** (2026-07-27, `harden-closure-lane` §F5/D7): sandboxed `gh` fails with `tls: failed to verify certificate: x509: OSStatus -26276` — `errSecInternalComponent`, a macOS **Keychain** error — because `gh` verifies TLS through the system trust store via the Security framework, which the sandbox denies. Unsandboxed, the identical command exits 0. `git`'s `osxkeychain` credential helper fails the same way (`failed to store: 100001`). So the blocked `gh` is a **trust-store access failure presenting as an egress block**, not an egress block — it is filesystem/IPC-dependent, like the `.claude/**` write denial, which is why `excludedCommands` was never the lever and why adding more entries there cannot fix it. Measured identically for the main thread and for a subagent, so it is not an agent-identity effect. `SONAR_TOKEN` reaches only the sonar script (envVars-deny inside the sandbox + the declared exclusion outside it); the bash-policy hook still gates *which* of these commands may run. |

The gate's own `CONFIG_SET` and `fixloop.sh`'s `CLASS2` are **deliberately the same set** (Class-1
product config left both on 2026-11-20; the unwired hooks' pattern lists still name it) — when you
add a protected path, add it to both.

### 4.1 Three policy behaviours that mislead if you meet them cold

All three are **fail-closed and correct**. They are documented here because each one's *denial
message points somewhere other than its cause*, and an operator who misreads it draws a wrong
conclusion about the harness — which has already happened once, producing a finding
(`harden-closure-lane` §F2) that was wrong about which component was broken.

**(a) The two relaxed remote forms are relaxed only as BARE commands.** `bash-policy.sh` drops any
command containing `&`, `;`, `|`, a backtick, `$(`, `>`, `<` or a newline out of the relaxation and
back to the tier-1 deny. A pipe as innocent as `| tail -3` is enough. The denial you then get names
the **network** rule — "git network/shared-ref/history op is human-approved only" — with no hint
that compounding was the trigger, so it reads as "the relaxation is gone". It is not. Issue those
two forms one per call, on their own.

**(b) The matcher judges command TEXT, including content the command merely carries.** A heredoc
body, a `--body "…"` PR description, or a `grep` *search pattern* that happens to contain protected
vocabulary is denied exactly as if it were the operation itself. This is deliberate: exempting
"content" would require the hook to parse quoting well enough to know what is content, and getting
that wrong is a real bypass. Fail-closed is the right trade.

> **The sanctioned workaround is to pass the text through a file, never to reword it.**
> `Write` the body to a path, then `gh pr create --body-file <path>`; `git commit -F <path>` instead
> of `-m`; the `Edit`/`Write` tools instead of a shell heredoc. Rewording prose until the guard
> stops firing is the one response to avoid — it trains the reflex of dodging the matcher, and it
> silently degrades the message you were trying to write.

**(c) `gh` fails under the sandbox at the TRUST STORE, not at the network.** See the sandbox row
above for the policy story; the mechanism is §11.

### 4.2 Why closure's ancestor check is local and stays local

Step 12f uses `git merge-base --is-ancestor main integration/<run-id>` rather than the hosting
provider's mergeability report. This is deliberate and **measured**, not an oversight to be
"simplified" later: the local check is not in the tier-1 deny list at any position and returns
`rc=0` from the main thread **inside the sandbox**, whereas any `gh` query needs an explicit
unsandboxed override (§4.1c, §11). Swapping a sandbox-runnable gate for one that cannot run in the
default environment is a regression in precisely the step whose job is to gate the ready flip. If
the concern is a stale local ref, the bare `git fetch origin` above is permitted for the same
caller — fetch, then check.

### 4.3 The removal ratchet

Agents add checks all the time, so `checks/` and the suites stay out of `CONFIG_SET`; that would
make every new test a human edit. What an agent must not do quietly is delete or weaken a check to
get green. `scripts/removal-ratchet.mjs` (issue #159) lets additions through and makes removals
visible. "Ratchet" is only the name: a per-file count may go up but not down.

It compares code under `checks/` and any `test/` directory (not `fixtures/` or `invariants/`)
against `GATE_BASE`, else the merge-base with `main`. A base older than the first commit on the gated
first-parent line that added the script (the epoch) is replaced by that commit's parent, so history from
before the check existed is not held to it, but the epoch commit and the branch it arrived on are. Per file it counts assertion calls and test
declarations (an import of a `*.suite` module is one, since that is how a sequencer runs it) with
TypeScript's parser, or a small scanner for `.sh`; the `VOCABULARY` table at the top of the script
is the whole rule. Comments and strings never count, so commenting an assertion out is a removal
and rewording one is not. A deleted file is a removal, and so is moving one out of this set or
renaming a suite so no runner finds it. Detectors in `checks/` outside `test/` are deletion-only,
and a helper with no assertion and no test is free to delete.

A removal passes when a commit in `BASE..HEAD` that touches the file carries a `Check-removal:
<reason>` trailer (last paragraph, non-empty reason). The gate prints each as an `authorised:` line
with file, commit and reason; an uncommitted removal never passes. At merge, run
`node scripts/removal-ratchet.mjs --base <staging> --head <branch>` and accept or reject each line;
a rejected one means the check comes back. `/git-cleanup` must keep the trailers when it squashes,
or the next gate against the merge-base with `main` fails.

Not seen, by design: a case dropped from a data table that one loop asserts over, a weakened
expectation (`h.eq(x, 1)` to `h.eq(x, x)`), code made unreachable around an assertion, an assertion
moved to another file (authorise the old one), a `testXxx()` call dropped from
`checks/test/acceptance.ts`, a `case_*` left out of a shell dispatch, and anything under
`fixtures/`. Merging assertions or looping a test reads as a removal; say so in the trailer. Over
the last 40 first-parent merges of `integration/beta-2` (tip 71bd7a6d), 6 failed, each a real
removal during the design-system rewrite of launcher suites. The script is in `CONFIG_SET`, so
loosening it needs a base commit like any other gate edit.

## 5. The feature loop (`/opsx:propose` → `/opsx:apply`)

Planning: `/opsx:propose` under the `whim-harness` schema produces research.md → proposal.md →
specs → design.md → tasks.md → **chains.md** (tasks grouped into 3–7-task context chains, each
readable from spec excerpts + declared contracts only; dependencies declared via contract
reads/writes + explicit `after:`; Class-2-touching chains marked HUMAN-BOOTSTRAP). Contracts
(`handoff/*.md`) are interfaces — signatures, shared types verbatim, invariants, error surface —
never diaries.

Execution: the `/opsx:apply` dispatch loop (runbook: `.claude/commands/opsx/apply.md`) first cuts
the run's staging branch (`integration/<change-id>`, from `main`'s recorded tip) and sets
`FIXLOOP_INTEGRATION_BRANCH`, refusing if another staging branch is already active, then:

1. Per eligible chain (deps merged): record BASE = the staging branch tip
   (`git rev-parse integration/<change-id>`), pre-create an orchestrator-owned worktree +
   `chain/<change>-<id>` branch with `scripts/worktree.sh create` (its own `node_modules`, built).
2. One implementer per chain, in parallel where the DAG allows. Each self-gates `gate.sh`,
   commits, reports. Implementers do **not** tick tasks.md — the dispatcher ticks at merge.
3. Per report: adjudicate deviations (A log / B adjudicate / C halt), `fixloop.sh integrity`,
   then a **serialized** `--no-ff` merge into the staging branch + fast regate (fail → revert +
   park); `main` stays untouched.
4. After the last chain: `gate-full.sh` on the merged staging tip, reviewer over the whole diff
   range, closing summary in progress.md, human-gated memory proposals. Closure onto `main`
   (ruleset probe → draft-PR Sonar iteration → staging-branch `/git-cleanup` → orchestrator
   force-push → ancestor check → ready flip → single human merge click) is orchestrator-executed
   on the attended host and follows apply.md step 12 as the canonical text; then `/opsx:archive`.

## 6. Phased TDD across chains — greenBy (retired)

Retired 2026-09-21 by the test audit (`openspec/critic/2026-09-21-test-audit/`): no suite is phased
any more, and the scheduler failed open (a stale untracked `.phase` turned failures into PENDING
with exit 0). A test either passes or fails.

## 7. Test classification (decided at PLAN time, honored by workers)

- **Behavioral** (changes observable I/O, error surface, persisted state, or executable control
  flow) → a test that fails without the change and passes with it; the deterministic red-check
  (`fixloop.sh redcheck`) is the gate.
- **Standing invariant** worth locking ("no `eval` in sandbox source", "this regex has ONE
  definition") → a static/structural assertion that encodes the *invariant, not the patch*
  (litmus: sensible to someone who never saw the diff). Reviewer judges it; no revert-RED expected.
- **Structural, no lasting invariant** (rename, dead-code deletion, internal refactor) → **no
  test**. Regression (existing suite green) + inspection is the honest assurance. A source-string
  grep as a stand-in for a behavioral test is bloatware and refactor-brittle — proven live
  2026-06-30 when a §F grep forced a comment-plant.

## 8. Fix-vs-relax — the human ratification checklist

Applied by the HUMAN at the two forced gates (the grant `ask` prompt; the integrity-exit-6 merge):

- Does the diff make config *more correct* (wrong value → right value, moved path repaired,
  genuinely-public export marked used)? → grantable.
- Does it make a *checker weaker* (eslint rule off/downgraded, tsconfig strictness loosened,
  knip `ignore` silencing a real finding, a script pulled from the gate, a dependency added)?
  → NOT grantable. That is the reward-hack shape — fix the code or PARK.
- Declared in the plan up front, or appeared mid-fix? A mid-fix protected edit means the fix is
  fighting the harness → default PARK.

The mechanism *detects* rather than trusts: the reviewer flags every check-weakening diff HIGH,
and every `git push` is either denied outright (subagents always; anything naming `main`
for everyone, incl. refspec smuggling) or — for a main-thread push of a non-`main` ref —
auto-allowed as staging-lane traffic. The human gate for the shared remote's *protected* state
(`main`) is re-anchored (decision #49) from a per-push `ask` to the **server-side GitHub ruleset**
(require PR, block force-push, restrict deletion, require checks) plus PR review: nothing reaches
`main` without the human's merge click on the reviewed PR, and no agent path can edit that ruleset.
Compound commands carrying a push are unrolled and judged segment-by-segment (compound-command
policy), so a chained payload is auditable rather than blanket-denied.

## 9. Current stance vs deliberate future upgrades

**Current (built, validated):** worktree-parallel execution for both loops; the
server-side-`main`-protected remote-write policy (main-thread branch pushes auto-allow, any push
naming `main` denied for all callers, subagents always denied — decision #49) with compound-command
unrolling; scoped git + owners binding; Class-1 grants; containerized unattended fix-loop
runs.

**Current (built, unit-verified, closure pending):** the per-run staging branch
(`integration/<run-id>`, set via `FIXLOOP_INTEGRATION_BRANCH`) as the serialized merge target,
with `main` receiving exactly one ratified merge per run at closure; the target-parameterized
git-cleanup lane (targets the staging branch before the final merge; `main` only in legacy
pre-existing-history mode). The component pieces — the hook decision matrix, the cleanup-check
grant schema, the closure runbooks — are built and unit-verified, but the end-to-end closure
sequence (draft-PR push → SonarCloud iteration → staging-targeted cleanup → ancestor-gated final
merge into `main`) has never executed live: the run that built this lane still integrated
main-direct by design. The closure sequence is now **orchestrator-executed** end to end on the
attended host (decision #49) — the human's one act is the merge click on the reviewed PR. Validation
is **pending the first live staging-lane run**, which is the supervised closure run in
`automate-closure` task 7.2 (superseding the acceptance run in
`openspec/changes/staging-branch-integration/design.md`'s Migration Plan); this bucket promotes to
"Current (built, validated)" only after that run lands.

**Future (recorded, NOT built — build deliberately, never by accident):**
- *Fully-unattended grant tier:* closure is now orchestrator-executed with the human PRESENT to
  merge the reviewed PR (decision #49); the unbuilt future removes even that presence — the merge
  happening with no human at the PR at all (the ruleset would have to be replaced by another gate).
  The staging branch and the automated pipeline are built; auto-merging past the human is not.
- *Dependency adds by agents:* always human-in-the-loop — a Class-1 file grant alone cannot make
  one work (`npm install` is denied for supply-chain safety).
- *Red-check for chains:* the fix-loop's per-finding red-check has no chain-level equivalent yet;
  the reviewer carries that weight for dispatched changes.
- *Codex overflow lane:* artifacts are already portable markdown; nothing to build until wanted.

## 10. Cross-agent mirror (Codex) — one source of truth, zero drift

The repo carries a Codex/ChatGPT mirror so the same harness contract survives a provider switch
(e.g. Claude tokens run out mid-task). **`.claude/` + `CLAUDE.md` are the source of truth; the
mirror is never hand-edited.** Two mechanisms, by file kind:

- **Identical content → symlinks.** `AGENTS.md → CLAUDE.md` (verify with `readlink AGENTS.md`, don't
  assume it — a correction to `CLAUDE.md` therefore needs **no** mirror edit, and hand-writing one
  would replace the link with a diverging copy); the protocol-compatible Codex
  `gate-on-subagent-stop.sh` also symlinks to the Claude hook. One file, two names where the wire
  protocol is genuinely identical. (Runbooks need no mirror at all: `.claude/commands/*.md` are
  plain markdown any agent can read.)
- **Equivalent policy, provider-specific wire → adapters.** Codex PreToolUse does not support a
  bare Claude `permissionDecision:allow` or any `permissionDecision:ask`; Codex `apply_patch` also
  supplies patch text in `tool_input.command`, not one `file_path`. The regular executable files
  under `.codex/hooks/` adapt those inputs/outputs while invoking the canonical Claude policies:
  deny stays deny, Bash allow/ask defer to Codex native permissions, and PermissionRequest restores
  auto-allow when Codex was already going to prompt. Direct protected `apply_patch` remains
  fail-closed. In an attended session with `approvals_reviewer = "user"`, the root task may instead
  present an exact SHA-256-bound patch through `apply-reviewed-protected-patch.sh`; an exec-policy
  `prompt` requires the human decision. The authorizer binds the root session/transcript, snapshots
  the reviewed bytes into Git-private state, consumes authority once, clears denied-prompt orphans
  on the next Bash event, and rejects subagents, shell metacharacters, non-Class-2 targets, and
  rename/copy escapes. The fast gate runs provider-parity plus 11 stateful approval-bridge cases,
  and `sync-codex --check` rejects missing/non-executable adapters or bridge programs.
- **Different format → generated.** `.codex/agents/<name>.toml` is generated from
  `.claude/agents/<name>.md` by `scripts/sync-codex.mjs` (frontmatter → TOML keys, body →
  `developer_instructions`). After editing any agent definition, run
  `node scripts/sync-codex.mjs --write`. `gate-full.sh` runs `--check` (which also asserts the
  links/adapters), so a stale mirror fails the gate instead of rotting silently — same philosophy as
  `src/runtime/generated/*`.

`.agents/` holds only the graphify skill. Its openspec/opsx copies (CLI multi-tool output, stale and
non-canonical) were removed 2026-10-09; if `openspec update` recreates them, delete them again. The
schema `apply.instruction` is the durable routing anchor if any generated skill body is stale.

## 11. Operational gotchas — do NOT re-derive these

- **Closure step 12d has never been exercised.** The first supervised closure run (decision #49
  task 7.2) reached the ratified merge with SonarCloud green on every push, so the Sonar-findings →
  nested `/fix-loop` → re-push loop was **skipped, not validated**. Do not read "supervised closure
  passed" as "every closure step is validated": 12d is the one step whose first real execution is
  still ahead of it, and the first run through it should be watched, not trusted. This is recorded
  rather than pre-emptively rewritten — it is unexercised, not known-broken, and speculatively
  changing code no one has watched fail is how the *other* kind of defect gets introduced.
- **Delete branches UNSANDBOXED — every site, not just teardown.** `git branch -d/-D` removes the ref
  *and* the branch's `[branch "…"]` section from `.git/config`. Sandboxed, the ref goes, the config
  write is **denied**, and the command still exits `0` — stranding a dead section forever, because
  `git config` is tier-1 denied for every caller including the orchestrator, so nothing can prune it
  in-session. Measured 2026-07-28: five unsandboxed deletions left **nothing** behind; the one
  sandboxed deletion stranded its section and printed `could not lock config file .git/config`.
  This costs nothing — the surrounding steps already need an unsandboxed context, since they touch
  `.claude/**`. It applies at **every** deletion site: `/opsx:apply` step 9 (per chain — the biggest
  producer, once per chain per run) and step 12g, `/fix-loop` step 8 (per finding), and the
  `/git-cleanup` lane. **Partial mitigation, stated honestly:** branches created by the agent
  runtime's own worktree isolation (`worktree-*`, `wf_*`) are deleted by machinery no runbook here
  controls, and will keep stranding sections regardless. Existing residue needs a one-off manual
  prune by a human outside the session — the recipe was §7 of the since-deleted `openspec/critic/open-follow-ups.md` (`git show c7ecde2a^:openspec/critic/open-follow-ups.md`).
- **`gh` under the sandbox fails at the trust store, not the network** (2026-07-27, resolves the
  open question left by decision #50 D2). `tls: failed to verify certificate: x509: OSStatus -26276`
  is `errSecInternalComponent`, a macOS Keychain error: `gh` verifies TLS through the system trust
  store via the Security framework, which the sandbox denies. Unsandboxed the identical command
  exits 0; `git`'s `osxkeychain` helper fails the same way (`failed to store: 100001`). So it is
  **filesystem/IPC-dependent**, like the `.claude/**` write denial — not the filesystem-independent
  mystery #50 D2 recorded. Consequence: `excludedCommands` was never the lever, adding entries there
  cannot fix it, and every closure `gh` call needs an explicit per-command unsandboxed override.
  Measured identically for the main thread and for a subagent, so it is not an agent-identity effect.
- Subagents can have their hook cwd re-pinned to the repo root on every Bash call (`cd` does not
  persist, and Codex's execution workdir may not reach the shared hook payload) — location-keyed
  policy accepts only an exact `git -C <absolute .claude/worktrees/<id>> <command>` form, normalizes
  it before all Git security checks, and then applies the ordinary agent↔worktree ownership binding.
  In Codex, mutating linked-worktree Git also needs a narrow per-command sandbox escalation because
  the index lives under the main tree's read-only `.git/worktrees/`; never request a persistent prefix.
- Compound commands are unrolled by `unroll-command.mjs` and judged by their worst segment
  (deny > ask > none > allow): an all-allowed compound now runs unprompted, but any ask/unknown
  segment still surfaces a prompt a background subagent cannot answer, and anything not soundly
  unrollable (`$()`, backticks, eval-family wrappers, process substitution) falls closed to the
  prompt — so keep to one command per Bash call in dispatched work regardless.
- A background/headless subagent can't answer any permission prompt — anything outside the
  auto-allowed vocabulary blocks it silently. Plan dispatched commands accordingly. A tool call
  sitting in `running` state with no process output may be waiting on approval rather than hung;
  interrupt it before retrying so two copies cannot execute after a late approval. A
  sub-orchestrator cannot `TaskStop` a child it does not own: never send a second writer into the
  stalled worktree; abandon it, create a NEW worktree, dispatch a FRESH agent, and tell the
  top-level session (which can stop the zombie). Since #181 option 1, `.claude/hooks/subagent-deny.sh`
  denies such a call instead (subagent, `permission_mode` default/acceptEdits/plan, command outside
  bash-policy's allow tier, the project `permissions.allow` and `echo`/`pwd`/`true`; a plain `&&`/`||`/`;`/`|`
  chain passes when every segment does or is a `cd` inside the repo), logging to `.claude/run/subagent-denials.log`.
  Kill switch: `WHIM_SUBAGENT_DENY=off` in the env, or remove the `PreToolUse` Bash line in `.claude/settings.json`.
  Known misfires (counted in that log): Claude's other built-in read-only auto-approvals, user-scope
  allow rules, mid-pattern `*` rules, chains with quotes, `$`, redirects or newlines.
- The closure phase (ruleset probe, push, draft PR, Sonar rounds, git-cleanup, force-push, ready
  flip, teardown) is **orchestrator-executed on the ATTENDED host** — the human's presence is
  required (they merge the reviewed PR — the sole ratification), their execution is not (decision
  #49, apply.md step 12). It still cannot run **unattended/headless**: the deny-egress container
  has no route to github.com/sonarcloud.io, and the credential path assumes the bare host. Plan a
  human checkpoint before dispatching a run into closure; a headless run parks at closure entry
  rather than proceeding.
- **`sandbox.excludedCommands` is inert — measured, 2026-07-26.** A four-run probe found no entry
  taking effect: not for `.claude/**` writes, not for `gh`'s network, and not for any invocation
  form (`./` prefix, bare path, with or without a leading `cd`). Do not plan around a declared
  exclusion; the declared set in §4 documents *intent*, not observed behaviour. Keeping the three
  statuses apart, because collapsing them is what produced the wrong answer the first time:
  - **Documented.** The sandbox denies writes to Claude Code's `settings.json` at every scope so a
    sandboxed command cannot widen its own policy. This is architectural: not governed by
    `excludedCommands`, and it survives `sandbox.filesystem.disabled: true`.
  - **Inferred, not documented.** That the denial extends to all of `.claude/**`. The docs name only
    `settings.json`; empirically the effective deny list here also covers `.claude/hooks`,
    `.claude/commands`, `.claude/agents`.
  - **Unresolved.** Why the `gh` *network* exclusion did not apply. Filesystem-independent, so the
    built-in `.claude/**` guard cannot explain it. Open question — not guessed at.
  - **Documented gap.** There is no supported way to detect that a declared exclusion failed to
    apply. A harness must verify the *effect* itself, which is why `gatefull` asserts its
    postconditions rather than trusting a checkout's exit status.

  The load-bearing consequence: this repo versions its control plane **inside** `.claude/`, the one
  path the sandbox reserves as untouchable configuration. So `git checkout` of any branch that
  changes the harness is sandbox-incompatible **by construction and permanently** — an attended
  explicit override or the devcontainer, not pending a fix. Relocating the harness sources out of
  `.claude/` is the candidate structural remedy, deferred to a timeboxed spike with a kill criterion
  (decision #50).
- **Assert, don't assume** is the standing rule for every harness command: a step that changes state
  verifies the change landed before reporting success or handing off. `git checkout` is the worked
  example — it warns per file, updates what it can, and still exits `0`, so its exit status does not
  mean the tree applied. Locked by `scripts/test/fixloop-preflight.test.sh`, which asserts on
  failure-message *content*, since a correct refusal stating the wrong cause is the defect class.
- `git worktree add` that checks out `.claude/**` needs the OS sandbox off for that one command.
  (Same root cause as above; this is not a separate quirk.)
- Linked-worktree administration (`git worktree add/move/remove`, branch create/delete, and merges)
  writes the main repository's `.git/` metadata even when every visible worktree path is writable;
  Codex therefore needs a narrow root-task escalation for each category. Inside an implementer's
  worktree, bind ownership first with exact `git -C <worktree> add .gitkeep`, then leave the sentinel
  untracked before the real commit.
- On macOS, an arbitrary Node/Playwright verifier can fail before its first assertion at Chromium's
  `MachPortRendezvousServer` with `Permission denied`: Seatbelt blocks the browser launch. Run the
  known Chromium suites through their attended unsandboxed carve-out, or have the root task request
  one narrow escalation for the exact disposable verifier. Do not wait for a subagent's browser
  prompt—the UI may never surface it. A successful launch followed by a locator/assertion timeout is
  a real test failure; the MachPort error is only a sandbox-startup failure.
- An `isolation: worktree` tree is auto-removed at turn end "if unchanged" — hence the untracked
  `.gitkeep` pin. Orchestrator-pre-created worktrees don't have this problem (preferred).
- **Every worktree gets its own `node_modules`: create it with `scripts/worktree.sh create`**
  (runbooks: `opsx/apply.md` step 5, `fix-loop.md` step 2; `fixloop.sh redcheck` uses it too).
  `node_modules` is gitignored, so a plain `git worktree add` has none. Node/esbuild/tsc then walk
  up to the primary tree's, where `node_modules/@whim/contract -> ../../contract` resolves to the
  PRIMARY tree's `contract/`: the chain's tests run the primary tree's code, and a red-check judges
  whatever the primary tree has checked out instead of the branch. Metro does not walk up at all.
  A symlinked `node_modules`, whole or per entry, is no fix: `@whim/*` still resolves to the
  primary tree, codegen/Gradle/CMake write into the primary tree's `node_modules`, and Metro's
  crawler does not follow the link. Measured 2026-09-25, Metro dev server serving
  `/index.bundle?platform=android&dev=true` from a worktree at `.claude/worktrees/<id>` depth: with
  a clone, HTTP 200 and all 927 absolute source-map paths inside the worktree; with a symlinked
  `node_modules` or none, HTTP 500 `Unable to resolve module
  @babel/runtime/helpers/interopRequireDefault`. From a clone, `guard:metro`, `react-native bundle`
  and Gradle's `createBundleOfflineJsAndAssets` also pass, and codegen/Gradle/CMake wrote only into
  the clone. The clone is APFS copy-on-write (one `clonefile(2)`, about a second, no disk until
  written). On Linux the script requires reflinks and refuses without them rather than copying
  gigabytes (`WHIM_WORKTREE_COPY=full` opts into a full copy); that path, like iOS/Pods and a full
  native assemble from a clone, has not been exercised yet. `gate.sh` refuses a checkout whose
  `node_modules` is not its own. `create` also runs `npm run build`, which every fresh worktree
  needs before `typecheck`.
- Test hooks by piping sample JSON from a file — trigger words in an inline test command trip the
  live hook before the hook under test runs.
- The attended root task CAN request an exact protected-file patch through the reviewed Codex
  helper (or Claude's native prompt); direct edits and every subagent remain denied. Unattended
  sessions cannot use this lane. `.claude/settings.json`'s permissions/sandbox block is always
  human-applied by hand.
- The Codex protected-patch bridge has one registered root session per Git common directory,
  intentionally last-registration-wins. Starting another root task for the same repository makes
  older tasks fail closed with `Only the registered root task may request...`; pause the competing
  task and restart the task that should own the next protected approval. Re-trusting hook hashes is
  unnecessary unless the hook files themselves changed.
- Findings lists go stale: `fixloop.sh stale <evidence-file>` before dispatching any fix; prose
  judgment proposes, the stale check disposes.
