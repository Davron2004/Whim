# shellcheck shell=bash
# The check list machinery gate.sh and gate-full.sh share. Sourced after their tripwires, never run.
#
# The `check` lines of those two scripts are the only definition of what the gate runs. By default
# each runs on the spot, one after the other. With GATE_PLAN=<file> set (scripts/gate-parallel.mjs
# does that) the scripts still do everything else for real, tripwires and build included, but write
# each check's name and command to <file> instead of running it, and end with GATE_PLANNED instead
# of 0. So a planning run is never a pass, whoever sets the variable.
GATE_PLANNED=10
FAILED=()

section() { local name="$1"; printf '\n== %s\n' "$name"; return 0; }

# check_now <name> <command...>: run it here even when planning, because later steps read its output.
check_now() {
  local name="$1"; shift
  section "$name"
  if "$@"; then echo "PASS: $name"; else echo "FAIL: $name"; FAILED+=("$name"); fi
  return 0
}

check() {
  if [[ -z "${GATE_PLAN:-}" ]]; then check_now "$@"; return 0; fi
  local name="$1"; shift
  # NUL-separated: name, word count, words.
  printf '%s\0' "$name" "$#" "$@" >> "$GATE_PLAN" || { echo "GATE: cannot write the plan $GATE_PLAN"; exit 2; }
  return 0
}

# gate_verdict <label>: the script's last command.
gate_verdict() {
  local label="$1"
  if [[ ${#FAILED[@]} -gt 0 ]]; then
    printf '\n%s FAILED: %s\n' "$label" "${FAILED[*]}"
    exit 1
  fi
  if [[ -n "${GATE_PLAN:-}" ]]; then
    printf '\n%s PLANNED: its checks were listed, not run\n' "$label"
    exit "$GATE_PLANNED"
  fi
  printf '\n%s PASSED\n' "$label"
  exit 0
}
