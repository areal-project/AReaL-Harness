#!/usr/bin/env bash
# 本机与手动诊断使用同一组 NSH 断言。仅本机需要从已下载的归档准备 CLI。
set -euo pipefail
cd "$(dirname "$0")/../clients/nsh"
if [[ "${1:-}" == --local ]]; then
  archive="${NSH_ARCHIVE:?Set NSH_ARCHIVE to the absolute path of nsh-macos-arm64.tar.gz}"
  echo "023f7b2d5c6fa2cc8d4bfe7e65810424234bdd0b3eb4f2f7d0f4dfec96026301  $archive" | shasum -a 256 -c -
  dest="$(mktemp -d "$TMPDIR/nsh.XXXXXX")"
  tar -xzf "$archive" -C "$dest"
  test -x "$dest/nsh/bin/nsh"
  export PATH="$dest/nsh/bin:$PATH"
  export CARGO_TARGET_DIR="$PWD/target"
fi
(
  cd ../gui
  pnpm --filter @areal/ui-tokens build
  node scripts/sync-nsh-tokens.mjs --check
)
rustup show
[[ "$(nsh --version)" == "nsh 0.10.0 ("* ]]
scripts/nsh.sh build . -o .nsh/live-app
bash scripts/smoke.sh
scripts/nsh.sh build-macos-backend
../gui/node_modules/.bin/tsc --noEmit -p tsconfig.json
for workspace in .nsh/rust-describe .nsh/rust; do
  scripts/nsh.sh verify-graph "$workspace/Cargo.toml"
done
git diff --exit-code -- nsh.lock
bash verification/verify.sh rust-tests
