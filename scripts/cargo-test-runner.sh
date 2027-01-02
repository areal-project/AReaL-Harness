#!/bin/sh
# Compile-phase release handoff runner for scripts/local-cargo.py:
# Signals local-cargo.py once Cargo finishes compilation and starts executing
# the first test binary, restores the test binary's environment, and chains
# into any previously configured CARGO_TARGET_*_RUNNER (e.g. local-test-runner.sh).
set -eu

if [ $# -lt 1 ]; then
  echo "usage: cargo-test-runner.sh <binary> [args...]" >&2
  exit 2
fi

release_file="${AREAL_BUILD_LOCK_RELEASE_FILE:-}"
release_token="${AREAL_BUILD_LOCK_RELEASE_TOKEN:-}"
outer_cargo_pid="${AREAL_BUILD_LOCK_CARGO_PID:-}"
runner_env_var="${AREAL_BUILD_LOCK_RUNNER_ENV_VAR:-}"
next_runner_exe="${AREAL_BUILD_LOCK_NEXT_RUNNER_EXE:-}"
next_runner_args="${AREAL_BUILD_LOCK_NEXT_RUNNER_ARGS:-}"
orig_runner_set="${AREAL_BUILD_LOCK_ORIG_RUNNER_SET:-}"
orig_runner="${AREAL_BUILD_LOCK_ORIG_RUNNER:-}"

is_outer_cargo=0
if [ -n "$outer_cargo_pid" ] && [ "${PPID:-}" = "$outer_cargo_pid" ]; then
  is_outer_cargo=1
fi

if [ "$is_outer_cargo" = "1" ] && [ -n "$release_file" ] && [ -n "$release_token" ] && [ ! -e "$release_file" ]; then
  release_tmp="${release_file}.tmp.$$"
  if (umask 077 && printf '%s %s\n' "$release_token" "$PPID" > "$release_tmp") 2>/dev/null; then
    mv -f "$release_tmp" "$release_file" 2>/dev/null || rm -f "$release_tmp" 2>/dev/null || true
  fi
fi

# Always strip internal handoff variables before execing the runner or test binary.
unset AREAL_BUILD_LOCK_RELEASE_FILE AREAL_BUILD_LOCK_RELEASE_TOKEN \
  AREAL_BUILD_LOCK_CARGO_PID AREAL_BUILD_LOCK_NEXT_RUNNER \
  AREAL_BUILD_LOCK_NEXT_RUNNER_EXE AREAL_BUILD_LOCK_NEXT_RUNNER_ARGS \
  AREAL_BUILD_LOCK_ORIG_RUNNER_SET AREAL_BUILD_LOCK_ORIG_RUNNER \
  AREAL_BUILD_LOCK_RUNNER_ENV_VAR

# Only strip parent lock-held markers when the outer Cargo actually released its slot.
if [ "$is_outer_cargo" = "1" ]; then
  unset _AREAL_BUILD_LOCK_HELD AREAL_BUILD_LOCK_HELD_PGID \
    AREAL_BUILD_LOCK_HELD_PID AREAL_BUILD_LOCK_HELD_SLOT
fi

# Restore the exact original CARGO_TARGET_<TRIPLE>_RUNNER value for the test process.
case "$runner_env_var" in
  *[!A-Z0-9_]*) ;;
  CARGO_TARGET_*_RUNNER)
    if [ "$orig_runner_set" = "1" ]; then
      eval "export ${runner_env_var}=\"\$orig_runner\""
    else
      unset "$runner_env_var"
    fi
    ;;
esac

if [ -n "$next_runner_exe" ]; then
  if [ -n "$next_runner_args" ]; then
    old_ifs_set=0
    old_ifs=""
    if [ "${IFS+set}" = "set" ]; then
      old_ifs_set=1
      old_ifs="$IFS"
    fi
    set -f
    IFS=' '
    # shellcheck disable=SC2086
    set -- $next_runner_args "$@"
    if [ "$old_ifs_set" = "1" ]; then
      IFS="$old_ifs"
    else
      unset IFS
    fi
  fi
  exec "$next_runner_exe" "$@"
fi

exec "$@"
