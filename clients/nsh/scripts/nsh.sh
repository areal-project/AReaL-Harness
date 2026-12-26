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

  crate=nsh-platform-macos-0.11.0
  patch="$PWD/patches/$crate.patch"
  digest=$(shasum -a 256 "$patch" | cut -d' ' -f1)
  export NSH_MACOS_SOURCE="$PWD/.nsh/$crate-$digest"
  unpack_crate nsh-platform-macos 0.11.0 bf871d70af90339be4b008449a386ed380cac71a38fa83e9e1435fa89bf9eea5 "$NSH_MACOS_SOURCE" "$patch"

  export CARGO="$PWD/scripts/nsh-cargo"
fi
if [[ "${1:-}" == prepare-longbridge ]]; then
  # nsh-longbridge 锁定提交仍声明 nsh-core/nsh-base 0.10；与 nsh 0.11 CLI 的 write_retargeted 一致，
  # 为独立 verification 工作区生成重定向清单，保持单一 0.11.0 依赖图。
  python3 - "$PWD" "0.11.0" <<'PY'
import json, os, re, shutil, subprocess as sp, sys, tempfile
from pathlib import Path

root = Path(sys.argv[1])
version = sys.argv[2]
locked = json.loads((root / "nsh.lock").read_text(encoding="utf-8"))["packages"]
(entry,) = [p for p in locked if p["name"] == "nsh-longbridge"]
rev = entry["commit"]
dest = root / ".nsh" / f"nsh-longbridge-{rev[:12]}-{version}"
if (dest / "Cargo.toml").is_file() and (dest / "src/lib.rs").is_file():
    sys.exit(0)
dest.parent.mkdir(exist_ok=True)
nsh_home = Path(os.environ.get("NSH_HOME") or Path.home() / ".nsh")
nshms_src = nsh_home / "nshms" / entry["dir"]
with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
    stage = Path(tmp) / "nsh-longbridge"
    stage.mkdir()
    if (nshms_src / "src/lib.rs").is_file():
        shutil.copy2(nshms_src / "Cargo.toml", stage / "Cargo.toml")
        shutil.copytree(nshms_src / "src", stage / "src")
    else:
        cargo_home = Path(os.environ.get("CARGO_HOME") or Path.home() / ".cargo")
        checkouts = [
            p
            for p in (cargo_home / "git/checkouts").glob(f"nsh-longbridge-*/{rev[:7]}")
            if (p / "Cargo.toml").is_file()
        ]
        if checkouts:
            checkout = checkouts[0]
        else:
            clone_dir = Path(tmp) / "clone"
            repo = entry["source"].removeprefix("git+").split("?", 1)[0]
            sp.run(["git", "init", "-q", str(clone_dir)], check=True)
            sp.run(["git", "-C", str(clone_dir), "remote", "add", "origin", repo], check=True)
            sp.run(["git", "-C", str(clone_dir), "fetch", "--depth", "1", "origin", rev], check=True)
            checkout = clone_dir
        archive = Path(tmp) / "longbridge.tar"
        sp.run(["git", "archive", "-o", archive, rev, "Cargo.toml", "src"], cwd=checkout, check=True)
        sp.run(["tar", "-xf", archive, "-C", stage], check=True)
    raw = (stage / "Cargo.toml").read_text(encoding="utf-8")
    if "\n[patch.crates-io]" in raw:
        raw = raw[: raw.index("\n[patch.crates-io]")] + "\n"
    raw = re.sub(
        r'(nsh-(?:core|base)\s*=\s*\{[^}]*version\s*=\s*")[^"]+(")',
        rf'\g<1>={version}\g<2>',
        raw,
    )
    (stage / "Cargo.toml").write_text(raw, encoding="utf-8")
    if not dest.exists():
        stage.rename(dest)
PY
  exit 0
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
if cores != [("0.11.0", "registry+https://github.com/rust-lang/crates.io-index")] or platform != [Path(os.environ["NSH_MACOS_SOURCE"])]:
    sys.exit(f"unexpected CLI dependencies: {cores}, {platform}")
print(cores, platform)'
  exit
fi
exec nsh "$@"
