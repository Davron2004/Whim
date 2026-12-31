#!/usr/bin/env bash
# Preflight-assertion suite for `scripts/fixloop.sh gatefull`
# (openspec: harden-gate-preconditions — capability `gate-preconditions`).
#
# WHAT THIS LOCKS, AND WHY IT ASSERTS ON MESSAGES
# `gatefull` checks a branch's committed tip out into a worktree of its own and runs the full gate
# there. It has refused correctly while *stating the wrong cause*: a half-applied checkout surfaced as
# a tamper accusation, and the operator had to disprove a security finding to discover a failed
# `git checkout`. A suite that asserted only on exit status would lock that in, so the refusals here are
# asserted on message CONTENT (design D2).
#
# HOW THE HALF-APPLIED CHECKOUT IS REPRODUCED
# git warns about a tracked path it cannot write, updates the rest, and still exits 0. A new worktree
# has no read-only directory to trip it, so the fixture reaches the same state through git's own
# post-checkout hook, which `git worktree add` runs: it changes the new tree after the checkout.
#
# The fixture is a throwaway repo holding a VERBATIM COPY of the real `scripts/fixloop.sh` plus a
# and `scripts/worktree.sh`, plus a stub `scripts/gate-full.sh`. The copies are the real logic; the stub
# keeps the suite fast and lets the negative control prove the gate was actually REACHED rather than
# merely not-failed. Fixture worktrees go next to the fixture (WHIM_WORKTREES), never into ~/.cache.
#
# This file is human-edited only (Class-2 adjacent: it verifies the verifier).
set -uo pipefail

# Hermetic against the caller's environment (#155). Every fixture runs the real gate and fixloop
# logic against a throwaway repo, and those read GATE_BASE, FIXLOOP_*, WHIM_* and the repo-pointing
# GIT_* variables from the environment. An exported GATE_BASE made the nested gate refuse on config
# drift against the caller's base and never reach the message a case asserts. A case that needs one
# sets it itself.
for _v in $(compgen -e | grep -E '^(GATE_|FIXLOOP_|WHIM_MAIN$|WHIM_WORKTREES$|WHIM_WORKTREE_COPY$|GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|PREFIX)$)'); do unset "$_v"; done
unset _v

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
REAL_FIXLOOP="$REPO/scripts/fixloop.sh"
REAL_CLEANUP="$REPO/scripts/git-cleanup-check.sh"
REAL_WORKTREE="$REPO/scripts/worktree.sh"
REAL_GATE="$REPO/scripts/gate.sh"

PASSED=0
FAILURES=0
# Everything a case creates lands in here. A list of fixtures would stay empty: the builders run in
# command substitutions, whose variable changes never reach this shell.
FIXTURE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/whim-preflight.XXXXXX")" || exit 1
FIXTURE_ROOT="$(cd "$FIXTURE_ROOT" && pwd -P)" || exit 1
export TMPDIR="$FIXTURE_ROOT"

pass() { printf 'PASS: %s\n' "$1"; PASSED=$((PASSED + 1)); }
fail() {
  printf 'FAIL: %s\n' "$1" >&2
  printf '%s\n' "$2" | sed 's/^/      /' >&2
  FAILURES=$((FAILURES + 1))
}

cleanup() {
  case "$FIXTURE_ROOT" in
    /*/whim-preflight.??????) rm -rf "$FIXTURE_ROOT" ;;
    *) echo "not deleting an unexpected fixture root: '$FIXTURE_ROOT'" >&2 ;;
  esac
}
trap cleanup EXIT

# ---- assertions --------------------------------------------------------------------------------
# Message assertions are case-insensitive substring matches: they pin the CLAIM the message makes,
# not its exact wording, so the message can be reworded without a test edit but cannot start
# blaming a different cause.

# contains <hay> <needle> — case-insensitive substring test with NO pipeline. `printf | grep -q`
# under `pipefail` is a race: grep -q exits on its first match and printf, still writing, takes
# SIGPIPE ("printf: write error: Broken pipe"), so the pipeline reports "absent" for text that IS
# present. How often that happens depends on scheduling, so it flaked only under machine load
# (#238). Every "mention X" assertion, including checkout stderr and the park note, goes through here.
contains() {
  local hay="$1" needle="$2" was=0 rc=1
  shopt -q nocasematch && was=1
  shopt -s nocasematch
  [[ $hay == *"$needle"* ]] && rc=0
  [ "$was" -eq 1 ] || shopt -u nocasematch
  return "$rc"
}

assert_contains() {
  local name="$1" hay="$2" needle="$3"
  if contains "$hay" "$needle"; then
    pass "$name"
  else
    fail "$name (expected the output to mention '$needle')" "$hay"
  fi
}

assert_not_contains() {
  local name="$1" hay="$2" needle="$3"
  if contains "$hay" "$needle"; then
    fail "$name (output must NOT mention '$needle')" "$hay"
  else
    pass "$name"
  fi
}

assert_rc_nonzero() {
  local name="$1" rc="$2" out="$3"
  if [ "$rc" -ne 0 ]; then pass "$name"; else fail "$name (expected non-zero exit, got 0)" "$out"; fi
}

assert_rc_zero() {
  local name="$1" rc="$2" out="$3"
  if [ "$rc" -eq 0 ]; then pass "$name"; else fail "$name (expected exit 0, got $rc)" "$out"; fi
}

assert_rc_is() {
  local name="$1" want="$2" rc="$3" out="$4"
  if [ "$rc" -eq "$want" ]; then pass "$name"; else fail "$name (expected exit $want, got $rc)" "$out"; fi
}

# ---- fixture -----------------------------------------------------------------------------------
# Topology:
#   base   (integration branch)  locked/x.txt=v1  free/y.txt=v1
#   target (branch under gate)   locked/x.txt=v2  free/y.txt=v2      -- descends from base
#   alien  (orphan)                                                  -- no merge-base with base
# The primary tree sits on `base` throughout.

# Every fixture's worktrees, one directory per fixture, outside all of them.
FIXTURE_WORKTREES="$FIXTURE_ROOT/worktrees"
# Where copy-on-write clones are impossible (Linux without reflinks), `create` must refuse loudly;
# the resolution cases then run with the explicit full-copy opt-in, so they hold on every platform.
cow_available() {
  local probe
  probe="$(mktemp -d "${TMPDIR:-/tmp}/whim-cow.XXXXXX")" || return 1
  echo x > "$probe/a"
  case "$(uname -s)" in
    Darwin) cp -c "$probe/a" "$probe/b" 2>/dev/null || return 1 ;;
    Linux)  cp --reflink=always "$probe/a" "$probe/b" 2>/dev/null || return 1 ;;
    *)      return 1 ;;
  esac
  return 0
}
NM_COPY=""
cow_available || NM_COPY=full

# worktrees_of <fixture>: the directory that fixture's scripts create worktrees in.
worktrees_of() { printf '%s/%s' "$FIXTURE_WORKTREES" "$(basename "$1")"; }

fgit() {
  git -c user.email=whim@example.invalid -c user.name=whim -c commit.gpgsign=false \
      -c protocol.file.allow=always "$@"
}

new_fixture() {
  local fx
  fx="$(mktemp -d "${TMPDIR:-/tmp}/whim-preflight.XXXXXX")" || return 1

  fgit init -q -b base "$fx" >/dev/null 2>&1 || return 1
  mkdir -p "$fx/scripts" "$fx/locked" "$fx/free"

  # The real scripts under test, byte-for-byte.
  cp "$REAL_FIXLOOP" "$fx/scripts/fixloop.sh"
  cp "$REAL_WORKTREE" "$fx/scripts/worktree.sh"
  chmod +x "$fx/scripts/fixloop.sh" "$fx/scripts/worktree.sh"
  printf 'node_modules/\nignored/\n' > "$fx/.gitignore"
  echo '{ "name": "fx", "private": true }' > "$fx/package.json"
  echo '{ "lockfileVersion": 3 }' > "$fx/package-lock.json"
  mkdir -p "$fx/node_modules"

  # Stub gate: fast, and it announces itself so the negative control can prove it was REACHED. It
  # also says what it was given: where, which content, which base.
  cat > "$fx/scripts/gate-full.sh" <<'STUB'
#!/usr/bin/env bash
echo "STUB-GATE-FULL-RAN"
echo "stub in $(pwd -P) with x=$(cat locked/x.txt) base=$GATE_BASE others=$(ls | tr '\n' ',')"
[ -z "${STUB_EDITS_TREE:-}" ] || echo edited > locked/x.txt
[ -z "${STUB_SLEEP:-}" ] || { : > "$STUB_SLEEP"; exec sleep 30; }
exit "${STUB_GATE_FULL_RC:-0}"
STUB
  chmod +x "$fx/scripts/gate-full.sh"

  echo v1 > "$fx/locked/x.txt"
  echo v1 > "$fx/free/y.txt"
  fgit -C "$fx" add -A >/dev/null 2>&1
  fgit -C "$fx" commit -qm "base" >/dev/null 2>&1 || return 1

  fgit -C "$fx" switch -q -c target >/dev/null 2>&1 || return 1
  echo v2 > "$fx/locked/x.txt"
  echo v2 > "$fx/free/y.txt"
  fgit -C "$fx" add -A >/dev/null 2>&1
  fgit -C "$fx" commit -qm "target" >/dev/null 2>&1 || return 1
  fgit -C "$fx" switch -q base >/dev/null 2>&1 || return 1
  # npm's install stamp, newer than the lockfile: the install is current.
  echo '{ "lockfileVersion": 3 }' > "$fx/node_modules/.package-lock.json"

  printf '%s' "$fx"
}

add_orphan_branch() {
  local fx="$1"
  fgit -C "$fx" switch -q --orphan alien >/dev/null 2>&1 || return 1
  # --orphan keeps the index; clear it so `alien` shares no history AND no content with base.
  fgit -C "$fx" rm -rq --cached . >/dev/null 2>&1
  rm -rf "$fx/locked" "$fx/free"
  mkdir -p "$fx/scripts"
  cp "$REAL_FIXLOOP" "$fx/scripts/fixloop.sh"; chmod +x "$fx/scripts/fixloop.sh"
  cat > "$fx/scripts/gate-full.sh" <<'STUB'
#!/usr/bin/env bash
echo "STUB-GATE-FULL-RAN"
exit "${STUB_GATE_FULL_RC:-0}"
STUB
  chmod +x "$fx/scripts/gate-full.sh"
  fgit -C "$fx" add -A >/dev/null 2>&1
  fgit -C "$fx" commit -qm "alien root" >/dev/null 2>&1 || return 1
  fgit -C "$fx" switch -q base >/dev/null 2>&1 || return 1
}

# run_gatefull <cwd> <integration-branch> <target-branch> [option] -> OUT / RC
# The worktree directory is named after the fixture whose repository <cwd> belongs to.
run_gatefull() {
  local cwd="$1" integ="$2" target="$3" primary
  shift 3
  primary="$(dirname "$(fgit -C "$cwd" rev-parse --path-format=absolute --git-common-dir)")"
  OUT="$(cd "$cwd" && FIXLOOP_INTEGRATION_BRANCH="$integ" WHIM_WORKTREES="$(worktrees_of "$primary")" WHIM_WORKTREE_COPY="$NM_COPY" \
    ./scripts/fixloop.sh gatefull "$target" "$@" 2>&1)"
  RC=$?
}

# assert_no_gate_worktree <name> <fixture> — the run's worktree is gone from git's list and the disk.
assert_no_gate_worktree() {
  local name="$1" fx="$2" listed left
  listed="$(fgit -C "$fx" worktree list --porcelain | grep gatefull- || true)"
  left="$(ls -A "$(worktrees_of "$fx")" 2>/dev/null || true)"
  if [ -z "$listed$left" ]; then pass "$name"; else fail "$name" "listed: $listed; on disk: $left"; fi
}

# add_post_checkout <fixture> <script body> — a hook `git worktree add` runs in the new tree.
add_post_checkout() {
  local fx="$1" body="$2"
  printf '#!/usr/bin/env bash\n%s\nexit 0\n' "$body" > "$fx/.git/hooks/post-checkout"
  chmod +x "$fx/.git/hooks/post-checkout"
}

# ================================================================================================
# Case 1 — a checkout that is not exactly the committed tip is reported as an INCOMPLETE CHECKOUT,
# naming the paths, and never reaches the gate: a path left behind, an untracked file, an ignored one.
# ================================================================================================
case_incomplete_checkout() {
  local fx what body path
  for what in "a stranded path" "an untracked file" "an ignored file"; do
    case "$what" in
      "a stranded path")   path="locked/x.txt"; body='echo v1 > locked/x.txt; echo "error: unable to unlink old: Permission denied" >&2' ;;
      "an untracked file") path="stray.txt";    body='echo poison > stray.txt' ;;
      *)                   path="ignored/";     body='mkdir -p ignored; echo poison > ignored/built.js' ;;
    esac
    fx="$(new_fixture)" || { fail "case 1 fixture" "could not build fixture"; return; }
    add_post_checkout "$fx" "$body"
    run_gatefull "$fx" base target

    assert_rc_nonzero   "$what: refuses"                          "$RC"  "$OUT"
    assert_contains     "$what: names its cause"                  "$OUT" "INCOMPLETE CHECKOUT"
    assert_contains     "$what: names the path"                   "$OUT" "$path"
    assert_not_contains "$what: does not reach the gate"          "$OUT" "STUB-GATE-FULL-RAN"
    # The operator must not be told this is tamper. Asserted against the ACTUAL misleading message,
    # `gate.sh`'s tripwire wording: the bare word also appears in the message disclaiming it.
    assert_not_contains "$what: the gate's tripwire is not the reporting mechanism" "$OUT" "GATE REFUSING TO RUN"
    assert_contains     "$what: actively disclaims tamper"        "$OUT" "NOT tamper"
    assert_no_gate_worktree "$what: the worktree is removed on the refusal path" "$fx"
    # D3: the diagnostic git already emitted must survive, not go to /dev/null.
    [ "$path" != "locked/x.txt" ] || assert_contains "checkout stderr is preserved" "$OUT" "Permission denied"
  done
}

# ================================================================================================
# Case 2 — the gate sees the branch's committed tip and nothing else, wherever it is started and
# whatever the checkouts around it hold.
# ================================================================================================
case_gates_the_committed_tip() {
  local fx wt before after where from
  fx="$(new_fixture)" || { fail "case 2 fixture" "could not build fixture"; return; }
  # The fixer's worktree has the branch checked out, with uncommitted, untracked and ignored extras.
  wt="$(worktrees_of "$fx")-fixer"
  mkdir -p "$(dirname "$wt")"
  fgit -C "$fx" worktree add -q "$wt" target >/dev/null 2>&1 || { fail "case 2 fixture" "worktree add failed"; return; }
  echo uncommitted > "$wt/locked/x.txt"
  echo poison > "$wt/stray.txt"
  mkdir -p "$wt/ignored"
  # The primary tree is mid-edit on another branch: staged, unstaged and untracked changes.
  echo editing > "$fx/locked/x.txt"
  echo staged > "$fx/free/y.txt"; fgit -C "$fx" add free/y.txt
  echo draft > "$fx/draft.txt"
  before="$(fgit -C "$fx" symbolic-ref HEAD; fgit -C "$fx" status --porcelain; cat "$fx/locked/x.txt")"

  from="from a dirty primary tree"
  for where in "$fx" "$wt"; do
    run_gatefull "$where" base target
    assert_rc_zero      "$from: the gate runs"                             "$RC"  "$OUT"
    assert_contains     "the gate sees the committed content"              "$OUT" "with x=v2 "
    assert_contains     "the gate gets the merge-base as its baseline"     "$OUT" "base=$(fgit -C "$fx" rev-parse base)"
    assert_not_contains "no untracked file reaches the gate"               "$OUT" "stray.txt"
    assert_not_contains "no ignored file reaches the gate"                 "$OUT" "ignored,"
    assert_contains     "the verdict names the commit it is about"         "$OUT" "target at $(fgit -C "$fx" rev-parse target)"
    from="from the fixer's worktree"
  done
  after="$(fgit -C "$fx" symbolic-ref HEAD; fgit -C "$fx" status --porcelain; cat "$fx/locked/x.txt")"
  if [ "$before" = "$after" ]; then pass "the primary checkout is left as it was"; else fail "the primary checkout is left as it was" "before: $before
after: $after"; fi
  if [ "$(cat "$wt/locked/x.txt")" = uncommitted ]; then pass "the fixer's worktree is left as it was"; else fail "the fixer's worktree is left as it was" "$(cat "$wt/locked/x.txt")"; fi
}

# ================================================================================================
# Case 3 — a target branch unrelated to the integration branch yields no usable baseline, so the
# run refuses saying so, rather than producing a confident verdict against the wrong baseline.
# ================================================================================================
case_unrelated_baseline() {
  local fx; fx="$(new_fixture)" || { fail "case 3 fixture" "could not build fixture"; return; }
  add_orphan_branch "$fx" || { fail "case 3 fixture" "orphan branch setup failed"; return; }

  run_gatefull "$fx" base alien

  assert_rc_nonzero "unrelated baseline refuses"          "$RC"  "$OUT"
  assert_contains   "unrelated baseline names its reason" "$OUT" "baseline could not be established"
  assert_not_contains "unrelated baseline does not reach the gate" "$OUT" "STUB-GATE-FULL-RAN"
}

# ================================================================================================
# Case 4 — the worktree goes whatever the outcome: a failed gate, a gate that edits its own tree
# (its verdict is void even when it exits 0), a stopped run.
# ================================================================================================
case_gate_worktree_removed() {
  local fx started pid
  fx="$(new_fixture)" || { fail "case 4 fixture" "could not build fixture"; return; }

  STUB_GATE_FULL_RC=7 run_gatefull "$fx" base target
  assert_rc_is    "a failed gate's exit status passes through" 7 "$RC" "$OUT"
  assert_contains "a failed gate is reported as failed"        "$OUT" "FULL GATE FAILED"
  assert_no_gate_worktree "a failed gate's worktree is removed" "$fx"

  STUB_EDITS_TREE=1 run_gatefull "$fx" base target
  assert_rc_nonzero   "a gate that changed tracked files does not pass" "$RC"  "$OUT"
  assert_contains     "and says which"                                  "$OUT" "locked/x.txt"
  assert_not_contains "and prints no pass"                              "$OUT" "FULL GATE PASSED"
  assert_no_gate_worktree "its worktree is removed too" "$fx"

  # A run that was killed outright cleaned nothing up. The next one names what is left and touches it not.
  pid="$(bash -c 'echo $$')"
  fgit -C "$fx" worktree add -q --detach "$(worktrees_of "$fx")/gatefull-$pid" base >/dev/null 2>&1
  run_gatefull "$fx" base target
  assert_rc_zero  "a leftover worktree does not stop the next gate" "$RC" "$OUT"
  assert_contains "which says how to remove it" "$OUT" "scripts/worktree.sh remove gatefull-$pid --force"
  if [ -d "$(worktrees_of "$fx")/gatefull-$pid" ]; then pass "and does not delete it"; else fail "and does not delete it" "$OUT"; fi
  run_worktree "$fx" remove "gatefull-$pid" --force >/dev/null

  started="$fx/ignored-started"
  ( cd "$fx" && FIXLOOP_INTEGRATION_BRANCH=base WHIM_WORKTREES="$(worktrees_of "$fx")" WHIM_WORKTREE_COPY="$NM_COPY" STUB_SLEEP="$started" \
    exec ./scripts/fixloop.sh gatefull target ) >/dev/null 2>&1 &
  pid=$!
  for _ in $(seq 1 300); do [ -e "$started" ] && break; sleep 0.1; done
  kill -TERM "$pid" 2>/dev/null
  wait "$pid"; RC=$?
  assert_rc_is "a stopped gate exits 130" 130 "$RC" "started: $(ls "$started" 2>&1)"
  assert_no_gate_worktree "a stopped gate's worktree is removed" "$fx"
}

# ================================================================================================
# Case 5 — NEGATIVE CONTROL (decision #28 discipline). A complete, valid checkout passes every
# assertion above and reaches the gate. Without this, every assertion could be a blanket refusal
# and the suite would still be green.
# ================================================================================================
case_negative_control() {
  local fx; fx="$(new_fixture)" || { fail "case 5 fixture" "could not build fixture"; return; }

  run_gatefull "$fx" base target

  assert_rc_zero    "negative control: valid checkout passes"      "$RC"  "$OUT"
  assert_contains   "negative control: the gate was REACHED"       "$OUT" "STUB-GATE-FULL-RAN"
  assert_contains   "negative control: reports the gate verdict"   "$OUT" "FULL GATE PASSED"
  assert_not_contains "negative control: no incomplete-checkout claim" "$OUT" "INCOMPLETE CHECKOUT"
  assert_not_contains "negative control: no changed-tree claim"    "$OUT" "CHANGED ITS OWN TREE"
  assert_not_contains "negative control: no baseline claim"        "$OUT" "baseline could not be established"
  assert_not_contains "negative control: no leftover claim"        "$OUT" "was left by a gate"
  assert_no_gate_worktree "negative control: the worktree is removed" "$fx"

  # The success path must stay silent about internals — a partial success is never reported as
  # success, but a complete one adds no noise.
  assert_not_contains "negative control: no permission diagnostics" "$OUT" "Permission denied"
}

# A branch that has the parallel gate runs it; --serial, and a branch cut before it, run gate-full.sh.
case_gatefull_picks_the_gate() {
  local fx; fx="$(new_fixture)" || { fail "gate choice fixture" "could not build fixture"; return; }
  fgit -C "$fx" switch -q target >/dev/null 2>&1
  echo 'console.log("STUB-PARALLEL-RAN " + process.env.GATE_BASE);' > "$fx/scripts/gate-parallel.mjs"
  fgit -C "$fx" add -A >/dev/null 2>&1; fgit -C "$fx" commit -qm "parallel gate" >/dev/null 2>&1
  fgit -C "$fx" switch -q base >/dev/null 2>&1

  run_gatefull "$fx" base target
  assert_rc_zero      "the parallel gate's pass is a pass"      "$RC"  "$OUT"
  assert_contains     "gatefull runs the branch's parallel gate, with its baseline" "$OUT" "STUB-PARALLEL-RAN $(fgit -C "$fx" rev-parse base)"
  assert_not_contains "and not the serial one as well"          "$OUT" "STUB-GATE-FULL-RAN"
  run_gatefull "$fx" base target --serial
  assert_contains     "--serial runs gate-full.sh"              "$OUT" "STUB-GATE-FULL-RAN"
  assert_not_contains "and not the parallel one"                "$OUT" "STUB-PARALLEL-RAN"
}

# ================================================================================================
# Cases 6-7 — `git-cleanup-check.sh` prints an apply command valid for the topology the target is
# ACTUALLY checked out in (openspec: staging-integration-lane).
#
# These cases EXECUTE the printed command rather than only matching its text. That is the whole
# point: the original defect was a command that had never once been run, and it failed 100% of the
# time it was followed literally under the staging lane. A test that only grepped the output would
# have reproduced exactly the mistake being fixed.
# ================================================================================================

# new_cleanup_fixture <target-in-worktree: yes|no> [drops-check] [squash message] -> prints fixture path
# Lane names derive from target_branch=integration/run, so id=integration-run:
#   cleanup branch  cleanup/integration-run-squashed   (single commit, tree identical to target)
#   backup ref      backup/pre-cleanup-integration-run
# With `drops-check`, the target removes an assertion and explains it in a Check-removal trailer;
# <squash message> is the message of the single commit the rewrite leaves.
new_cleanup_fixture() {
  local in_worktree="$1" drops_check="${2:-}" squash_message="${3:-squashed}" fx target_sha target_tree squashed
  fx="$(mktemp -d "${TMPDIR:-/tmp}/whim-cleanup.XXXXXX")" || return 1
  # Resolve symlinks: on macOS $TMPDIR lives under /tmp -> /private/tmp, and `git worktree list`
  # reports the real path. The assertions compare full absolute paths, so both sides must agree.
  fx="$(cd "$fx" && pwd -P)" || return 1

  fgit init -q -b main "$fx" >/dev/null 2>&1 || return 1
  mkdir -p "$fx/scripts" "$fx/.claude/fixloop/grants" || return 1
  cp "$REAL_CLEANUP" "$fx/scripts/git-cleanup-check.sh" || return 1
  cp "$REPO/scripts/removal-ratchet.mjs" "$fx/scripts/" || return 1
  ln -s "$REPO/node_modules" "$fx/node_modules" || return 1   # the ratchet parses with typescript
  printf 'node_modules\n.claude/\n' > "$fx/.gitignore"
  mkdir -p "$fx/checks/test"
  printf '%s\n' 'ok(1, "one");' 'ok(2, "two");' > "$fx/checks/test/a.suite.ts"
  chmod +x "$fx/scripts/git-cleanup-check.sh"

  echo one > "$fx/file.txt"
  fgit -C "$fx" add -A >/dev/null 2>&1
  fgit -C "$fx" commit -qm "root" >/dev/null 2>&1 || return 1

  fgit -C "$fx" switch -q -c integration/run >/dev/null 2>&1 || return 1
  echo two >> "$fx/file.txt"
  [ "$drops_check" != drops-check ] || echo 'ok(1, "one");' > "$fx/checks/test/a.suite.ts"
  fgit -C "$fx" add -A >/dev/null 2>&1
  fgit -C "$fx" commit -qm "work" -m "Check-removal: two is covered by one" >/dev/null 2>&1 || return 1
  fgit -C "$fx" switch -q main >/dev/null 2>&1 || return 1

  target_sha="$(fgit -C "$fx" rev-parse integration/run)"
  target_tree="$(fgit -C "$fx" rev-parse 'integration/run^{tree}')"
  # A rewritten history whose tip TREE is byte-identical — what the cleanup lane must produce.
  squashed="$(fgit -C "$fx" commit-tree "$target_tree" -p main -m "$squash_message")" || return 1
  fgit -C "$fx" branch cleanup/integration-run-squashed "$squashed" >/dev/null 2>&1 || return 1
  fgit -C "$fx" branch backup/pre-cleanup-integration-run "$target_sha" >/dev/null 2>&1 || return 1

  {
    echo "target_branch=integration/run"
    echo "target_sha=$target_sha"
    echo "target_tree=$target_tree"
  } > "$fx/.claude/fixloop/grants/git-cleanup" || return 1

  if [ "$in_worktree" = yes ]; then
    fgit -C "$fx" worktree add -q "$fx/.claude/worktrees/run-orchestrator" integration/run \
      >/dev/null 2>&1 || return 1
  fi

  printf '%s' "$fx"
}

# apply_command <output> — the runnable apply line, minus the push (no remote in a fixture).
apply_command() {
  printf '%s\n' "$1" \
    | sed -n '/^apply (human/,/^teardown:/p' \
    | grep -E '^[[:space:]]+git ' \
    | grep -v -- '--force-with-lease' \
    | head -1 \
    | sed 's/^[[:space:]]*//'
}

case_cleanup_target_in_worktree() {
  local fx out cmd moved
  fx="$(new_cleanup_fixture yes)" || { fail "case 6 fixture" "could not build cleanup fixture"; return; }
  out="$(cd "$fx" && ./scripts/git-cleanup-check.sh 2>&1)"

  assert_contains "cleanup gate passes (target in a worktree)" "$out" "CLEANUP GATE PASS"

  # Task 3.3 — RUN it. Text that has never been executed is how the original bug survived (the
  # command actually moving the target branch below is the real test; the exact wording of the
  # printed command isn't).
  cmd="$(apply_command "$out")"
  if [ -z "$cmd" ]; then
    fail "printed apply command is runnable (target in a worktree)" "no apply command found in output"
    return
  fi
  if ! (cd "$fx" && eval "$cmd") >/dev/null 2>&1; then
    fail "printed apply command is runnable (target in a worktree)" "command failed: $cmd"
    return
  fi
  moved="$(fgit -C "$fx" rev-parse integration/run)"
  if [ "$moved" = "$(fgit -C "$fx" rev-parse cleanup/integration-run-squashed)" ]; then
    pass "printed apply command actually moved the target branch (worktree topology)"
  else
    fail "printed apply command actually moved the target branch (worktree topology)" \
         "integration/run is at $moved"
  fi
}

case_cleanup_target_not_checked_out() {
  local fx out cmd moved
  fx="$(new_cleanup_fixture no)" || { fail "case 7 fixture" "could not build cleanup fixture"; return; }
  out="$(cd "$fx" && ./scripts/git-cleanup-check.sh 2>&1)"

  assert_contains "cleanup gate passes (target checked out nowhere)" "$out" "CLEANUP GATE PASS"

  cmd="$(apply_command "$out")"
  if [ -z "$cmd" ]; then
    fail "printed apply command is runnable (checked out nowhere)" "no apply command found in output"
    return
  fi
  if ! (cd "$fx" && eval "$cmd") >/dev/null 2>&1; then
    fail "printed apply command is runnable (checked out nowhere)" "command failed: $cmd"
    return
  fi
  moved="$(fgit -C "$fx" rev-parse integration/run)"
  if [ "$moved" = "$(fgit -C "$fx" rev-parse cleanup/integration-run-squashed)" ]; then
    pass "printed apply command actually moved the target branch (detached topology)"
  else
    fail "printed apply command actually moved the target branch (detached topology)" \
         "integration/run is at $moved"
  fi
}

# ================================================================================================
# Case 8 — the closure poll settles only on a POSITIVE verdict from every check.
#
# `gh pr checks` prints "no checks reported on the '<branch>' branch" and exits 0 in the window
# between a push and CI registering. Step 12c's poll used to stop when nothing reported *pending*,
# so that window read as a PASS and the PR could be flipped ready before a single check had run
# (openspec: harden-closure-lane, finding F1). The predicate under test asserts the condition the
# step actually wants — at least one check exists AND every one has reported an explicit terminal
# verdict — so an absent, empty, or unrecognised result can never produce a green.
#
# WHY A SUBCOMMAND AND NOT PROSE: a markdown step has no exit code, so a runbook promise cannot be
# red-checked. Extracting the condition into `fixloop.sh checkverdict` is what makes F1 testable
# (design D1). Exit contract: 0 settled-pass | 8 pending | 9 settled-fail | 2 usage error.
#
# The fixtures are `gh pr checks` output verbatim in shape: tab-separated NAME/STATE/ELAPSED/URL.
# ================================================================================================

CHECKS_DIR=""

# run_checkverdict <tool-rc> <output-text> [<required-check>...] -> OUT / RC (default: `build`)
run_checkverdict() {
  local rc="$1" text="$2" f
  shift 2
  [ "$#" -gt 0 ] || set -- build
  if [ -z "$CHECKS_DIR" ]; then
    CHECKS_DIR="$(mktemp -d "${TMPDIR:-/tmp}/whim-checkverdict.XXXXXX")" || return 1
  fi
  f="$(mktemp "$CHECKS_DIR/out.XXXXXX")" || return 1
  printf '%s' "$text" > "$f"
  OUT="$("$REAL_FIXLOOP" checkverdict "$rc" "$f" "$@" 2>&1)"
  RC=$?
}

case_cleanup_keeps_check_removal_trailers() {
  local fx out rc
  fx="$(new_cleanup_fixture no drops-check "squashed")" || { fail "trailer fixture" "could not build cleanup fixture"; return; }
  out="$(cd "$fx" && ./scripts/git-cleanup-check.sh 2>&1)"; rc=$?
  assert_rc_is        "a squash that dropped a Check-removal trailer fails, tree identical or not" 6 "$rc" "$out"
  assert_contains     "the failure names the trailer"  "$out" "lost a Check-removal trailer"
  assert_contains     "and the file"                   "$out" "checks/test/a.suite.ts"
  assert_not_contains "and prints no pass"             "$out" "CLEANUP GATE PASS"

  fx="$(new_cleanup_fixture no drops-check "$(printf 'squashed\n\nCheck-removal: two is covered by one')")" || { fail "trailer fixture" "could not build cleanup fixture"; return; }
  out="$(cd "$fx" && ./scripts/git-cleanup-check.sh 2>&1)"; rc=$?
  assert_rc_zero  "a squash that carried the trailer over passes" "$rc" "$out"
  assert_contains "with the cleanup verdict"                      "$out" "CLEANUP GATE PASS"

  # Without node the ratchet cannot run: that is a failure too, never a pass.
  rm "$fx/node_modules"
  out="$(cd "$fx" && ./scripts/git-cleanup-check.sh 2>&1)"; rc=$?
  assert_rc_nonzero   "a ratchet that cannot run fails the cleanup" "$rc" "$out"
  assert_not_contains "and prints no pass either"                   "$out" "CLEANUP GATE PASS"
}

case_poll_absent_verdict_is_pending() {
  # The defect in its exact shape: the tool exits 0 and reports no verdict at all.
  run_checkverdict 0 "no checks reported on the 'integration/run' branch"$'\n'
  assert_rc_is "no-checks-reported classifies as PENDING" 8 "$RC" "$OUT"
  assert_not_contains "no-checks-reported never reports a pass" "$OUT" "SETTLED PASS"

  # Absence in its other shape: no output whatsoever, exit 0.
  run_checkverdict 0 ""
  assert_rc_is "empty check output classifies as PENDING" 8 "$RC" "$OUT"
  assert_not_contains "empty check output never reports a pass" "$OUT" "SETTLED PASS"
}

case_poll_every_check_reported() {
  # The POSITIVE case. This is the negative control for the whole group: without it, a predicate
  # that returned 8 unconditionally would satisfy every other assertion here.
  run_checkverdict 0 "$(printf 'build\tpass\t1m2s\thttps://x/1\nlint\tpass\t31s\thttps://x/2\n')"
  assert_rc_is "every check passing classifies as SETTLED PASS" 0 "$RC" "$OUT"
  assert_contains "the settled pass is stated, not inferred" "$OUT" "SETTLED PASS"

  # `skipping` is a terminal non-failure verdict — it settles, it does not block.
  run_checkverdict 0 "$(printf 'build\tpass\t1m2s\thttps://x/1\ndocs\tskipping\t0\thttps://x/3\n')"
  assert_rc_is "a skipped check nobody requires still settles" 0 "$RC" "$OUT"

  run_checkverdict 0 "$(printf 'SonarCloud Code Analysis\tpass\t40s\thttps://x/1\nquality-gate\tpass\t3m\thttps://x/2\n')" "SonarCloud Code Analysis" quality-gate
  assert_rc_is "several required checks, one with spaces in its name, settle" 0 "$RC" "$OUT"
}

case_poll_required_check_must_pass() {
  # A draft PR: the CI jobs report "skipping" at once under GitHub's unevaluated name expression,
  # before SonarCloud registers. Nothing failed and nothing is pending, yet nothing was checked.
  local draft="github.event.pull_request.draft && 'quality-gate (not run on a draft)' || 'quality-gate'"
  run_checkverdict 0 "$(printf '%s\tskipping\t0\thttps://x/1\n' "$draft")" "SonarCloud Code Analysis"
  assert_rc_is "a draft with only skipped jobs is PENDING" 8 "$RC" "$OUT"
  assert_contains "the check still awaited is named" "$OUT" "SonarCloud Code Analysis"

  # Just after the ready flip: SonarCloud's pass stands, the CI run has not registered.
  run_checkverdict 0 "$(printf '%s\tskipping\t0\thttps://x/1\nSonarCloud Code Analysis\tpass\t40s\thttps://x/2\n' "$draft")" "SonarCloud Code Analysis" quality-gate
  assert_rc_is "a required check that has not reported is PENDING" 8 "$RC" "$OUT"

  run_checkverdict 0 "$(printf 'quality-gate\tskipping\t0\thttps://x/1\n')" quality-gate
  assert_rc_is "a required check that was skipped is PENDING" 8 "$RC" "$OUT"

  # Names match whole: another check's longer name does not stand in for the required one.
  run_checkverdict 0 "$(printf 'quality-gate-extra\tpass\t1s\thttps://x/1\n')" quality-gate
  assert_rc_is "a longer check name does not satisfy a required one" 8 "$RC" "$OUT"

  OUT="$("$REAL_FIXLOOP" checkverdict 0 /dev/null 2>&1)"; RC=$?
  assert_rc_is "naming no required check is a usage error" 1 "$RC" "$OUT"
}

case_poll_partial_is_pending() {
  # A mix of reported and unreported is the case the old predicate got right only by accident:
  # it saw the literal word "pending" and kept waiting. Locked so the rewrite cannot lose it.
  run_checkverdict 8 "$(printf 'build\tpass\t1m2s\thttps://x/1\nlint\tpending\t0\thttps://x/2\n')"
  assert_rc_is "a pending check keeps the poll waiting" 8 "$RC" "$OUT"
  assert_not_contains "a partial result never reports a pass" "$OUT" "SETTLED PASS"
}

case_poll_failure_is_settled_fail() {
  # Settled, but NOT passing — the poll must stop and route to the Sonar/fix round, never flip ready.
  run_checkverdict 1 "$(printf 'build\tfail\t1m2s\thttps://x/1\nlint\tpass\t31s\thttps://x/2\n')"
  assert_rc_is "a failing check classifies as SETTLED FAIL" 9 "$RC" "$OUT"
  assert_not_contains "a failing check never reports a pass" "$OUT" "SETTLED PASS"
}

case_poll_unknown_state_is_pending() {
  # Fail-safe: a state token this predicate does not recognise (a new gh verdict, a format change)
  # must never be silently counted as success. It is the same absent-is-not-success rule applied to
  # a value we cannot interpret, and it is what keeps the classifier from rotting into a green.
  run_checkverdict 0 "$(printf 'build\tsome-new-state\t1m2s\thttps://x/1\n')"
  assert_rc_is "an unrecognised state classifies as PENDING" 8 "$RC" "$OUT"
  assert_not_contains "an unrecognised state never reports a pass" "$OUT" "SETTLED PASS"
  assert_contains "an unrecognised state is named, not swallowed" "$OUT" "some-new-state"
}

# ================================================================================================
# Case 9 — `park` accepts the branch kinds the runbook tells operators to park.
#
# The runbook instructs `scripts/fixloop.sh park` on a run's staging branch (apply.md step 12c's
# timeout path, and the standing terminal-wall rule), and the command refused `integration/*` — so
# the one real staging park had to be hand-rolled, reproducing this command's own note format by
# eye (openspec: harden-closure-lane, finding F3).
#
# Widening an accepted-input set is exactly the change that silently becomes "accept anything", so
# the refusal case is asserted alongside, and it asserts that NO note is written on refusal — a
# rename that half-happened would otherwise leave a run in a state neither branch name describes.
# ================================================================================================

# new_park_fixture <main-advanced: yes|no> -> path
# Topology: main -> (branch point) -> integration/run. With `yes`, main gains a further commit so
# it is no longer an ancestor — the condition that made step 12f fail on the real parked run.
new_park_fixture() {
  local advanced="$1" fx
  fx="$(mktemp -d "${TMPDIR:-/tmp}/whim-park.XXXXXX")" || return 1

  fgit init -q -b main "$fx" >/dev/null 2>&1 || return 1
  mkdir -p "$fx/scripts"
  cp "$REAL_FIXLOOP" "$fx/scripts/fixloop.sh"; chmod +x "$fx/scripts/fixloop.sh"
  echo v1 > "$fx/a.txt"
  fgit -C "$fx" add -A >/dev/null 2>&1
  fgit -C "$fx" commit -qm "base" >/dev/null 2>&1 || return 1

  fgit -C "$fx" switch -q -c integration/run >/dev/null 2>&1 || return 1
  echo v2 > "$fx/a.txt"
  fgit -C "$fx" add -A >/dev/null 2>&1
  fgit -C "$fx" commit -qm "run work" >/dev/null 2>&1 || return 1

  if [ "$advanced" = yes ]; then
    fgit -C "$fx" switch -q main >/dev/null 2>&1 || return 1
    echo v3 > "$fx/b.txt"
    fgit -C "$fx" add -A >/dev/null 2>&1
    fgit -C "$fx" commit -qm "main moved on" >/dev/null 2>&1 || return 1
    fgit -C "$fx" switch -q integration/run >/dev/null 2>&1 || return 1
  fi

  printf '%s' "$fx"
}

case_park_accepts_staging_branch() {
  local fx out rc note
  fx="$(new_park_fixture no)" || { fail "case 9 fixture" "could not build park fixture"; return; }

  out="$(cd "$fx" && ./scripts/fixloop.sh park integration/run "closure poll reached no verdict" 2>&1)"
  rc=$?
  assert_rc_is "parking a staging branch succeeds" 0 "$rc" "$out"
  assert_contains "the park is reported" "$out" "PARKED integration/run -> wip/run"

  if fgit -C "$fx" rev-parse --verify -q wip/run >/dev/null; then
    pass "the staging branch is renamed under wip/*"
  else
    fail "the staging branch is renamed under wip/*" "$out"
  fi

  note="$fx/.claude/fixloop/wip-run.md"
  if [ -r "$note" ]; then
    pass "a reason note is written"
  else
    fail "a reason note is written" "no note at $note"
    return
  fi
  note="$(cat "$note")"
  assert_contains "the note records the reason" "$note" "closure poll reached no verdict"
  assert_contains "the note resumes in the run's worktree" "$note" "scripts/worktree.sh create run --branch wip/run"
  assert_contains "the note names the integration-branch export" "$note" "FIXLOOP_INTEGRATION_BRANCH=wip/run"
}

case_park_staging_records_base_divergence() {
  # The fact that makes a parked staging run resumable, and the one the hand-rolled park had to
  # work out by hand. Asserted in BOTH directions so the note reports what is true, not a warning
  # stapled on unconditionally.
  local fx out note
  fx="$(new_park_fixture yes)" || { fail "case 9b fixture" "could not build park fixture"; return; }
  out="$(cd "$fx" && ./scripts/fixloop.sh park integration/run "parked with the base advanced" 2>&1)"
  note="$(cat "$fx/.claude/fixloop/wip-run.md" 2>/dev/null)"
  assert_contains "a diverged base is reported as NOT an ancestor" "$note" "is NOT an ancestor"

  fx="$(new_park_fixture no)" || { fail "case 9c fixture" "could not build park fixture"; return; }
  out="$(cd "$fx" && ./scripts/fixloop.sh park integration/run "parked with the base still behind" 2>&1)"
  note="$(cat "$fx/.claude/fixloop/wip-run.md" 2>/dev/null)"
  assert_contains "an undiverged base is reported as still an ancestor" "$note" "IS still an ancestor"
  assert_not_contains "no divergence warning when the base has not diverged" "$note" "WILL FAIL"
}

case_park_still_refuses_unknown_branch_kind() {
  # The negative control for 2.2. Without it, widening the accepted set could become "accept
  # anything" and no assertion here would notice.
  local fx out rc
  fx="$(new_park_fixture no)" || { fail "case 9d fixture" "could not build park fixture"; return; }
  fgit -C "$fx" branch scratch/thing integration/run >/dev/null 2>&1

  out="$(cd "$fx" && ./scripts/fixloop.sh park scratch/thing "should be refused" 2>&1)"
  rc=$?
  assert_rc_nonzero "parking an unrecognised branch kind is refused" "$rc" "$out"
  assert_contains "the refusal names the accepted kinds" "$out" "fix/*, chain/* or integration/*"
  if fgit -C "$fx" rev-parse --verify -q scratch/thing >/dev/null; then
    pass "a refused park leaves the branch untouched"
  else
    fail "a refused park leaves the branch untouched" "scratch/thing no longer exists"
  fi
  if [ -e "$fx/.claude/fixloop/wip-thing.md" ]; then
    fail "a refused park writes no note" "a note was written for a refused park"
  else
    pass "a refused park writes no note"
  fi

  # A branch kind that IS accepted but does not exist must also fail cleanly rather than half-park.
  # (The "fix/* still parks successfully" regression guard is case_park_fix_branch_unchanged below.)
  out="$(cd "$fx" && ./scripts/fixloop.sh park fix/thing "nope" 2>&1)"
  assert_rc_nonzero "parking a nonexistent fix branch fails cleanly" "$?" "$out"
}

case_park_fix_branch_unchanged() {
  local fx out rc note
  fx="$(new_park_fixture no)" || { fail "case 9e fixture" "could not build park fixture"; return; }
  fgit -C "$fx" branch fix/thing integration/run >/dev/null 2>&1

  out="$(cd "$fx" && ./scripts/fixloop.sh park fix/thing "still works" 2>&1)"
  rc=$?
  assert_rc_is "parking a fix branch still succeeds" 0 "$rc" "$out"
  note="$(cat "$fx/.claude/fixloop/wip-thing.md" 2>/dev/null)"
  assert_contains "a fix park still gets the worktree resume line" "$note" "scripts/worktree.sh create thing --branch wip/thing"
  assert_not_contains "a fix park gets no staging-closure section" "$note" "runbook step 12"
}

# ================================================================================================
# Cases 10-14 — every worktree gets its OWN node_modules (scripts/worktree.sh).
#
# node_modules is gitignored, so a plain `git worktree add` has none. Node then walks up to the
# primary tree's, where the relative workspace link node_modules/@whim/contract -> ../../contract
# resolves to the PRIMARY tree's contract/: a chain's tests run the primary tree's code. A
# symlinked node_modules does the same through realpath and also routes build writes into the
# primary tree. These cases pin the three claims the fix makes — a created worktree resolves
# @whim/* inside itself, a symlinked node_modules is refused rather than written through, and a
# red-check verdict describes the branch rather than whatever the primary tree has checked out —
# each beside a control that reproduces the defect, so no assertion can pass vacuously.
#
# The fixture is a repo holding VERBATIM COPIES of the real scripts/worktree.sh, fixloop.sh and
# gate.sh, one workspace package @whim/contract (answer 41 on `base`, 42 on `fix`), and an
# npm-shaped node_modules: the relative @whim link, a plain package and a .bin link.
# ================================================================================================

# resolve_from <dir> — the realpath @whim/contract resolves to, the way a suite in <dir> sees it.
resolve_from() {
  local dir="$1"
  (cd "$dir" && node -e 'console.log(require("fs").realpathSync(require.resolve("@whim/contract")))' 2>&1)
  return 0
}

new_nm_fixture() {
  local fx
  fx="$(mktemp -d "${TMPDIR:-/tmp}/whim-worktree.XXXXXX")" || return 1
  fx="$(cd "$fx" && pwd -P)" || return 1   # macOS: /var -> /private/var; realpaths must agree

  fgit init -q -b base "$fx" >/dev/null 2>&1 || return 1
  mkdir -p "$fx/scripts" "$fx/contract" || return 1
  cp "$REAL_WORKTREE" "$fx/scripts/worktree.sh" && cp "$REAL_FIXLOOP" "$fx/scripts/fixloop.sh" \
    && cp "$REAL_GATE" "$fx/scripts/gate.sh" || return 1
  chmod +x "$fx/scripts/"*.sh
  printf 'node_modules/\n.claude/worktrees/\nBUILD-RAN\n' > "$fx/.gitignore"
  cat > "$fx/package.json" <<'JSON'
{ "name": "fx", "private": true, "workspaces": ["contract"],
  "scripts": { "build": "node -e \"require('fs').writeFileSync('BUILD-RAN', '')\"" } }
JSON
  echo '{ "lockfileVersion": 3, "fixture": true }' > "$fx/package-lock.json"
  echo '{ "name": "@whim/contract", "main": "index.js" }' > "$fx/contract/package.json"
  echo 'module.exports = { answer: 41 };' > "$fx/contract/index.js"
  echo 'process.exit(require("@whim/contract").answer === 42 ? 0 : 1);' > "$fx/test.js"
  fgit -C "$fx" add -A >/dev/null 2>&1
  fgit -C "$fx" commit -qm "base" >/dev/null 2>&1 || return 1
  fgit -C "$fx" switch -q -c fix >/dev/null 2>&1 || return 1
  echo 'module.exports = { answer: 42 };' > "$fx/contract/index.js"
  fgit -C "$fx" commit -qam "fix" >/dev/null 2>&1 || return 1
  fgit -C "$fx" switch -q base >/dev/null 2>&1 || return 1

  # The primary tree's install, shaped like npm's: relative workspace link, a package, a .bin link,
  # and the install stamp npm writes after the lockfile (node_modules/.package-lock.json), so the
  # install is current with the checked-out lockfile.
  mkdir -p "$fx/node_modules/@whim" "$fx/node_modules/leftpad" "$fx/node_modules/.bin" || return 1
  ln -s ../../contract "$fx/node_modules/@whim/contract"
  echo 'module.exports = 1;' > "$fx/node_modules/leftpad/index.js"
  ln -s ../leftpad/index.js "$fx/node_modules/.bin/leftpad"
  echo '{ "lockfileVersion": 3, "fixture": true }' > "$fx/node_modules/.package-lock.json"
  printf '%s' "$fx"
  return 0
}

# run_worktree <fixture> <args...> — the fixture's worktree.sh, output and status passed through.
run_worktree() {
  local fx="$1"
  shift
  (cd "$fx" && WHIM_WORKTREES="$(worktrees_of "$fx")" WHIM_WORKTREE_COPY="$NM_COPY" ./scripts/worktree.sh "$@" 2>&1)
}

# The defect of #284: a package the checkout does not have, found in the primary tree's install.
case_no_phantom_dependency() {
  local fx out rc
  fx="$(new_nm_fixture)" || { fail "phantom fixture" "could not build node_modules fixture"; return; }
  fgit -C "$fx" worktree add -q --detach "$fx/.claude/worktrees/nested" base >/dev/null 2>&1 \
    || { fail "phantom fixture" "worktree add failed"; return; }
  out="$(run_worktree "$fx" provision "$fx/.claude/worktrees/nested")" || { fail "phantom fixture" "$out"; return; }
  out="$(run_worktree "$fx" create clean base)"; rc=$?
  assert_rc_zero "a worktree outside the checkout is created" "$rc" "$out"
  # Installed in the primary tree only, after both worktrees got their clone.
  mkdir "$fx/node_modules/phantom" && echo 'module.exports = 1;' > "$fx/node_modules/phantom/index.js"

  if (cd "$fx/.claude/worktrees/nested" && node -e 'require("phantom")') >/dev/null 2>&1; then
    pass "control: a nested worktree resolves a package only the primary tree has"
  else
    fail "control: a nested worktree resolves a package only the primary tree has" "the fixture no longer reproduces the defect"
  fi
  out="$(cd "$(worktrees_of "$fx")/clean" && node -e 'require("phantom")' 2>&1)"; rc=$?
  assert_rc_nonzero "a created worktree does not resolve it" "$rc" "$out"
  assert_contains   "because the module is not found"        "$out" "Cannot find module 'phantom'"

  out="$(run_worktree "$fx" check "$fx/.claude/worktrees/nested")"; rc=$?
  assert_rc_zero  "a nested worktree that already exists still passes check" "$rc" "$out"
  assert_contains "which says it is nested"                                  "$out" "nested under $fx"

  # A home that would bring the defect back is refused before anything is created.
  out="$(cd "$fx" && WHIM_WORKTREES="$fx/.claude/worktrees" WHIM_WORKTREE_COPY="$NM_COPY" ./scripts/worktree.sh create back base 2>&1)"; rc=$?
  assert_rc_nonzero "create refuses a home with a node_modules above it" "$rc" "$out"
  assert_contains   "and names it"                                       "$out" "$fx/node_modules is above"
  if [[ -e "$fx/.claude/worktrees/back" ]]; then fail "a refused create leaves nothing" "it exists"; else pass "a refused create leaves nothing"; fi
}

case_worktree_remove() {
  local fx wt nested out rc
  fx="$(new_nm_fixture)" || { fail "remove fixture" "could not build node_modules fixture"; return; }
  wt="$(worktrees_of "$fx")/work"
  out="$(run_worktree "$fx" create work --branch fix)" || { fail "remove fixture" "$out"; return; }
  if [ "$(fgit -C "$wt" symbolic-ref --short HEAD)" = fix ]; then pass "create checks an existing branch out"; else fail "create checks an existing branch out" "$out"; fi
  assert_contains "path finds a worktree by its id" "$(run_worktree "$fx" path work)" "$wt"

  : > "$wt/.gitkeep"; echo notes > "$wt/notes.txt"
  out="$(run_worktree "$fx" remove work)"; rc=$?
  assert_rc_nonzero "remove refuses a worktree with uncommitted work" "$rc" "$out"
  assert_contains   "and names it"                                    "$out" "notes.txt"
  if [[ -e "$wt/notes.txt" ]]; then pass "a refused remove deletes nothing"; else fail "a refused remove deletes nothing" "notes.txt is gone"; fi
  rm "$wt/notes.txt"
  out="$(run_worktree "$fx" remove work)"; rc=$?
  assert_rc_zero "remove takes a clean worktree, .gitkeep and node_modules included" "$rc" "$out"
  if [[ -e "$wt" ]]; then fail "the directory is gone" "$(ls -A "$wt")"; else pass "the directory is gone"; fi

  # An older worktree under .claude/worktrees is found by the same id.
  nested="$fx/.claude/worktrees/older"
  fgit -C "$fx" worktree add -q --detach "$nested" base >/dev/null 2>&1
  out="$(run_worktree "$fx" remove older)"; rc=$?
  assert_rc_zero "remove takes an older, nested worktree" "$rc" "$out"

  # Commits on a detached HEAD belong to no branch: the worktree is the only thing that keeps them.
  out="$(run_worktree "$fx" create loose base)" || { fail "remove fixture" "$out"; return; }
  wt="$(worktrees_of "$fx")/loose"
  fgit -C "$wt" commit -q --allow-empty -m "only here"
  out="$(run_worktree "$fx" remove loose)"; rc=$?
  assert_rc_nonzero "remove refuses commits on a detached HEAD that no ref holds" "$rc" "$out"
  assert_contains   "and names them"                                              "$out" "only here"
  if [[ -d "$wt" ]]; then pass "the refused worktree is still there"; else fail "the refused worktree is still there" "it is gone"; fi
  fgit -C "$wt" branch kept
  out="$(run_worktree "$fx" remove loose)"; rc=$?
  assert_rc_zero "remove takes it once a branch holds them" "$rc" "$out"
  out="$(run_worktree "$fx" create forced base)" || { fail "remove fixture" "$out"; return; }
  fgit -C "$(worktrees_of "$fx")/forced" commit -q --allow-empty -m "given up"
  out="$(run_worktree "$fx" remove forced --force)"; rc=$?
  assert_rc_zero "remove --force discards them" "$rc" "$out"

  # Only a registered worktree in one of the two homes can be named, so no path can be smuggled in.
  mkdir -p "$(worktrees_of "$fx")/just-a-dir"
  for id in just-a-dir ../work .. "" "$fx"; do
    out="$(run_worktree "$fx" remove "$id" --force)"; rc=$?
    assert_rc_nonzero "remove refuses '${id##*/}'" "$rc" "$out"
  done
  if [[ -d "$(worktrees_of "$fx")/just-a-dir" && -d "$fx/contract" ]]; then pass "refused ids delete nothing"; else fail "refused ids delete nothing" "a directory is gone"; fi
}

case_worktree_create_resolves_inside() {
  local fx wt out rc real
  fx="$(new_nm_fixture)" || { fail "case 10 fixture" "could not build node_modules fixture"; return; }

  # Control: the old way. A plain worktree resolves @whim/contract to the PRIMARY tree's copy.
  fgit -C "$fx" worktree add -q --detach "$fx/.claude/worktrees/plain" base >/dev/null 2>&1 \
    || { fail "case 10 fixture" "plain worktree add failed"; return; }
  real="$(resolve_from "$fx/.claude/worktrees/plain")"
  if [[ "$real" = "$fx/contract/index.js" ]]; then
    pass "control: a plain worktree resolves @whim/contract to the primary tree"
  else
    fail "control: a plain worktree resolves @whim/contract to the primary tree" \
      "resolved to '$real' — the fixture no longer reproduces the defect, so case 10 proves nothing"
  fi

  out="$(run_worktree "$fx" create wt1 base)"; rc=$?
  wt="$(worktrees_of "$fx")/wt1"
  assert_rc_zero  "create provisions a worktree"                 "$rc"  "$out"
  assert_contains "create puts it outside the primary checkout"  "$out" "worktree ready: $wt"
  assert_contains "create reports the BASE it pinned"            "$out" "BASE $(fgit -C "$fx" rev-parse base)"
  real="$(resolve_from "$wt")"
  if [[ "$real" = "$wt/contract/index.js" ]]; then
    pass "a created worktree resolves @whim/contract to its OWN contract/"
  else
    fail "a created worktree resolves @whim/contract to its OWN contract/" "resolved to '$real'"
  fi
  if [[ -d "$wt/node_modules" ]] && [[ ! -L "$wt/node_modules" ]]; then
    pass "a created worktree's node_modules is a real directory"
  else
    fail "a created worktree's node_modules is a real directory" "$(ls -ld "$wt/node_modules" 2>&1)"
  fi
  : > "$wt/node_modules/leftpad/written-in-worktree"
  if [[ -e "$fx/node_modules/leftpad/written-in-worktree" ]]; then
    fail "a write into the worktree's node_modules stays in the worktree" "it appeared in the primary tree"
  else
    pass "a write into the worktree's node_modules stays in the worktree"
  fi
  if [[ -e "$wt/BUILD-RAN" ]]; then pass "create builds the worktree"; else fail "create builds the worktree" "$out"; fi

  out="$(cd "$fx" && ./scripts/worktree.sh check "$wt" 2>&1)"; rc=$?
  assert_rc_zero "check accepts a created worktree" "$rc" "$out"

  if [[ "$NM_COPY" = full ]]; then
    out="$(cd "$fx" && WHIM_WORKTREES="$(worktrees_of "$fx")" ./scripts/worktree.sh create wt2 base 2>&1)"; rc=$?
    assert_rc_nonzero "without copy-on-write, create refuses instead of silently copying" "$rc" "$out"
    assert_contains   "the refusal names the explicit full-copy opt-in" "$out" "WHIM_WORKTREE_COPY=full"
  fi
  return 0
}

case_symlinked_node_modules_refused() {
  local fx wt out rc
  fx="$(new_nm_fixture)" || { fail "case 11 fixture" "could not build node_modules fixture"; return; }
  wt="$fx/.claude/worktrees/linked"
  fgit -C "$fx" worktree add -q --detach "$wt" base >/dev/null 2>&1 \
    || { fail "case 11 fixture" "worktree add failed"; return; }
  ln -s "$fx/node_modules" "$wt/node_modules"

  out="$(cd "$fx" && WHIM_WORKTREE_COPY="$NM_COPY" ./scripts/worktree.sh provision "$wt" 2>&1)"; rc=$?
  assert_rc_nonzero "provision refuses a symlinked node_modules" "$rc" "$out"
  assert_contains   "the refusal says it is a symlink"           "$out" "is a symlink"
  assert_contains   "the refusal says how to remove only the link" "$out" "no trailing slash"
  # The danger being refused: copying through the link would write into the PRIMARY tree.
  if [[ -e "$fx/node_modules/node_modules" ]] || [[ ! -L "$wt/node_modules" ]]; then
    fail "a refused provision writes nothing through the link" "$(ls -la "$fx/node_modules" "$wt" 2>&1)"
  else
    pass "a refused provision writes nothing through the link"
  fi

  out="$(cd "$fx" && ./scripts/worktree.sh check "$wt" 2>&1)"; rc=$?
  assert_rc_nonzero "check rejects a symlinked node_modules" "$rc" "$out"
  assert_contains   "check names the symlink"                "$out" "is a symlink to $fx/node_modules"
  return 0
}

case_check_rejects_unowned_node_modules() {
  local fx wt out rc e
  fx="$(new_nm_fixture)" || { fail "case 12 fixture" "could not build node_modules fixture"; return; }

  # A worktree with no node_modules: everything would resolve from the primary tree's.
  wt="$fx/.claude/worktrees/bare"
  fgit -C "$fx" worktree add -q --detach "$wt" base >/dev/null 2>&1 \
    || { fail "case 12 fixture" "worktree add failed"; return; }
  out="$(cd "$fx" && ./scripts/worktree.sh check "$wt" 2>&1)"; rc=$?
  assert_rc_nonzero "check rejects a worktree with no node_modules" "$rc" "$out"
  assert_contains   "check says node_modules is missing"           "$out" "does not exist"

  # A per-entry symlink tree (a real directory whose entries link into the primary tree) resolves
  # and writes exactly like a whole-folder link.
  mkdir -p "$wt/node_modules/@whim"
  ln -s ../../contract "$wt/node_modules/@whim/contract"
  for e in leftpad .bin; do ln -s "$fx/node_modules/$e" "$wt/node_modules/$e"; done
  out="$(cd "$fx" && ./scripts/worktree.sh check "$wt" 2>&1)"; rc=$?
  assert_rc_nonzero "check rejects a per-entry symlink tree" "$rc" "$out"
  assert_contains   "check names the escaping entry"         "$out" "node_modules/leftpad -> $fx/node_modules/leftpad"

  # A workspace link pointing at the primary tree's workspace, the hand-made-symlink mistake.
  rm -f "$wt/node_modules/leftpad" "$wt/node_modules/.bin" "$wt/node_modules/@whim/contract"
  ln -s "$fx/contract" "$wt/node_modules/@whim/contract"
  out="$(cd "$fx" && ./scripts/worktree.sh check "$wt" 2>&1)"; rc=$?
  assert_rc_nonzero "check rejects a workspace link into another checkout" "$rc" "$out"
  assert_contains   "check names the workspace that escapes" "$out" "@whim/contract resolves to $fx/contract"

  # Negative control: the primary tree's own install passes.
  out="$(cd "$fx" && ./scripts/worktree.sh check "$fx" 2>&1)"; rc=$?
  assert_rc_zero  "check accepts the primary tree's own node_modules" "$rc" "$out"
  assert_contains "check reports the workspace links it verified"      "$out" "1 workspace link(s) resolve inside it"
  return 0
}

case_gate_refuses_unowned_node_modules() {
  local fx wt out rc
  fx="$(new_nm_fixture)" || { fail "case 13 fixture" "could not build node_modules fixture"; return; }
  wt="$fx/.claude/worktrees/ungated"
  fgit -C "$fx" worktree add -q --detach "$wt" base >/dev/null 2>&1 \
    || { fail "case 13 fixture" "worktree add failed"; return; }
  out="$(cd "$wt" && ./scripts/gate.sh 2>&1)"; rc=$?
  assert_rc_is      "gate.sh refuses (exit 2) in a worktree without its own node_modules" 2 "$rc" "$out"
  assert_contains   "the gate names the node_modules cause"          "$out" "node_modules is not its own"
  assert_not_contains "the gate stops before running any check"     "$out" "== build"
  return 0
}

case_redcheck_ignores_primary_tree_checkout() {
  local fx out rc
  fx="$(new_nm_fixture)" || { fail "case 14 fixture" "could not build node_modules fixture"; return; }
  # The primary tree already HAS the fix checked out (a re-run after a merge, a later tip). The
  # test is not vacuous: with contract/index.js reverted it must fail, so the verdict is RED. A
  # red-check whose test resolves @whim/contract from the primary tree sees 42 and says GREEN.
  fgit -C "$fx" switch -q fix >/dev/null 2>&1 || { fail "case 14 fixture" "switch failed"; return; }
  out="$(cd "$fx" && FIXLOOP_INTEGRATION_BRANCH=base WHIM_WORKTREES="$(worktrees_of "$fx")" WHIM_WORKTREE_COPY="$NM_COPY" \
    ./scripts/fixloop.sh redcheck fix node test.js -- contract/index.js 2>&1)"; rc=$?
  assert_rc_is    "redcheck judges the branch, not the primary tree's checkout (RED)" 0 "$rc" "$out"
  assert_contains "redcheck reports RED"                        "$out" "RED"
  assert_not_contains "redcheck does not call a real test vacuous" "$out" "GREEN"
  local wtlist
  wtlist="$(fgit -C "$fx" worktree list)"
  if [[ $wtlist == *redcheck-* ]]; then
    fail "redcheck removes its worktree" "$wtlist"
  else
    pass "redcheck removes its worktree"
  fi
  return 0
}

# stale on a large file: the evidence line sits near the top of a file far bigger than a pipe
# buffer. `git show | grep -q` under `pipefail` lost the race: grep -q exits on its first match, git
# show takes SIGPIPE writing the rest, and the pipeline reported a live finding as ALREADY FIXED
# (seen on src/host/launcher/LauncherRoot.tsx, ~200 KB, during fix-wbp-issues). The file here is
# ~1 MB so the writer is reliably still writing when grep exits.
case_stale_large_file_present() {
  local fx out rc
  fx="$(new_fixture)" || { fail "stale fixture could not be built" ""; return 0; }
  { echo "const needle = 'evidence line';"; for _ in $(seq 1 20000); do echo "// padding line to push the file far past a pipe buffer"; done; } > "$fx/free/big.ts"
  fgit -C "$fx" add -A >/dev/null 2>&1
  fgit -C "$fx" commit -qm "big file" >/dev/null 2>&1
  printf '%s\n' "## free/big.ts" "  const needle = 'evidence line';" > "$fx/ev.txt"
  out="$(cd "$fx" && ./scripts/fixloop.sh stale "$fx/ev.txt" 2>&1)"; rc=$?
  assert_rc_zero "stale finds an evidence line near the top of a large file" "$rc" "$out"
  assert_contains "stale reports the large-file finding live" "$out" "EVIDENCE PRESENT"
  printf '%s\n' "## free/big.ts" "const needle = 'not in the file';" > "$fx/ev.txt"
  out="$(cd "$fx" && ./scripts/fixloop.sh stale "$fx/ev.txt" 2>&1)"; rc=$?
  if [ "$rc" -eq 7 ]; then pass "stale still reports a line absent from a large file as missing (exit 7)"; else fail "stale on an absent line (expected exit 7, got $rc)" "$out"; fi
  return 0
}

case_incomplete_checkout
case_gates_the_committed_tip
case_unrelated_baseline
case_gate_worktree_removed
case_negative_control
case_gatefull_picks_the_gate
case_cleanup_target_in_worktree
case_cleanup_target_not_checked_out
case_cleanup_keeps_check_removal_trailers
case_poll_absent_verdict_is_pending
case_poll_every_check_reported
case_poll_required_check_must_pass
case_poll_partial_is_pending
case_poll_failure_is_settled_fail
case_poll_unknown_state_is_pending
case_park_accepts_staging_branch
case_park_staging_records_base_divergence
case_park_still_refuses_unknown_branch_kind
case_park_fix_branch_unchanged
case_no_phantom_dependency
case_worktree_remove
case_worktree_create_resolves_inside
case_symlinked_node_modules_refused
case_check_rejects_unowned_node_modules
case_gate_refuses_unowned_node_modules
case_redcheck_ignores_primary_tree_checkout
case_stale_large_file_present

printf '\n'
if [ "$FAILURES" -gt 0 ]; then
  printf 'fixloop preflight: %d passed, %d FAILED\n' "$PASSED" "$FAILURES" >&2
  exit 1
fi
printf 'fixloop preflight: %d passed\n' "$PASSED"
exit 0
