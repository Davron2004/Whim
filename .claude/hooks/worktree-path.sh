# shellcheck shell=bash
# Sourced by the hooks whose policy is keyed on location. scripts/worktree.sh creates worktrees in
# ~/.cache/whim-worktrees (or $WHIM_WORKTREES), outside the primary checkout; their owner markers and
# grants stay in the primary checkout's .claude/fixloop. canonical_worktree_path rewrites a path inside
# such a worktree to <primary>/.claude/worktrees/<id>/..., the form the policies are written in, taking
# <primary> from the worktree's own .git file. Any other path is printed as it came, traversal included,
# so a policy that rejects a shape still sees it.
canonical_worktree_path() {
  local path="$1" home rest id main
  for home in "${WHIM_WORKTREES:-$HOME/.cache/whim-worktrees}" "$(cd "${WHIM_WORKTREES:-$HOME/.cache/whim-worktrees}" 2>/dev/null && pwd -P)"; do
    [[ -n "$home" && "$path" == "$home"/* ]] || continue
    rest="${path#"$home"/}"
    id="${rest%%/*}"
    [[ "$id" != .* && -f "$home/$id/.git" ]] || continue
    main="$(sed -n 's/^gitdir: \(\/.*\)\/\.git\/worktrees\/[^/]*$/\1/p' "$home/$id/.git")"
    if [[ -n "$main" ]]; then path="$main/.claude/worktrees/$rest"; break; fi
  done
  printf '%s' "$path"
  return 0
}
