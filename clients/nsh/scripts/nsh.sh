#!/usr/bin/env bash
# 仅在本项目 CLI 生成的 Cargo 工作区替换 AppKit 后端。
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname)" == Darwin ]]; then
  crate=nsh-platform-macos-0.10.0
  patch="$PWD/patches/$crate.patch"
  digest=$(shasum -a 256 "$patch" | cut -d' ' -f1)
  export NSH_MACOS_SOURCE="$PWD/.nsh/$crate-$digest"
  if [[ ! -d "$NSH_MACOS_SOURCE" ]]; then
    mkdir -p .nsh
    work=$(mktemp -d "$PWD/.nsh/source-XXXXXXXX")
    trap 'rm -rf "$work"' EXIT
    archive="${CARGO_HOME:-$HOME/.cargo}/registry/cache/index.crates.io-1949cf8c6b5b557f/$crate.crate"
    if [[ ! -f "$archive" ]]; then
      archive="$work/archive"
      curl -fsSL "https://static.crates.io/crates/nsh-platform-macos/$crate.crate" -o "$archive"
    fi
    echo "c9b1b33e28ab9c890b037bb5c22523b97db14ae32401e34f2917a610847cb1a5  $archive" | shasum -a 256 -c - >/dev/null
    tar -xzf "$archive" -C "$work"
    patch -s -d "$work/$crate" -p1 < "$patch"
    mv "$work/$crate" "$NSH_MACOS_SOURCE"
    rm -rf "$work"
    trap - EXIT
  fi
  export CARGO="$PWD/scripts/nsh-cargo"
fi
if [[ "${1:-}" == build-macos-backend ]]; then
  # 无头测试不会编译 AppKit，单独验证补丁与生成工作区的兼容性。
  exec "$CARGO" build --locked --profile describe --manifest-path .nsh/rust/Cargo.toml -p nsh-platform-macos
fi
if [[ "${1:-}" == verify-graph ]]; then
  "$CARGO" metadata --locked --filter-platform aarch64-apple-darwin --format-version 1 --manifest-path "$2" |
    python3 -c 'import json, os, sys
from pathlib import Path
packages = json.load(sys.stdin)["packages"]
cores = [(p["version"], p["source"]) for p in packages if p["name"] == "nsh-core"]
platform = [Path(p["manifest_path"]).parent for p in packages if p["name"] == "nsh-platform-macos"]
if cores != [("0.10.0", "registry+https://github.com/rust-lang/crates.io-index")] or platform != [Path(os.environ["NSH_MACOS_SOURCE"])]:
    sys.exit(f"unexpected CLI dependencies: {cores}, {platform}")
print(cores, platform)'
  exit
fi
exec nsh "$@"
