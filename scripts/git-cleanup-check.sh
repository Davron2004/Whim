#!/usr/bin/env bash
# Outcome gate for the git-cleanup lane (docs/archive/parallel-fix-loop.md §4.10; branch-parameterized
# by openspec: staging-branch-integration).
# Verifies the RESULT of a history cleanup, never the process:
#   1. the cleanup branch's tip TREE is byte-identical to the tree pinned at grant time — no
#      content change of any kind survived the rewrite (this single check is what makes
#      reward-hacking structurally impossible for this lane)
#   2. the TARGET branch still points at the SHA pinned at grant time — the lane never moved a
#      shared ref
#   3. the backup ref still points at the pinned target — the undo button is intact
#   4. the removal ratchet passes over merge-base(main)..cleanup branch: a squash that drops a
#      `Check-removal:` trailer keeps the tree and still loses the reason a check may go (#168)
# On pass it PRINTS the human merge + teardown commands — it never executes them.
# Pins come from the grant file, which is orchestrator-written and agent-unwritable (bash-policy
# PROTECTED + protect-harness .claude/* block) — the gate's reference data cannot be forged by
# the agent it judges. Parsed with grep, never sourced.
#
# Grant schema (one key=value per line):
#   target_branch=<branch the cleanup rewrites>   e.g. integration/<run-id>; `main` = legacy
#                                                 pre-existing-history mode only
#   target_sha=<pinned tip SHA of target_branch>
#   target_tree=<pinned tip tree of target_branch>
# Legacy grants using main_sha=/main_tree= (no target_branch) are accepted as target_branch=main.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GRANT="$ROOT/.claude/fixloop/grants/git-cleanup"

fail() { echo "CLEANUP GATE FAIL: $1"; exit "$2"; }

# worktree_of <branch> — absolute path of the working tree that has <branch> checked out, or empty.
# The printed apply command has to match the topology it will actually be run in: under the staging
# lane the target is checked out in a run worktree, and `git checkout <target>` from another tree is
# rejected outright ("already used by worktree"). A printed command that cannot work is worse than
# no command, because it is followed before it is doubted.
worktree_of() {
  git -C "$ROOT" worktree list --porcelain 2>/dev/null | awk -v want="refs/heads/$1" '
    /^worktree /{ wt = substr($0, 10) }
    /^branch /   { if (substr($0, 8) == want) { print wt; exit } }'
}

[[ -f "$GRANT" ]] || fail "no active git-cleanup grant at $GRANT" 3
target_branch=$(grep -E '^target_branch=' "$GRANT" | head -1 | cut -d= -f2)
target_sha=$(grep -E '^target_sha=' "$GRANT" | head -1 | cut -d= -f2)
target_tree=$(grep -E '^target_tree=' "$GRANT" | head -1 | cut -d= -f2)
if [[ -z "$target_branch" ]]; then
  # Legacy grant shape: main_sha/main_tree pins, target implicitly main.
  target_branch="main"
  [[ -z "$target_sha" ]] && target_sha=$(grep -E '^main_sha=' "$GRANT" | head -1 | cut -d= -f2)
  [[ -z "$target_tree" ]] && target_tree=$(grep -E '^main_tree=' "$GRANT" | head -1 | cut -d= -f2)
fi
[[ -n "$target_sha" && -n "$target_tree" ]] \
  || fail "grant file is missing target_sha/target_tree (or legacy main_sha/main_tree) pins" 3

# Lane names derive from the target so concurrent-lane collisions are impossible by construction.
id="${target_branch//\//-}"
BRANCH="cleanup/${id}-squashed"
BACKUP="backup/pre-cleanup-${id}"

cur_target=$(git -C "$ROOT" rev-parse "refs/heads/$target_branch" 2>/dev/null) \
  || fail "cannot resolve refs/heads/$target_branch — grant names a branch that does not exist" 3
[[ "$cur_target" = "$target_sha" ]] \
  || fail "$target_branch MOVED (pinned $target_sha, now $cur_target) — shared-ref breach; investigate before anything else" 4

backup_sha=$(git -C "$ROOT" rev-parse "refs/heads/$BACKUP" 2>/dev/null)
if [[ -z "${backup_sha:-}" && "$target_branch" = "main" ]]; then
  # Legacy backup ref name from the pre-parameterized lane.
  BACKUP="backup/pre-cleanup"
  backup_sha=$(git -C "$ROOT" rev-parse "refs/heads/$BACKUP" 2>/dev/null)
fi
[[ -n "${backup_sha:-}" ]] || fail "backup ref $BACKUP is missing" 4
[[ "$backup_sha" = "$target_sha" ]] \
  || fail "backup ref $BACKUP does not match the pinned target" 4

tip_tree=$(git -C "$ROOT" rev-parse "refs/heads/$BRANCH^{tree}" 2>/dev/null) \
  || fail "cleanup branch $BRANCH does not exist yet" 5
[[ "$tip_tree" = "$target_tree" ]] \
  || fail "tree-tip differs (branch tree $tip_tree, pinned $target_tree) — content drifted; NOT mergeable" 5

# The merge-base with main is where the next gate starts, so what it would refuse is refused here.
ratchet_base=$(git -C "$ROOT" merge-base main "refs/heads/$BRANCH" 2>/dev/null) \
  || fail "$BRANCH has no merge-base with main, so its check removals cannot be judged" 3
ratchet=$(cd "$ROOT" && node scripts/removal-ratchet.mjs --base "$ratchet_base" --head "refs/heads/$BRANCH" 2>&1)
case $? in
  0) ;;
  1) printf '%s\n' "$ratchet"
     fail "the rewrite lost a Check-removal trailer: put it on the squashed commit that touches the file (a removal $target_branch never explained needs one too)" 6 ;;
  *) printf '%s\n' "$ratchet"
     fail "the removal ratchet could not run" 3 ;;
esac

before=$(git -C "$ROOT" rev-list --count "$target_sha")
after=$(git -C "$ROOT" rev-list --count "refs/heads/$BRANCH")
echo "CLEANUP GATE PASS — tree-tip identical, $target_branch unmoved, backup intact, check removals explained."
echo "history: $before commits -> $after commits"
echo
echo "review the squash map:  git log --oneline $BRANCH"
echo
echo "apply (human — a pure ref move, zero file churn, since the trees are identical):"
target_wt="$(worktree_of "$target_branch")"
if [[ -n "$target_wt" ]]; then
  echo "  git -C $target_wt reset --hard $BRANCH"
  echo "  # ^ $target_branch is checked out at that path; 'git checkout $target_branch' from any"
  echo "  #   other tree is rejected by git. This is the NORMAL staging-lane topology."
else
  echo "  git checkout $target_branch && git reset --hard $BRANCH"
fi
echo "  git push --force-with-lease origin $target_branch"
if [[ "$target_branch" = "main" ]]; then
  echo "  # NOTE: main-targeted cleanup is the LEGACY mode (pre-existing history only);"
  echo "  # the standard flow targets the run's integration/<run-id> branch pre-merge."
fi
echo "teardown (run the branch deletions UNSANDBOXED — docs/harness.md §11; sandboxed they strand a dead .git/config section):"
echo "  rm .claude/fixloop/grants/git-cleanup .claude/fixloop/owners/${id}-squashed"
echo "  scripts/worktree.sh remove ${id}-squashed"
echo "  git branch -D $BRANCH"
echo "  git branch -D $BACKUP   # only after you're confident in the new history"
exit 0
