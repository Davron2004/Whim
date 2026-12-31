#!/usr/bin/env bash
# worktree.sh — every Whim checkout other than the primary tree gets its OWN node_modules.
# The single place worktrees are created and provisioned (docs/harness.md §3, §11). The runbooks
# (.claude/commands/opsx/apply.md, .claude/commands/fix-loop.md) and `fixloop.sh redcheck` call it;
# `gate.sh` runs `check` before anything else.
#
#   scripts/worktree.sh create <id> [<base-ref>] [--branch <name>] [--no-build | --no-install]
#       `git worktree add` at ~/.cache/whim-worktrees/<id> (detached at <base-ref>, default HEAD, or
#       on a new branch <name>; an existing <name> with no <base-ref> is checked out), then
#       `provision` it. Prints the worktree path and its BASE SHA. --no-build stops before
#       `npm run build`; --no-install makes the bare checkout (nothing in it can run).
#   scripts/worktree.sh path <id>
#       Print where worktree <id> is, in the current home or in <primary>/.claude/worktrees.
#   scripts/worktree.sh remove <id> [--force]
#       `git worktree remove` it. Refuses while it holds uncommitted work (.gitkeep aside) or commits
#       on a detached HEAD that no branch or tag holds, unless --force.
#   scripts/worktree.sh provision <checkout>
#       Give an existing checkout (a linked worktree made some other way, a baseline or deploy
#       checkout) its own node_modules: clone the primary tree's, `npm ci` if this checkout's
#       package-lock.json differs, `check`, then `npm run build`.
#   scripts/worktree.sh check [<checkout>]           (default: the checkout this script is in)
#       Exit 0 iff <checkout>/node_modules is a real directory, every workspace package (@whim/*)
#       links to <checkout>'s own copy, and no top-level entry is a symlink out of <checkout>.
#
# WHY OUTSIDE THE PRIMARY CHECKOUT. Resolution walks up the parent directories. Under
# <primary>/.claude/worktrees/ a package missing from the worktree's own install resolved from the
# primary tree's instead, so gates passed on dependencies a clean checkout does not have (#284).
# `create` refuses a home with a node_modules anywhere above it. Older worktrees under
# .claude/worktrees/ keep working; `check` notes that they are nested.
#
# WHY THEIR OWN node_modules. It is gitignored, so a new worktree has none. In a nested one Node, tsc
# and esbuild then walk up to the primary tree's, where the relative workspace links (node_modules/@whim/contract ->
# ../../contract) resolve to the PRIMARY tree's contract/ and server/: a chain's tests run the
# primary tree's code instead of its own. Metro does not walk up at all ("Unable to resolve module
# @babel/runtime/..."). Symlinking node_modules, whole or per entry, is no fix: realpath
# resolution still lands in the primary tree, Metro's crawler does not follow the link, and
# codegen, Gradle and CMake write their output into the primary tree's node_modules.
# A copy-on-write clone is a real directory: the relative links resolve inside the checkout and
# every write lands in the clone. On APFS one clonefile(2) of the directory takes about a second
# for ~60k entries and costs no disk until something is written.
#
# Environment:
#   WHIM_MAIN           checkout whose node_modules is cloned (default: the primary working tree of
#                       this repository)
#   WHIM_WORKTREES      the directory worktrees are created in (default: ~/.cache/whim-worktrees)
#   WHIM_WORKTREE_COPY  set to "full" to allow a plain full copy where no copy-on-write clone is
#                       possible (Linux without reflinks, another volume). Slow and uses real disk.
#
# This file is human-edited only: gate.sh executes it, so it is in the gate's CONFIG_SET.
set -uo pipefail

SELF_DIR="$(cd "$(dirname "$0")" && pwd -P)" || exit 2

die() {
  local msg="$*"
  echo "worktree.sh: $msg" >&2
  exit 2
}

usage() {
  echo "usage: scripts/worktree.sh create <id> [<base-ref>] [--branch <name>] [--no-build | --no-install]" >&2
  echo "       scripts/worktree.sh path <id>" >&2
  echo "       scripts/worktree.sh remove <id> [--force]" >&2
  echo "       scripts/worktree.sh provision <checkout>" >&2
  echo "       scripts/worktree.sh check [<checkout>]" >&2
  exit 2
}

# physical <dir> — absolute path with symlinks resolved (macOS: /tmp -> /private/tmp).
physical() {
  local dir="$1"
  (cd "$dir" 2>/dev/null && pwd -P)
  return $?
}

# toplevel <dir> — physical top-level of the checkout containing <dir>, or nothing.
toplevel() {
  local dir="$1" top
  top="$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null)" || return 1
  physical "$top"
  return $?
}

# primary_of <checkout> — the primary working tree of <checkout>'s repository (the directory
# holding the common .git), or nothing for a bare/unusual layout.
primary_of() {
  local dir="$1" common
  common="$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  [[ "$(basename "$common")" == ".git" ]] || return 1
  physical "$(dirname "$common")"
  return $?
}

# source_checkout <checkout> — where node_modules is cloned from: $WHIM_MAIN, else the primary tree.
source_checkout() {
  local checkout="$1"
  if [[ -n "${WHIM_MAIN:-}" ]]; then
    physical "$WHIM_MAIN" || die "WHIM_MAIN=$WHIM_MAIN is not a directory"
    return 0
  fi
  primary_of "$checkout" || die "cannot find the primary working tree of $checkout; set WHIM_MAIN to the checkout whose node_modules to clone"
  return 0
}

# main_checkout — $WHIM_MAIN, else the primary tree of the repository this script is in.
main_checkout() {
  if [[ -n "${WHIM_MAIN:-}" ]]; then
    physical "$WHIM_MAIN" || die "WHIM_MAIN=$WHIM_MAIN is not a directory"
    return 0
  fi
  primary_of "$SELF_DIR" || die "cannot find the primary working tree; set WHIM_MAIN"
  return 0
}

# worktrees_home — the directory `create` puts worktrees in, created on first use.
worktrees_home() {
  local home="${WHIM_WORKTREES:-$HOME/.cache/whim-worktrees}"
  [[ "$home" == /* ]] || die "WHIM_WORKTREES=$home is not an absolute path"
  mkdir -p "$home" || die "cannot create $home"
  physical "$home"
  return $?
}

# node_modules_above <dir> — the nearest node_modules in a parent directory of <dir>, or nothing.
node_modules_above() {
  local dir="$1"
  while [[ "$dir" != / ]]; do
    dir="$(dirname "$dir")"
    if [[ -e "${dir%/}/node_modules" ]]; then echo "${dir%/}/node_modules"; return 0; fi
  done
  return 1
}

valid_id() {
  local id="$1"
  case "$id" in
    ''|*/*|.*|-*|*[[:space:]]*) die "invalid worktree id '$id' (one path segment, no leading dot or dash)" ;;
    *) ;;
  esac
  return 0
}

# locate <id> — the path of the registered worktree <id>, or nothing. Git's own list decides what is
# a worktree; only the two directories worktrees are created in count.
locate() {
  local id="$1" main home line
  main="$(main_checkout)" || exit 2
  home="$(worktrees_home)" || exit 2
  while IFS= read -r line; do
    case "$line" in
      "worktree $home/$id"|"worktree $main/.claude/worktrees/$id") echo "${line#worktree }"; return 0 ;;
      *) ;;
    esac
  done < <(git -C "$main" worktree list --porcelain)
  return 1
}

# nm_dirs <source> — the node_modules directories to provision, relative to the checkout root:
# the root one plus one per workspace that has its own (npm nests a workspace's conflicting deps).
nm_dirs() {
  local src="$1"
  echo node_modules
  node -e '
    const fs = require("fs"), path = require("path");
    const [src] = process.argv.slice(1);
    for (const ws of require(path.join(src, "package.json")).workspaces ?? []) {
      if (fs.existsSync(path.join(src, ws, "node_modules"))) console.log(path.join(ws, "node_modules"));
    }' "$src"
  return $?
}

# cow_clone <src> <dst> — copy-on-write clone of a directory tree. <dst> must not exist. Never
# silently falls back to a full copy; on failure nothing is left at <dst>.
cow_clone() {
  local src="$1" dst="$2" os
  if [[ "${WHIM_WORKTREE_COPY:-}" == full ]]; then
    cp -a "$src" "$dst" && return 0
    rm -rf "$dst"
    die "full copy of $src failed"
  fi
  os="$(uname -s)"
  case "$os" in
    Darwin)
      # One clonefile(2) on the directory clones the whole tree (~1 s for ~60k entries); per-file
      # `cp -Rc` is the fallback (~8 s). Both need source and destination on one APFS volume.
      if command -v python3 >/dev/null 2>&1 && python3 - "$src" "$dst" 2>/dev/null <<'PY2'
import ctypes, sys
libc = ctypes.CDLL('/usr/lib/libSystem.dylib', use_errno=True)
sys.exit(0 if libc.clonefile(sys.argv[1].encode(), sys.argv[2].encode(), ctypes.c_uint32(0)) == 0 else 1)
PY2
      then return 0; fi
      rm -rf "$dst"
      cp -Rc "$src" "$dst" 2>/dev/null && return 0
      rm -rf "$dst"
      die "cannot clone $src to $dst (not one APFS volume?). Set WHIM_WORKTREE_COPY=full to make a full copy instead (slow)." ;;
    Linux)
      # btrfs, XFS and bcachefs reflink. ext4 and overlayfs cannot: --reflink=always then fails
      # instead of quietly copying gigabytes.
      cp -a --reflink=always "$src" "$dst" 2>/dev/null && return 0
      rm -rf "$dst"
      die "no reflink support between $src and $dst ($(stat -f -c %T "$src" 2>/dev/null || echo unknown) filesystem). Set WHIM_WORKTREE_COPY=full to make a full copy instead (slow)." ;;
    *)
      die "unsupported OS $os; set WHIM_WORKTREE_COPY=full to make a full copy" ;;
  esac
  return 0
}

# check_tree <checkout> — the tripwire. Prints what is wrong; exit 0 only when node_modules is
# the checkout's own.
check_tree() {
  local checkout="$1"
  node - "$checkout" <<'JS'
const fs = require('fs');
const path = require('path');
const root = fs.realpathSync(process.argv[2]);
const nm = path.join(root, 'node_modules');
const inside = (p) => p === root || p.startsWith(root + path.sep);
const problems = [];

let st = null;
let symlinked = false;
try { st = fs.lstatSync(nm); } catch {
  problems.push(`${nm} does not exist: Node falls back to any node_modules above this checkout (under .claude/worktrees/ that is the primary tree's, @whim/* included) and Metro finds nothing`);
}
if (st && st.isSymbolicLink()) {
  let to = '(dangling)';
  try { to = fs.realpathSync(nm); } catch {}
  symlinked = true;
  problems.push(`${nm} is a symlink to ${to}: @whim/* and every build write resolve there, and Metro cannot see through it`);
} else if (st && !st.isDirectory()) {
  problems.push(`${nm} is not a directory`);
} else if (st) {
  // Each workspace package must link to THIS checkout's copy of the workspace.
  let workspaces = [];
  try { workspaces = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).workspaces ?? []; } catch {}
  let linked = 0;
  for (const ws of workspaces) {
    let name;
    try { name = JSON.parse(fs.readFileSync(path.join(root, ws, 'package.json'), 'utf8')).name; } catch { continue; }
    let real;
    try { real = fs.realpathSync(path.join(nm, name)); } catch {
      problems.push(`node_modules/${name} is missing, so Node would resolve ${name} from a node_modules above this checkout`);
      continue;
    }
    const want = fs.realpathSync(path.join(root, ws));
    if (real !== want) problems.push(`node_modules/${name} resolves to ${real}, not this checkout's ${ws}/`);
    else linked++;
  }
  // No top-level entry (or scoped/.bin child) may be a symlink out of the checkout: a per-entry
  // symlink tree resolves and writes into another checkout exactly like a whole-folder link.
  const escaped = [];
  const inspect = (p) => {
    let real;
    try { real = fs.realpathSync(p); } catch { escaped.push(`${path.relative(root, p)} (dangling)`); return; }
    if (!inside(real)) escaped.push(`${path.relative(root, p)} -> ${real}`);
  };
  for (const e of fs.readdirSync(nm, { withFileTypes: true })) {
    const p = path.join(nm, e.name);
    if (e.isSymbolicLink()) inspect(p);
    else if (e.isDirectory() && (e.name.startsWith('@') || e.name === '.bin')) {
      for (const k of fs.readdirSync(p, { withFileTypes: true })) if (k.isSymbolicLink()) inspect(path.join(p, k.name));
    }
  }
  if (escaped.length) {
    problems.push(`${escaped.length} node_modules entr${escaped.length === 1 ? 'y is a symlink' : 'ies are symlinks'} out of this checkout: ` +
      escaped.slice(0, 5).join(', ') + (escaped.length > 5 ? `, ... (${escaped.length - 5} more)` : ''));
  }
  if (!problems.length) {
    console.log(`node_modules OK: ${root} has its own node_modules; ${linked} workspace link(s) resolve inside it`);
    for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'node_modules'))) {
        console.log(`note: this checkout is nested under ${dir}, whose node_modules answers for any package missing here. Trust 'fixloop.sh gatefull' (it runs outside), not this tree.`);
        break;
      }
      if (dir === path.dirname(dir)) break;
    }
    process.exit(0);
  }
}
console.error(`node_modules is NOT this checkout's own (${root}):`);
for (const p of problems) console.error(`  - ${p}`);
if (symlinked) console.error(`Fix: rm ${nm}   (removes the link only: no -r, no trailing slash), then scripts/worktree.sh provision ${root}`);
else if (!st) console.error(`Fix: scripts/worktree.sh provision ${root}`);
else console.error(`Fix: move ${nm} aside, then scripts/worktree.sh provision ${root}`);
process.exit(1);
JS
  return $?
}

cmd_check() {
  local target="${1:-$SELF_DIR/..}" top
  top="$(toplevel "$target")" || die "$target is not inside a git checkout"
  check_tree "$top"
  return $?
}

cmd_provision() {
  local target="${1:-}" build="${2:-}" top src d link_to started=$SECONDS
  [[ -n "$target" ]] || usage
  top="$(toplevel "$target")" || die "$target is not inside a git checkout"
  src="$(source_checkout "$top")" || exit 2
  [[ "$top" != "$src" ]] || \
    die "refusing: $top is the source checkout itself (the primary tree installs its own node_modules with npm ci)"
  [[ -d "$src/node_modules" && ! -L "$src/node_modules" ]] || \
    die "the source checkout $src has no node_modules directory of its own to clone (run npm ci there first)"

  while IFS= read -r d; do
    if [[ -L "$top/$d" ]]; then
      link_to="$(readlink "$top/$d")"
      die "refusing: $top/$d is a symlink (-> $link_to). A symlinked node_modules resolves @whim/* and every build write into $link_to. Remove the link only (rm $top/$d, no -r, no trailing slash) and re-run."
    fi
    [[ -e "$top/$d" ]] && die "refusing: $top/$d already exists. 'scripts/worktree.sh check $top' says whether it is usable; to re-provision, delete it first."
    [[ -d "$(dirname "$top/$d")" ]] || continue   # a workspace this checkout does not have
    cow_clone "$src/$d" "$top/$d"
  done < <(nm_dirs "$src")
  echo "node_modules cloned from $src in $((SECONDS - started)) s"

  # The clone mirrors the source's install. A branch that changed the lockfile needs its own.
  # --ignore-scripts: no dependency lifecycle script runs here (supply chain). The only packages
  # with install scripts are esbuild (its binary ships in an optional platform package, so the
  # postinstall check is not needed), fsevents (optional) and the openspec CLI.
  # The clone copies what is INSTALLED in $src, which lags its checked-out lockfile after a merge
  # (the primary tree never reinstalls mid-run). npm stamps node_modules/.package-lock.json at
  # install time, so a lockfile newer than that stamp means the clone is stale too.
  if [[ "$src/package-lock.json" -nt "$src/node_modules/.package-lock.json" ]] \
     || ! cmp -s "$src/package-lock.json" "$top/package-lock.json"; then
    echo "package-lock.json differs from what $src has installed; running npm ci in $top"
    (cd "$top" && npm ci --ignore-scripts --no-audit --no-fund) || die "npm ci failed in $top"
  fi

  # Assert, don't assume (docs/harness.md §11).
  check_tree "$top" || die "provisioned node_modules failed its own check (above)"

  [[ "$build" == --no-build ]] || (cd "$top" && npm run -s build) || die "node_modules is provisioned, but 'npm run build' failed in $top"
  echo "provisioned: $top"
  return 0
}

cmd_create() {
  local id="${1:-}" base="" branch="" install=yes build="" main home wt sha above
  [[ -n "$id" ]] || usage
  valid_id "$id"
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --branch) branch="${2:-}"; [[ -n "$branch" ]] || usage; shift 2 ;;
      --no-build) build=--no-build; shift ;;
      --no-install) install=no; shift ;;
      -*) usage ;;
      *) base="$1"; shift ;;
    esac
  done

  main="$(main_checkout)" || exit 2
  home="$(worktrees_home)" || exit 2
  wt="$home/$id"
  if [[ -e "$wt" || -L "$wt" ]]; then die "$wt already exists"; fi
  if locate "$id" >/dev/null; then die "worktree '$id' already exists at $(locate "$id")"; fi
  if above="$(node_modules_above "$wt")"; then
    die "refusing: $above is above $wt, so a package missing from the worktree would resolve from there. Move it away or set WHIM_WORKTREES to a directory with no node_modules above it."
  fi

  if [[ -n "$branch" && -z "$base" ]] && git -C "$main" show-ref --verify --quiet "refs/heads/$branch"; then
    sha="$(git -C "$main" rev-parse "refs/heads/$branch")"
    git -C "$main" worktree add "$wt" "$branch" || die "git worktree add failed"
  else
    sha="$(git -C "$main" rev-parse --verify --quiet "${base:-HEAD}^{commit}")" || die "no such commit: ${base:-HEAD}"
    if [[ -n "$branch" ]]; then
      git -C "$main" worktree add -b "$branch" "$wt" "$sha" || die "git worktree add failed"
    else
      git -C "$main" worktree add --detach "$wt" "$sha" || die "git worktree add failed"
    fi
  fi
  # A failed provision leaves the worktree for inspection; the gate refuses it until provisioned.
  if [[ "$install" == yes ]]; then
    ( cmd_provision "$wt" "$build" ) || die "worktree $wt was created but NOT provisioned (see above). Fix the cause, then: scripts/worktree.sh provision $wt"
  fi
  echo "worktree ready: $wt"
  echo "BASE $sha"
  return 0
}

cmd_path() {
  local id="${1:-}"
  valid_id "$id"
  locate "$id" || die "no worktree '$id'"
  return 0
}

cmd_remove() {
  local id="${1:-}" force="${2:-}" main wt work refs
  valid_id "$id"
  [[ -z "$force" || "$force" == --force ]] || usage
  main="$(main_checkout)" || exit 2
  wt="$(locate "$id")" || die "no worktree '$id'"
  if [[ "$force" != --force ]]; then
    work="$(git -C "$wt" status --porcelain)" || die "cannot read the state of $wt; look at it before using --force"
    work="$(grep -vxF '?? .gitkeep' <<< "$work" || true)"
    [[ -z "$work" ]] || die "refusing: $wt holds uncommitted work (--force discards it):
$work"
    # Commits made on a detached HEAD are reachable from this worktree alone.
    if ! git -C "$wt" symbolic-ref --quiet HEAD >/dev/null; then
      refs="$(git -C "$wt" for-each-ref --count=1 --contains HEAD)" || die "cannot tell whether a branch holds the commits of $wt; look at it before using --force"
      [[ -n "$refs" ]] || die "refusing: $wt is on a detached HEAD whose commits no branch or tag holds (--force discards them). Keep them with: git -C $wt branch <name>
$(git -C "$wt" log --oneline --max-count=20 HEAD --not --branches --tags --remotes --)"
    fi
  fi
  # git's own --force: an ignored build tree and the .gitkeep pin would otherwise stop it.
  git -C "$main" worktree remove --force "$wt" || die "git worktree remove $wt failed"
  echo "removed $wt"
  return 0
}

sub="${1:-}"
shift 2>/dev/null || true
case "$sub" in
  create)    cmd_create "$@" ;;
  provision) cmd_provision "${1:-}" ;;
  check)     cmd_check "$@" ;;
  path)      cmd_path "$@" ;;
  remove)    cmd_remove "$@" ;;
  *)         usage ;;
esac
