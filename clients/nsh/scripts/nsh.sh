#!/usr/bin/env bash
# 仅在本项目 CLI 生成的 Cargo 工作区替换 AppKit 后端。
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname)" == Darwin ]]; then
  unpack_crate() {
    local name="$1" version="$2" sha256="$3" dest="$4" patch_file="${5:-}"
    if [[ -d "$dest" ]]; then
      return
    fi
    local crate="$name-$version"
    mkdir -p .nsh
    local work
    work=$(mktemp -d "$PWD/.nsh/source-XXXXXXXX")
    trap "rm -rf $(printf '%q' "$work")" RETURN
    local archive="${CARGO_HOME:-$HOME/.cargo}/registry/cache/index.crates.io-1949cf8c6b5b557f/$crate.crate"
    if [[ ! -f "$archive" ]]; then
      archive="$work/archive"
      curl -fsSL "https://static.crates.io/crates/$name/$crate.crate" -o "$archive"
    fi
    echo "$sha256  $archive" | shasum -a 256 -c - >/dev/null
    tar -xzf "$archive" -C "$work"
    if [[ -n "$patch_file" ]]; then
      patch -s -d "$work/$crate" -p1 < "$patch_file"
    fi
    mv "$work/$crate" "$dest"
    rm -rf "$work"
    trap - RETURN
  }

  crate=nsh-platform-macos-0.10.0
  patch="$PWD/patches/$crate.patch"
  digest=$(shasum -a 256 "$patch" | cut -d' ' -f1)
  export NSH_MACOS_SOURCE="$PWD/.nsh/$crate-$digest"
  unpack_crate nsh-platform-macos 0.10.0 c9b1b33e28ab9c890b037bb5c22523b97db14ae32401e34f2917a610847cb1a5 "$NSH_MACOS_SOURCE" "$patch"

  # 上游 nsh-dev 0.10.1 新增了 TestStep::PressButton，破坏了 nsh-testing 0.10.0 的穷举匹配。
  # 在 CLI 仍固定于 0.10.0 期间将生成工作区的 nsh-dev 锁定在 0.10.0；升级 CLI 时一并移除。
  export NSH_DEV_SOURCE="$PWD/.nsh/nsh-dev-0.10.0"
  unpack_crate nsh-dev 0.10.0 3928d00248499170333a52ca42b0376e0405dd6b9a3f8fd581dbf730803f058a "$NSH_DEV_SOURCE"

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
