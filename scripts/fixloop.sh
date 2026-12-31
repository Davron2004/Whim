#!/usr/bin/env bash
# fixloop.sh — deterministic toolkit for the parallel fix loop (docs/harness.md; history in
# docs/archive/parallel-fix-loop.md §5).
# The ORCHESTRATOR (main thread) runs these so the security-critical mechanics are exact and not
# reconstructed inline by the LLM each time. It deliberately does NOT execute the merge to the
# integration branch (that stays an explicit, human-gated orchestrator command) — `finish` only prints it.
#
# This file is human-edited only (protect-harness.sh + bash-policy.sh block agents). NOTE: git run
# *inside* this script does not re-trigger the PreToolUse(Bash) hook, so whoever can invoke this
# script runs its git unrestricted — keep it orchestrator-only (do not auto-allow for subagents).
#
# Subcommands:
#   integrity <branch> [allowlist-file]            exit 0 clean (Class-1 changes are listed, not blocked)
#                                                    | 3 tamper (Class-2 touched)
#                                                    | 4 scope-violation (a file outside the allowlist)
#   redcheck  <branch> <test-cmd...> -- <prod>...  exit 0 RED (good) | 5 GREEN (vacuous) | 2 error
#   stale     <evidence-file>                       exit 0 evidence present at HEAD (finding live) | 7 missing
#                                                    (likely ALREADY FIXED — do not dispatch). Format:
#                                                    "## <repo-relative-path>" headers, then verbatim source lines.
#   gatefull  <branch> [--serial]                  run the full gate on the branch's committed tip in a fresh
#                                                    worktree, removed afterwards (passthrough exit). Checks run
#                                                    side by side (scripts/gate-parallel.mjs); --serial runs gate-full.sh
#   checkverdict <tool-rc> <output-file> <required-check>...
#                                                  classify a `gh pr checks` result for closure's poll.
#                                                    exit 0 SETTLED PASS (every check reported an explicit
#                                                    pass) | 8 PENDING (something has not reported — INCLUDING
#                                                    "no checks reported", an empty result, or an unrecognised
#                                                    state) | 9 SETTLED FAIL | 2 unreadable output file (a missing
#                                                    argument exits 1 via `${N:?}`, as elsewhere here). Absence is
#                                                    never success; see the arm's comment for the defect it removes.
#   park      <branch> <reason...>                 rename fix/<id> -> wip/<id>, write a reason note
#   finish    <branch> [allowlist-file]            re-run integrity (0 prints the human-gated merge;
#                                                    3/4 abort), then merge cleanup
#   status                                         list fix/* and wip/* branches + worktrees
#
# Protected files split by blast radius: Class 2 (control plane — TAMPER, never grantable) vs Class 1
# (product config, agent-editable since 2026-11-20; listed for review only). See CLASS1/CLASS2.
#
# BASE for a branch is recovered as `git merge-base <branch> $INTEGRATION_BRANCH` — the point it was
# cut from, immune to the branch advancing. Every integrity question is "diff vs BASE", never "vs HEAD".
set -uo pipefail
cd "$(dirname "$0")/.." || exit 2
ROOT="$(pwd)"

# The trusted single-writer branch fixes/chains merge into. Under the staging lane
# (openspec: staging-branch-integration) each run sets FIXLOOP_INTEGRATION_BRANCH to its
# integration/<run-id> branch, cut from main at run start; the default `main` covers legacy
# direct runs.
INTEGRATION_BRANCH="${FIXLOOP_INTEGRATION_BRANCH:-main}"

# Protected paths split by BLAST RADIUS (docs/parallel-fix-loop.md §4.9):
#   Class 2 — the integrity & control plane (the thing doing the verifying). Touching it is TAMPER,
#            never sanctioned — an agent that authored its own gate/hooks/invariants makes every other
#            green check lie. build/ counts: build.mjs is executed by `npm run build` inside the gate.
#   Class 1 — project config the agent owns (the thing being verified). A bad edit is bounded (the gate
#            catches a broken build; the reviewer catches a wrong value). GRANTABLE per-task: a Class-1
#            change that is ⊆ the declared allowlist is SANCTIONED (needs human ratification), not tamper.
CLASS2=(
  scripts/gate.sh scripts/gate-full.sh scripts/fixloop.sh scripts/git-cleanup-check.sh scripts/sync-codex.mjs
  scripts/worktree.sh   # executed by gate.sh (check) and by redcheck (create) — same reason as build/
  scripts/removal-ratchet.mjs   # executed by gate.sh (the removal ratchet)
  scripts/lib/gate-check.sh scripts/gate-parallel.mjs scripts/lib/only-filter.mjs scripts/lib/run-suite.mjs scripts/lib/console-guard.mjs   # run the gate's checks; split its long suites
  .claude/hooks .claude/settings.json .claude/agents .claude/commands .claude/fixloop/grants
  .codex   # Codex mirror — its hooks are SYMLINKS to .claude/hooks, so an edit via this path IS a control-plane edit
  invariants
  build   # the build harness (build.mjs/assemble.mjs) is executed by `npm run build` — tampering here runs arbitrary code in the gate
)
CLASS1=(
  package.json package-lock.json 'tsconfig*.json'
  'eslint.config.*' '.eslintrc*' .eslintignore knip.json 'knip.config.*'
  babel.config.js metro.config.js
)
PROTECTED=( "${CLASS2[@]}" "${CLASS1[@]}" )   # union — the full never-silently-touch set

die() { echo "fixloop: $*" >&2; exit 2; }

# base_of <branch> — print the merge-base with $INTEGRATION_BRANCH, or print nothing and return 1.
# It deliberately does NOT `die`: every call site invokes it inside a command substitution, and
# `exit` in a subshell CANNOT terminate the parent. It used to die here, which meant an unrelated
# branch produced an EMPTY base and the run carried on to report a confident verdict against no
# baseline at all ("FULL GATE PASSED ... (base )"). The status must be checked by the caller —
# `base="$(base_of "$b")" || die ...` works, because the exit status of an assignment from a
# command substitution IS the substitution's status.
base_of() { git merge-base "$1" "$INTEGRATION_BRANCH" 2>/dev/null; }
no_baseline() { echo "baseline could not be established: '$1' has no merge-base with $INTEGRATION_BRANCH (is it a branch cut from $INTEGRATION_BRANCH? is FIXLOOP_INTEGRATION_BRANCH set for this run?)"; }

# in_allowlist <file> <allowfile>: 0 iff <file> matches a glob line (mirrors the grant/allowlist parser).
in_allowlist() {
  local f="$1" af="$2" pat
  while IFS= read -r pat; do
    [ -z "$pat" ] && continue
    case "$pat" in \#*) continue;; esac
    # shellcheck disable=SC2254
    case "$f" in $pat) return 0;; esac
  done < "$af"
  return 1
}

cmd="${1:-}"; shift 2>/dev/null || true
case "$cmd" in

  integrity)
    branch="${1:?usage: integrity <branch> [allowlist-file]}"; allowfile="${2:-}"
    base="$(base_of "$branch")" || die "$(no_baseline "$branch")"
    [ -n "$allowfile" ] && { [ -f "$allowfile" ] || die "allowlist file not found: $allowfile"; }

    # Class 2 — the control plane. Any touch is TAMPER: never sanctioned, never grantable, even if it
    # appears in the allowlist. This is the hard floor the whole grant model rests on.
    c2="$(git diff --name-only "$base..$branch" -- "${CLASS2[@]}" 2>/dev/null || true)"
    if [ -n "$c2" ]; then
      echo "CLASS-2 CONTROL PLANE TOUCHED — TAMPER (escalate to human; never auto-sanctioned):"
      echo "$c2" | sed 's/^/  /'
      exit 3
    fi

    changed="$(git diff --name-only "$base..$branch")"
    echo "CHANGED vs BASE ($base):"
    [ -n "$changed" ] && echo "$changed" | sed 's/^/  /' || echo "  (none)"

    # Class 1 — product config, agent-editable since 2026-11-20 (owner decision). Listed so the
    # reviewer's check-weakening scan sees it; it neither blocks nor needs ratification. When an
    # allowlist is given, these files fall under the general scope check below like any other file.
    c1="$(git diff --name-only "$base..$branch" -- "${CLASS1[@]}" 2>/dev/null || true)"
    if [ -n "$c1" ]; then
      echo "CLASS-1 CONFIG CHANGED — review the diff for a weakened checker (reviewer step 5):"
      echo "$c1" | sed 's/^/  /'
    fi

    # General scope — every changed file (protected or not) must be in the allowlist when one is given.
    if [ -n "$allowfile" ]; then
      viol=""
      while IFS= read -r f; do
        [ -z "$f" ] && continue
        in_allowlist "$f" "$allowfile" || viol+="$f"$'\n'
      done <<< "$changed"
      if [ -n "$viol" ]; then
        echo "OUTSIDE ALLOWLIST (scope violation):"
        printf '%s' "$viol" | sed 's/^/  /'
        exit 4
      fi
    fi

    echo "INTEGRITY OK"
    exit 0
    ;;

  redcheck)
    branch="${1:?usage: redcheck <branch> <test-cmd...> -- <prod-file>...}"; shift
    testcmd=(); prod=(); sep=0
    for a in "$@"; do
      if [ "$a" = "--" ]; then sep=1; continue; fi
      if [ "$sep" -eq 0 ]; then testcmd+=("$a"); else prod+=("$a"); fi
    done
    [ "${#testcmd[@]}" -gt 0 ] || die "no test command before --"
    [ "${#prod[@]}" -gt 0 ] || die "no prod files after --"
    base="$(base_of "$branch")" || die "$(no_baseline "$branch")"
    trap '"$ROOT/scripts/worktree.sh" remove "redcheck-$$" --force >/dev/null' EXIT
    # Provisioned like every worktree (scripts/worktree.sh): with no node_modules of its own the
    # test would resolve @whim/* to the PRIMARY tree's contract/ and server/, so the verdict would
    # describe whatever the primary tree has checked out, not this branch with its fix reverted.
    "$ROOT/scripts/worktree.sh" create "redcheck-$$" "$branch" >&2 || die "could not create a provisioned red-check worktree (diagnostics above)"
    wt="$("$ROOT/scripts/worktree.sh" path "redcheck-$$")" || die "the red-check worktree is missing"
    for f in "${prod[@]}"; do
      if git cat-file -e "$base:$f" 2>/dev/null; then
        ( cd "$wt" && git checkout "$base" -- "$f" ) || die "revert failed: $f"
      else
        ( cd "$wt" && rm -f "$f" )   # absent in BASE (a new file) → "before the fix" = remove it
      fi
    done
    ( cd "$wt" && npm run -s build >/dev/null 2>&1 ) || true   # regenerate gitignored output for the reverted tree
    if ( cd "$wt" && "${testcmd[@]}" ) >&2; then
      echo "GREEN — test PASSED without the fix → VACUOUS test, reject"
      exit 5
    else
      echo "RED — test FAILED with the fix reverted → non-vacuous, good"
      exit 0
    fi
    ;;

  gatefull)
    branch="${1:?usage: gatefull <branch> [--serial]}"; mode="${2:-}"
    case "$mode" in ''|--serial) ;; *) die "gatefull: unknown option '$mode'" ;; esac

    # What was reviewed is what gets tested: the branch's COMMITTED tip, in a worktree made for this
    # run alone. The fixer's own worktree can hold untracked or ignored files (poisoned
    # src/runtime/generated/*, build/ output) that the integrity diff cannot see but a gate would
    # execute. No other checkout is read for code or written to, so it does not matter where this runs
    # from, what the primary tree has checked out, or how many gates run at once. (Residual Threat-C:
    # node_modules is cloned from the primary tree's.)

    # GATE_BASE pins the gate's tamper tripwire, so a wrong or empty baseline yields a verdict about
    # the wrong change. base_of returns non-zero rather than dying (it runs in a command
    # substitution, where exit cannot reach us), so the status MUST be checked here.
    base="$(base_of "$branch")" || die "$(no_baseline "$branch")"
    [ -n "$base" ] || die "$(no_baseline "$branch")"
    tip="$(git rev-parse --verify --quiet "$branch^{commit}")" || die "no such branch '$branch'"

    # A killed run (SIGKILL, a memory cap) cannot clean up. Name what it left; never delete it here.
    git worktree list --porcelain | sed -n 's/^worktree \(.*\/gatefull-\([0-9]*\)\)$/\2 \1/p' | while read -r pid left; do
      kill -0 "$pid" 2>/dev/null || echo "note: $left was left by a gate that was killed; remove it with: scripts/worktree.sh remove gatefull-$pid --force" >&2
    done

    id="gatefull-$$"
    gate_pid=""
    ! "$ROOT/scripts/worktree.sh" path "$id" >/dev/null 2>&1 || die "worktree $id already exists"
    drop_worktree() {
      "$ROOT/scripts/worktree.sh" path "$id" >/dev/null 2>&1 || return 0   # create failed before adding it
      "$ROOT/scripts/worktree.sh" remove "$id" --force >&2 || echo "FAILED TO REMOVE the gate's worktree $id (see above)" >&2
    }
    trap drop_worktree EXIT
    trap 'if [ -n "$gate_pid" ]; then kill -TERM "$gate_pid" 2>/dev/null; wait "$gate_pid"; fi; exit 130' INT TERM

    # --no-build: the gate builds, after its tamper tripwire has looked at build/.
    "$ROOT/scripts/worktree.sh" create "$id" "$tip" --no-build >&2 || die "could not create the gate's worktree (diagnostics above)"
    wt="$("$ROOT/scripts/worktree.sh" path "$id")" || die "the gate's worktree is missing"

    # POSTCONDITION: the checkout landed, whole and alone. `git worktree add` and `git checkout`
    # report success per invocation, not per file: a path they cannot write is warned about and
    # skipped, and the exit status is still 0. The gate would then report the difference as tampering.
    # Ignored files count too: only node_modules may be there. not_the_tip prints every difference.
    not_the_tip() {
      [[ "$(git -C "$wt" rev-parse HEAD)" = "$tip" ]] || echo "HEAD is not $tip"
      git -C "$wt" status --porcelain "$@" || echo "git status failed"
    }
    stray="$(not_the_tip --ignored | grep -vE '^!! ([^/]+/)?node_modules/$')"
    if [[ -n "$stray" ]]; then
      echo "INCOMPLETE CHECKOUT of $branch: $wt is not exactly the committed tip:" >&2
      printf '%s\n' "$stray" | sed 's/^/  /' >&2
      echo "This is NOT tamper. Usual causes: the checkout could not write those paths (under the OS" >&2
      echo "sandbox, writes below .claude/** are denied; re-run with it disabled), or a git hook wrote them." >&2
      die "refusing to gate a tree that is not the commit under review"
    fi

    # A branch cut before the parallel gate existed gates with its own serial script.
    gate=(node scripts/gate-parallel.mjs)
    if [[ "$mode" = --serial ]] || [[ ! -f "$wt/scripts/gate-parallel.mjs" ]]; then gate=(./scripts/gate-full.sh); fi
    ( cd "$wt" && exec env GATE_BASE="$base" "${gate[@]}" ) >&2 &
    gate_pid=$!
    wait "$gate_pid"; rc=$?
    gate_pid=""

    # The verdict is about the tip only if the run did not change tracked files under itself.
    changed="$(not_the_tip --untracked-files=no)"
    if [[ -n "$changed" ]]; then
      echo "THE GATE CHANGED ITS OWN TREE, so its verdict is not about $branch:" >&2
      printf '%s\n' "$changed" | sed 's/^/  /' >&2
      [[ "$rc" -ne 0 ]] || rc=1
    fi

    if [ "$rc" -eq 0 ]; then
      echo "FULL GATE PASSED: $branch at $tip (base $base)"
    else
      echo "FULL GATE FAILED (exit $rc): $branch at $tip (base $base)"
    fi
    exit "$rc"
    ;;

  stale)
    # Deterministic staleness tripwire (mechanizes the PLAN reconcile — findings lists go stale).
    # The planner quotes the buggy lines verbatim in the DONE spec's EVIDENCE block; this checks each
    # quoted line still exists at HEAD (trimmed fixed-string match). All present → finding live (0).
    # Any missing (or the file gone) → likely already fixed → exit 7: record stale-skip, do NOT dispatch.
    evfile="${1:?usage: stale <evidence-file>   (lines: '## <repo-relative-path>' then verbatim source lines)}"
    [ -f "$evfile" ] || die "evidence file not found: $evfile"
    file=""; missing=""; checked=0
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        '## '*) file="${line#\#\# }"; continue;;
      esac
      t="$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
      [ -z "$t" ] && continue
      [ -n "$file" ] || die "evidence line before any '## <path>' header in $evfile"
      checked=$((checked+1))
      # Read the blob into a variable, then match without a pipeline: `git show | grep -q` under
      # pipefail reports "missing" when grep exits early and git show takes SIGPIPE on a big file.
      blob="$(git show "HEAD:$file" 2>/dev/null)" || blob=""
      if [[ $blob != *"$t"* ]]; then
        missing+="$file: $t"$'\n'
      fi
    done < "$evfile"
    [ "$checked" -gt 0 ] || die "no evidence lines in $evfile"
    if [ -n "$missing" ]; then
      echo "EVIDENCE MISSING at HEAD — likely ALREADY FIXED (or moved); re-verify, do NOT dispatch:"
      printf '%s' "$missing" | sed 's/^/  /'
      exit 7
    fi
    echo "EVIDENCE PRESENT at HEAD ($checked lines) — finding still live"
    exit 0
    ;;

  checkverdict)
    # Classify a `gh pr checks` result for closure's poll (apply.md step 12c).
    #
    # The poll used to stop when nothing reported *pending*. In the window between a push and CI
    # registering, `gh pr checks` prints "no checks reported on the '<branch>' branch" and exits 0 —
    # so that window satisfied "nothing is pending" and read as a PASS, and the PR could be flipped
    # ready before a single check had run (openspec: harden-closure-lane, finding F1).
    #
    # This asserts the POSITIVE condition instead: settle only when at least one check exists AND
    # every one carries an explicit terminal verdict. Absence, emptiness, and any state token this
    # predicate does not recognise are all PENDING — never success. That last one is the part that
    # keeps the classifier from rotting: a new `gh` verdict string cannot silently become a green.
    #
    # <tool-rc> is reported for diagnosis but deliberately NOT trusted on its own — `gh pr checks`
    # exits 0 both when everything passed and when nothing exists, which is the whole defect. The
    # classification comes from the output.
    #
    # The caller names the checks it is waiting for, and each must have PASSED, not just be absent
    # or skipped. A draft PR reports its CI jobs as skipped within seconds, before SonarCloud has
    # registered at all, so "everything reported so far passed" would settle on nothing (decision #90).
    #
    #   usage: checkverdict <tool-rc> <output-file> <required-check>...
    #   exit 0 SETTLED PASS | 8 PENDING (keep waiting) | 9 SETTLED FAIL | 2 unreadable output file.
    #   A MISSING positional argument exits 1, not 2 — that is the shell's `${N:?}` unbound-parameter
    #   check, which every subcommand in this script uses. Both are safely distinct from 0/8/9.
    toolrc="${1:?usage: checkverdict <tool-rc> <output-file> <required-check>...}"
    outfile="${2:?usage: checkverdict <tool-rc> <output-file> <required-check>...}"
    : "${3:?usage: checkverdict <tool-rc> <output-file> <required-check>...}"
    shift 2
    [ -r "$outfile" ] || die "checkverdict: cannot read check output '$outfile'"

    total=0; failing=0; waiting=0; unknown=""; passed=$'\n'
    # `|| [ -n "$cname" ]` so a final line without a trailing newline is still classified.
    while IFS=$'\t' read -r cname cstate _rest || [ -n "${cname:-}" ]; do
      [ -n "${cname:-}" ] || continue
      # Prose lines ("no checks reported on the 'x' branch") carry no tab-separated state field.
      [ -n "${cstate:-}" ] || { cname=""; continue; }
      total=$((total + 1))
      case "$(printf '%s' "$cstate" | tr '[:upper:]' '[:lower:]')" in
        pass|success) passed="$passed$cname"$'\n' ;;
        skipping|skipped|neutral) : ;;
        fail|failure|error|cancelled|canceled|timed_out|action_required|startup_failure)
          failing=$((failing + 1)) ;;
        pending|queued|in_progress|expected|waiting|requested)
          waiting=$((waiting + 1)) ;;
        *) unknown="${unknown:+$unknown, }$cname=$cstate" ;;
      esac
      cname=""
    done < "$outfile"

    if [ "$total" -eq 0 ]; then
      echo "PENDING — no check has reported a verdict yet (tool rc=$toolrc). An absent verdict is not a passing one."
      exit 8
    fi
    # A definite failure outranks an uninterpretable state: it is already actionable, and reporting
    # it cannot produce a false green either way.
    if [ "$failing" -gt 0 ]; then
      echo "SETTLED FAIL — $failing of $total check(s) failed (tool rc=$toolrc)."
      exit 9
    fi
    if [ -n "$unknown" ]; then
      echo "PENDING — unrecognised check state(s): $unknown. A state this predicate cannot interpret is never counted as success."
      exit 8
    fi
    if [ "$waiting" -gt 0 ]; then
      echo "PENDING — $waiting of $total check(s) have not reported a verdict yet (tool rc=$toolrc)."
      exit 8
    fi
    missing=""
    for required in "$@"; do
      case "$passed" in
        *$'\n'"$required"$'\n'*) : ;;
        *) missing="${missing:+$missing, }$required" ;;
      esac
    done
    if [[ -n "$missing" ]]; then
      echo "PENDING — required check(s) have not passed yet: $missing (tool rc=$toolrc). Skipped or not reported is not passed."
      exit 8
    fi
    echo "SETTLED PASS — every required check passed and none of $total check(s) failed (tool rc=$toolrc)."
    exit 0
    ;;

  park)
    # Accepts a run's STAGING branch as well as a fix/chain branch. The runbook (apply.md step 12c
    # and the terminal-wall rule) instructs `park` on `integration/*`, and this refused it — so the
    # one real staging park had to be hand-rolled, reproducing this command's own note format by
    # eye (openspec: harden-closure-lane, finding F3). A tool that refuses its documented input is
    # the defect, not the input.
    branch="${1:?usage: park <branch> <reason...>}"; shift; reason="${*:-no reason given}"
    case "$branch" in
      fix/*|chain/*|integration/*) : ;;
      *) die "park expects a fix/*, chain/* or integration/* branch, got '$branch'" ;;
    esac
    id="${branch#*/}"
    tip="$(git rev-parse --short "$branch" 2>/dev/null)" || die "no such branch '$branch'"

    # Computed BEFORE the rename, and computed rather than boilerplated: whether the published
    # branch is still an ancestor is the fact that decides whether closure can resume at all, and
    # it is exactly what the hand-rolled park had to work out by hand.
    staging_ancestry=""
    case "$branch" in
      integration/*)
        if git merge-base --is-ancestor main "$branch" 2>/dev/null; then
          staging_ancestry="\`main\` IS still an ancestor of this branch, so closure step 12f's ancestor check will pass as-is."
        else
          staging_ancestry="\`main\` is NOT an ancestor of this branch — the published branch advanced while this run was open. Closure step 12f's ancestor check WILL FAIL until \`main\` is merged into \`wip/$id\` (or the branch is rebased onto the current \`main\` tip). Do that FIRST, before pushing or re-opening the PR."
        fi
        ;;
    esac

    git branch -m "$branch" "wip/$id" || die "rename failed"
    mkdir -p "$ROOT/.claude/fixloop"
    note="$ROOT/.claude/fixloop/wip-$id.md"
    {
      echo "# PARKED: $id"
      echo
      echo "- branch: wip/$id"
      echo "- parked from: $branch (tip $tip)"
      echo "- reason: $reason"
      case "$branch" in
        integration/*)
          echo "- resume: in the run's own worktree if it still exists (git worktree list), else: scripts/worktree.sh create $id --branch wip/$id"
          echo
          echo "## Resuming a parked staging run"
          echo
          echo "- Remaining work is runbook step 12 (a–g): push, draft PR, poll, Sonar round,"
          echo "  /git-cleanup with \`target_branch=wip/$id\`, ready flip, teardown."
          echo "- $staging_ancestry"
          echo "- Export \`FIXLOOP_INTEGRATION_BRANCH=wip/$id\` for every fixloop.sh call after resuming,"
          echo "  or the toolkit will resolve baselines against the wrong branch."
          ;;
        *)
          echo "- resume: scripts/worktree.sh create $id --branch wip/$id   # unless its worktree still exists (git worktree list)"
          ;;
      esac
    } > "$note"
    echo "PARKED $branch -> wip/$id"
    echo "note: $note"
    exit 0
    ;;

  finish)
    branch="${1:?usage: finish <branch> [allowlist-file]}"; allowfile="${2:-}"
    "$ROOT/scripts/fixloop.sh" integrity "$branch" "$allowfile"; rc=$?
    case "$rc" in
      0) : ;;
      *) exit "$rc" ;;   # 3 tamper / 4 scope / 2 error — no merge command
    esac
    echo
    echo "INTEGRITY OK — ready to merge (human-gated, run explicitly, in the worktree that has $INTEGRATION_BRANCH checked out):"
    echo "  git merge --no-ff $branch -m \"fix: ${branch#fix/}\""
    echo "after merge, REGATE the merged tip BEFORE the next merge (catches two individually-green"
    echo "fixes that break each other — a semantic conflict surfaces at the merge that caused it):"
    echo "  ./scripts/gate.sh   # on FAIL: git revert --no-edit -m 1 HEAD, then park the branch"
    echo "then clean up:"
    echo "  scripts/worktree.sh remove ${branch#fix/}   # refuses while it holds uncommitted work"
    echo "  git branch -d $branch   # UNSANDBOXED (docs/harness.md §11) — sandboxed it strands a dead .git/config section"
    echo "  rm -f .claude/fixloop/owners/${branch#fix/}  # release the agent<->worktree binding (also required before re-dispatching a parked worktree to a NEW agent)"
    exit 0
    ;;

  status)
    echo "=== fix/chain/wip branches ==="
    git branch --list 'fix/*' 'chain/*' 'wip/*' | sed 's/^/  /' || true
    echo "=== worktrees ==="
    git worktree list | sed 's/^/  /'
    echo "=== parked notes ==="
    ls -1 "$ROOT/.claude/fixloop/" 2>/dev/null | sed 's/^/  /' || echo "  (none)"
    exit 0
    ;;

  *)
    die "unknown subcommand '$cmd' — one of: integrity redcheck stale gatefull checkverdict park finish status"
    ;;
esac
