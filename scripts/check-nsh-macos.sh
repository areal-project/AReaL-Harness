#!/usr/bin/env bash
# 本机与手动诊断使用同一组 NSH 断言。仅本机需要从已下载的归档准备 CLI。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/clients/nsh"
_check_is_ci=0
case "${CI:-}:${GITHUB_ACTIONS:-}" in
  true:*|TRUE:*|1:*|*:true|*:TRUE) _check_is_ci=1 ;;
esac
if [[ "${1:-}" == --local ]]; then
  archive="${NSH_ARCHIVE:?Set NSH_ARCHIVE to the absolute path of nsh-macos-arm64.tar.gz}"
  echo "d9256eac09a4ace10a65efadf1b0251a7bd8da655676c7fa828d42bcad7ecbbd  $archive" | shasum -a 256 -c -
  dest="$(mktemp -d "${TMPDIR:-/tmp}/nsh.XXXXXX")"
  tar -xzf "$archive" -C "$dest"
  test -x "$dest/nsh/bin/nsh"
  export PATH="$dest/nsh/bin:$PATH"
  if [[ -z "${CARGO_TARGET_DIR:-}" ]]; then
    cargo_home="${CARGO_HOME:-${HOME:+$HOME/.cargo}}"
    if [[ "$_check_is_ci" -eq 0 && -n "$cargo_home" ]]; then
      export CARGO_TARGET_DIR="$cargo_home/nsh-target"
    else
      export CARGO_TARGET_DIR="$PWD/target"
    fi
  fi
fi
if [[ "$_check_is_ci" -eq 1 && -n "${CARGO_TARGET_DIR:-}" && -z "${AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR:-}" ]]; then
  export AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR=1
fi
npm --prefix "$ROOT/packages/ui-tokens" run build
node "$ROOT"/scripts/sync-nsh-tokens.mjs --check
rustup show
[[ "$(nsh --version)" == "nsh 0.11.1 ("* ]]
scripts/nsh.sh build . -o .nsh/live-app
bash scripts/smoke.sh
scripts/nsh.sh build-macos-backend
if [[ -x "$ROOT/clients/nsh/node_modules/.bin/tsc" ]]; then
  env PATH="$ROOT/clients/nsh/node_modules/.bin:$PATH" tsc --noEmit -p tsconfig.json
else
  echo "[check-nsh-macos] ERROR: tsc not found in clients/nsh/node_modules/.bin" >&2
  exit 1
fi
python3 "$ROOT/scripts/sync-nsh-types.py" --check --require-live --typecheck
bash verification/verify.sh verify-graph
git diff --exit-code -- nsh.lock
bash verification/verify.sh rust-tests
