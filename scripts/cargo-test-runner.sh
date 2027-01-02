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
next_runner="${AREAL_BUILD_LOCK_NEXT_RUNNER:-}"
runner_env_var="${AREAL_BUILD_LOCK_RUNNER_ENV_VAR:-}"

if [ -n "$release_file" ] && [ -n "$release_token" ] && [ ! -e "$release_file" ]; then
  release_tmp="${release_file}.tmp.$$"
  if (umask 077 && printf '%s\n' "$release_token" > "$release_tmp") 2>/dev/null; then
    mv -f "$release_tmp" "$release_file" 2>/dev/null || rm -f "$release_tmp" 2>/dev/null || true
  fi
fi

# Strip internal handoff and parent lock-held markers before execing the test
# binary so tests see a clean environment and any nested cargo acquires a slot.
unset AREAL_BUILD_LOCK_RELEASE_FILE AREAL_BUILD_LOCK_RELEASE_TOKEN \
  AREAL_BUILD_LOCK_NEXT_RUNNER AREAL_BUILD_LOCK_RUNNER_ENV_VAR \
  _AREAL_BUILD_LOCK_HELD AREAL_BUILD_LOCK_HELD_PGID \
  AREAL_BUILD_LOCK_HELD_PID AREAL_BUILD_LOCK_HELD_SLOT

# Restore the original CARGO_TARGET_<TRIPLE>_RUNNER value for the test process.
case "$runner_env_var" in
  *[!A-Z0-9_]*) ;;
  CARGO_TARGET_*_RUNNER)
    if [ -n "$next_runner" ]; then
      eval "export ${runner_env_var}=\"\$next_runner\""
    else
      unset "$runner_env_var"
    fi
    ;;
esac

if [ -n "$next_runner" ]; then
  if [ -x "$next_runner" ] && [ ! -d "$next_runner" ]; then
    exec "$next_runner" "$@"
  fi
  # Match Cargo's whitespace-splitting semantics for multi-token runners without globbing.
  set -f
  # shellcheck disable=SC2086
  exec $next_runner "$@"
fi

exec "$@"
