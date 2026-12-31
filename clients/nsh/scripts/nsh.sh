#!/usr/bin/env bash
# 仅在本项目 CLI 生成的 Cargo 工作区替换 AppKit 后端。
set -euo pipefail
_AREAL_NSH_CALLER_PWD="$PWD"
cd "$(dirname "$0")/.."
if [[ "${1:-}" == typecheck || "${1:-}" == lint ]]; then
  exec npm run "$@"
fi
# 仅对明确无缓存的原生重构建入口加仓库 2 槽 flock；build / test 的 Cargo 锁下沉到 nsh-cargo 缓存未命中路径，
# 避免纯 TSX / 缓存命中测试跨 worktree 串行排队；CI=true 或 AREAL_BUILD_LOCK=0 自动跳过。
if [[ "${_AREAL_BUILD_LOCK_HELD:-0}" != "1" ]] && [[ -f "../../scripts/local-cargo.py" ]]; then
  case "${1:-}" in
    build-macos-backend)
      exec python3 "../../scripts/local-cargo.py" --lock-exec -- bash "$PWD/scripts/nsh.sh" "$@"
      ;;
  esac
fi
if [[ "${1:-}" == prepare-longbridge ]]; then
  # nsh-longbridge 锁定提交仍声明 nsh-core/nsh-base 0.10；与 nsh 0.11 CLI 的 write_retargeted 一致，
  # 为独立 verification 工作区生成重定向清单，保持单一 0.12.0 依赖图。
  # 复用本地缓存或已生成目录前校验完整源树摘要，避免被篡改的源码按固定提交静默复用。
  if (( $# > 2 )); then echo "unexpected prepare-longbridge arguments" >&2; exit 1; fi
  export NSH_LONGBRIDGE_STAGE="${2:-}"
  python3 - "$PWD" "0.12.0" <<'PY'
import hashlib, json, os, re, shutil, subprocess as sp, sys, tempfile
from pathlib import Path

PINNED_LONGBRIDGE_REV = "dd2ea6f530912af43a46eae66582a07fb851571e"
PINNED_LONGBRIDGE_SOURCE_SHA256 = "642f2f43b81c100d0d9949074184ca7876ca0664e498720c1ac7a5969d61ab4d"
STAMP_FILE = ".nsh-longbridge-stamp.json"


def tree_digest(root: Path, *, allow_extra_root_files: bool, ignored_root_files: frozenset[str] = frozenset()) -> str | None:
    manifest = root / "Cargo.toml"
    src_dir = root / "src"
    lib_rs = src_dir / "lib.rs"
    if (
        manifest.is_symlink()
        or not manifest.is_file()
        or src_dir.is_symlink()
        or not src_dir.is_dir()
        or lib_rs.is_symlink()
        or not lib_rs.is_file()
    ):
        return None
    files: list[Path] = [manifest]
    if not allow_extra_root_files:
        for child in root.iterdir():
            if child.name in ("Cargo.toml", "src") or child.name in ignored_root_files:
                continue
            return None
    for dirpath, dirnames, filenames in os.walk(src_dir, followlinks=False):
        dirnames.sort()
        filenames.sort()
        base = Path(dirpath)
        for name in dirnames:
            if (base / name).is_symlink():
                return None
        for name in filenames:
            entry_path = base / name
            if entry_path.is_symlink() or not entry_path.is_file():
                return None
            files.append(entry_path)
    files.sort(key=lambda p: p.relative_to(root).as_posix())
    h = hashlib.sha256()
    for p in files:
        rel = p.relative_to(root).as_posix()
        data = p.read_bytes()
        h.update(f"{rel}\0{len(data)}\0".encode("utf-8"))
        h.update(data)
    return h.hexdigest()


def is_valid_prepared(dest: Path, rev: str, version: str, expected_source_sha256: str | None) -> bool:
    if dest.is_symlink() or not dest.is_dir():
        return False
    stamp_path = dest / STAMP_FILE
    if stamp_path.is_symlink() or not stamp_path.is_file():
        return False
    try:
        stamp = json.loads(stamp_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(stamp, dict):
        return False
    if stamp.get("commit") != rev or stamp.get("version") != version:
        return False
    source_sha = stamp.get("source_sha256")
    prepared_sha = stamp.get("prepared_sha256")
    if not isinstance(source_sha, str) or not isinstance(prepared_sha, str):
        return False
    if expected_source_sha256 is not None and source_sha != expected_source_sha256:
        return False
    actual_prepared = tree_digest(dest, allow_extra_root_files=False, ignored_root_files=frozenset({STAMP_FILE}))
    return actual_prepared is not None and actual_prepared == prepared_sha


def materialize_from_git(stage: Path, tmp_dir: Path, entry: dict, rev: str) -> None:
    cargo_home = Path(os.environ.get("CARGO_HOME") or Path.home() / ".cargo")
    checkout: Path | None = None
    for candidate in sorted((cargo_home / "git/checkouts").glob(f"nsh-longbridge-*/{rev[:7]}")):
        if not (candidate / "Cargo.toml").is_file():
            continue
        probe = sp.run(
            ["git", "-C", str(candidate), "cat-file", "-e", f"{rev}^{{commit}}"],
            stdout=sp.DEVNULL,
            stderr=sp.DEVNULL,
        )
        if probe.returncode == 0:
            checkout = candidate
            break
    if checkout is None:
        clone_dir = tmp_dir / "clone"
        repo = entry["source"].removeprefix("git+").split("?", 1)[0]
        sp.run(["git", "init", "-q", str(clone_dir)], check=True)
        sp.run(["git", "-C", str(clone_dir), "remote", "add", "origin", repo], check=True)
        sp.run(["git", "-C", str(clone_dir), "fetch", "--depth", "1", "origin", rev], check=True)
        checkout = clone_dir
    archive = tmp_dir / "longbridge.tar"
    sp.run(["git", "archive", "-o", str(archive), rev, "Cargo.toml", "src"], cwd=checkout, check=True)
    sp.run(["tar", "-xf", str(archive), "-C", str(stage)], check=True)


root = Path(sys.argv[1])
version = sys.argv[2]
locked = json.loads((root / "nsh.lock").read_text(encoding="utf-8"))["packages"]
(entry,) = [p for p in locked if p["name"] == "nsh-longbridge"]
rev = entry["commit"]
expected_source_sha256 = PINNED_LONGBRIDGE_SOURCE_SHA256 if rev == PINNED_LONGBRIDGE_REV else None
dest = root / ".nsh" / f"nsh-longbridge-{rev[:12]}-{version}"

# 打包时只向全新的私有 NSH_HOME 复制，避免 CLI 把上游 0.10 的 patch 注入生成工作区。
flag = os.environ["NSH_LONGBRIDGE_STAGE"]
if flag not in ("", "--stage-home"):
    sys.exit(f"unexpected prepare-longbridge argument: {flag}")
if flag:
    raw_home = os.environ.get("NSH_HOME", "")
    home = Path(raw_home).resolve()
    directory = home / "nshms" / entry["dir"]
    if (not raw_home or not Path(raw_home).is_absolute() or home == Path.home().resolve()
            or home.is_relative_to((Path.home() / ".nsh").resolve())
            or home.is_relative_to(root.parent.parent.resolve())
            or not directory.resolve().is_relative_to(home)):
        sys.exit("expected private absolute NSH_HOME")


def stage_home():
    if flag:
        shutil.copytree(dest, directory)


if is_valid_prepared(dest, rev, version, expected_source_sha256):
    stage_home()
    sys.exit(0)
dest.parent.mkdir(exist_ok=True)
nsh_home = Path(os.environ.get("NSH_HOME") or Path.home() / ".nsh")
nshms_src = nsh_home / "nshms" / entry["dir"]
with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
    tmp_dir = Path(tmp)
    stage = tmp_dir / "nsh-longbridge"
    stage.mkdir()
    used_nshms = False
    if (nshms_src / "Cargo.toml").is_file() and (nshms_src / "src/lib.rs").is_file():
        cache_digest = tree_digest(nshms_src, allow_extra_root_files=True)
        if expected_source_sha256 is not None and cache_digest == expected_source_sha256:
            shutil.copy2(nshms_src / "Cargo.toml", stage / "Cargo.toml")
            shutil.copytree(nshms_src / "src", stage / "src")
            used_nshms = True
        else:
            print(
                f"prepare-longbridge: ignoring unverified local cache {nshms_src}; re-materializing from git commit {rev}",
                file=sys.stderr,
            )
    if not used_nshms:
        materialize_from_git(stage, tmp_dir, entry, rev)
    actual_source_sha256 = tree_digest(stage, allow_extra_root_files=False)
    if actual_source_sha256 is None:
        sys.exit(f"prepare-longbridge: invalid source tree for {rev}")
    if expected_source_sha256 is not None and actual_source_sha256 != expected_source_sha256:
        sys.exit(
            f"prepare-longbridge: source digest mismatch for {rev}: "
            f"got {actual_source_sha256}, expected {expected_source_sha256}"
        )
    raw = (stage / "Cargo.toml").read_text(encoding="utf-8")
    if "\n[patch.crates-io]" in raw:
        raw = raw[: raw.index("\n[patch.crates-io]")] + "\n"
    raw = re.sub(
        r'(nsh-(?:core|base)\s*=\s*\{[^}]*version\s*=\s*")[^"]+(")',
        rf'\g<1>={version}\g<2>',
        raw,
    )
    (stage / "Cargo.toml").write_text(raw, encoding="utf-8")
    actual_prepared_sha256 = tree_digest(stage, allow_extra_root_files=False)
    if actual_prepared_sha256 is None:
        sys.exit(f"prepare-longbridge: invalid prepared tree for {rev}")
    (stage / STAMP_FILE).write_text(
        json.dumps(
            {
                "commit": rev,
                "version": version,
                "source_sha256": actual_source_sha256,
                "prepared_sha256": actual_prepared_sha256,
            },
            indent=2,
            sort_keys=True,
        )
        + "\n",
        encoding="utf-8",
    )
    if dest.exists() or dest.is_symlink():
        dest.rename(tmp_dir / "stale-dest")
    stage.rename(dest)
stage_home()
PY
  exit 0
fi
# 直接调用 scripts/nsh.sh 时自动装配仓库 with-ci-env.sh，避免与外层包装调用出现 Cargo/缓存指纹分裂。
bootstrap_ci_env() {
  [[ "${AREAL_WITH_CI_ENV_ACTIVE:-0}" != "1" ]] || return 0
  [[ "${AREAL_NSH_SKIP_CI_ENV_BOOTSTRAP:-0}" != "1" ]] || return 0
  [[ -n "${HOME:-}" ]] || return 0

  local ci_env="" primary="" candidate_dir=""
  if [[ -r "../../.agents/scripts/with-ci-env.sh" ]]; then
    ci_env="../../.agents/scripts/with-ci-env.sh"
  elif [[ -e "../../.git" ]]; then
    primary="$(git -C ../.. worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p' || true)"
    if [[ -n "$primary" && -r "$primary/.agents/scripts/with-ci-env.sh" ]]; then
      ci_env="$primary/.agents/scripts/with-ci-env.sh"
    fi
  elif [[ -n "${AREAL_WITH_CI_ENV_SCRIPT:-}" && -r "${AREAL_WITH_CI_ENV_SCRIPT}" ]]; then
    ci_env="${AREAL_WITH_CI_ENV_SCRIPT}"
  elif [[ -n "${AREAL_PRIMARY_WORKTREE:-}" && -r "${AREAL_PRIMARY_WORKTREE}/.agents/scripts/with-ci-env.sh" ]]; then
    ci_env="${AREAL_PRIMARY_WORKTREE}/.agents/scripts/with-ci-env.sh"
  else
    # Non-git checkouts (e.g. git-archive review temp dirs) still inherit linker/runner or caller
    # worktree context; discover canonical with-ci-env.sh from those before falling back.
    for candidate_dir in \
      "${CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER:+$(dirname "$CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER")}" \
      "${CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER:+$(dirname "$CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER")}"; do
      if [[ -n "$candidate_dir" && -r "$candidate_dir/with-ci-env.sh" ]]; then
        ci_env="$candidate_dir/with-ci-env.sh"
        break
      fi
    done
    if [[ -z "$ci_env" && -n "${_AREAL_NSH_CALLER_PWD:-}" && -d "${_AREAL_NSH_CALLER_PWD}" ]]; then
      primary="$(git -C "$_AREAL_NSH_CALLER_PWD" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p' || true)"
      if [[ -n "$primary" && -r "$primary/.agents/scripts/with-ci-env.sh" ]]; then
        ci_env="$primary/.agents/scripts/with-ci-env.sh"
      fi
    fi
  fi
  if [[ -z "$ci_env" ]]; then
    # Standalone non-git fallback: align NSH_HOME and macOS CARGO_BUILD_JOBS so isolated temp-dir
    # builds do not split cache keys on NSH_HOME or oversubscribe CPU cores.
    if [[ -z "${NSH_HOME:-}" ]]; then
      local nsh_bin="" nsh_parent=""
      nsh_bin="$(command -v nsh 2>/dev/null || true)"
      if [[ "$nsh_bin" == */areal-nsh-bins/*/bin/nsh ]]; then
        nsh_parent="$(dirname "$(dirname "$nsh_bin")")"
        export NSH_HOME="$nsh_parent"
      fi
    fi
    if [[ "$(uname -s)" == Darwin && -z "${CARGO_BUILD_JOBS:-}" ]]; then
      export CARGO_BUILD_JOBS=8
    fi
    return 0
  fi

  # 若命中 with-ci-env.sh 的 NSH/rustup 回退分支（显式 AREAL_USE_RUSTUP_CARGO=1 或本机无 huacnlee-cargo），
  # 在 source 前先按 CARGO_HOME（回退 $HOME/.cargo）延迟导出 CARGO_TARGET_DIR（不创建目录）：
  # 即使回退到旧版 $primary/.agents/scripts/with-ci-env.sh，也不会触发其对 $HOME/.cargo/nsh-target 的急切 mkdir -p，
  # 同时与新版 with-ci-env.sh 外层包装调用保持完全一致的 CARGO_TARGET_DIR。
  if [[ -z "${CARGO_TARGET_DIR:-}" ]]; then
    local huacnlee_bin="$HOME/.local/share/huacnlee-cargo/bin"
    if [[ "${AREAL_USE_RUSTUP_CARGO:-0}" == "1" || ! -x "$huacnlee_bin/cargo" ]]; then
      local cargo_home="${CARGO_HOME:-$HOME/.cargo}"
      export CARGO_TARGET_DIR="$cargo_home/nsh-target"
    fi
  fi

  # 按调用方原始 AREAL_USE_RUSTUP_CARGO 与 CARGO_TARGET_DIR 直接 source with-ci-env.sh，
  # 保证直接调用与外层包装调用在 Darwin/Linux 下产出完全一致的 PATH/Cargo/目标目录。
  # shellcheck disable=SC1090
  source "$ci_env"
}
bootstrap_ci_env
if [[ "$(uname)" == Darwin ]]; then
  unpack_crate() {
    python3 scripts/nsh_patch.py "$@"
  }

  crate=nsh-platform-macos-0.12.0
  NSH_MACOS_SOURCE=$(
    unpack_crate nsh-platform-macos 0.12.0 67dfc24b591cf9f1dd1f1cf3e2163d8600b4bdcdac1e885a100ee53ceff385d0 "patches/$crate.patch"
  )
  export NSH_MACOS_SOURCE

  # NSH 辅助程序路径校验要求原生 target 布局；仅在当前 Cargo 为 huacnlee/cargo 或缺失/不可用时，
  # 经 clients/nsh 目录实测可用后再切回 stock rustup cargo，并延迟由 Cargo 按需创建隔离的 CARGO_TARGET_DIR。
  prefer_rustup_cargo() {
    local nsh_dir="$PWD"
    local current_cargo="" current_ver="" need_override=0
    current_cargo="$(command -v cargo 2>/dev/null || true)"
    if [[ -z "$current_cargo" ]]; then
      need_override=1
    elif ! current_ver="$(cd "$nsh_dir" && "$current_cargo" --version 2>/dev/null)"; then
      need_override=1
    elif [[ "$current_cargo" == *huacnlee* || "$current_ver" == *huacnlee* ]]; then
      need_override=1
    fi

    if [[ "$need_override" -eq 1 ]]; then
      local rustup_which="" candidate="" candidate_ver="" candidate_dir=""
      if command -v rustup >/dev/null 2>&1; then
        rustup_which="$(cd "$nsh_dir" && rustup which cargo 2>/dev/null || true)"
      fi
      for candidate in \
        "$rustup_which" \
        "${HOME:+$HOME/.rustup/bin/cargo}" \
        "/opt/homebrew/opt/rustup/bin/cargo" \
        "${HOME:+$HOME/.cargo/bin/cargo}"; do
        [[ -n "$candidate" && -x "$candidate" ]] || continue
        [[ "$candidate" != *huacnlee* ]] || continue
        if ! candidate_ver="$(cd "$nsh_dir" && "$candidate" --version 2>/dev/null)"; then
          continue
        fi
        if [[ "$candidate_ver" != cargo\ * || "$candidate_ver" == *huacnlee* ]]; then
          continue
        fi
        candidate_dir="$(dirname "$candidate")"
        if [[ -x "$candidate_dir/rustc" ]]; then
          if ! (cd "$nsh_dir" && "$candidate_dir/rustc" --version >/dev/null 2>&1); then
            continue
          fi
        fi
        case ":$PATH:" in
          ":$candidate_dir:"*) ;;
          *) export PATH="$candidate_dir:$PATH" ;;
        esac
        break
      done
    fi

    local cargo_home="${CARGO_HOME:-${HOME:+$HOME/.cargo}}"
    local shared_target=""
    if [[ -n "$cargo_home" ]]; then
      shared_target="$cargo_home/nsh-target"
    fi
    if [[ -z "${CARGO_TARGET_DIR:-}" ]]; then
      if [[ -n "$shared_target" ]]; then
        export CARGO_TARGET_DIR="$shared_target"
      fi
    elif [[ "${AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR:-0}" != "1" ]] \
      && [[ -z "${NSH_BUILD_RECORD:-}" ]] \
      && [[ -z "${NSH_TEST_RECORD:-}" ]] \
      && [[ -z "${AREAL_NSH_PACK_NATIVE:-}" ]]; then
      local norm_target="${CARGO_TARGET_DIR%/}"
      local norm_shared="${shared_target%/}"
      local is_private_tmp=0
      if [[ -z "$norm_shared" || "$norm_target" != "$norm_shared" ]]; then
        local check_target="${norm_target#/private}"
        case "$check_target" in
          /tmp|/tmp/*|/var/tmp|/var/tmp/*|/var/folders|/var/folders/*)
            is_private_tmp=1
            ;;
        esac
      fi
      if [[ "$is_private_tmp" -eq 1 ]]; then
        if [[ -z "$shared_target" ]]; then
          echo "[nsh.sh] ERROR: refusing private temp CARGO_TARGET_DIR ($CARGO_TARGET_DIR); set AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR=1 for isolated unit tests." >&2
          exit 1
        fi
        echo "[nsh.sh] WARN: overriding private temp CARGO_TARGET_DIR ($CARGO_TARGET_DIR) with shared $shared_target to preserve cross-worktree cache (set AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR=1 for isolated unit tests)." >&2
        export CARGO_TARGET_DIR="$shared_target"
      fi
    fi
  }
  prefer_rustup_cargo

  export CARGO="$PWD/scripts/nsh-cargo"
  if [[ "${1:-}" == package && -n "${AREAL_NSH_PACK_NATIVE:-}" ]]; then
    export CARGO="$PWD/../../scripts/nsh-pack-cargo.py"
  fi
fi
if [[ "${1:-}" == test-native ]]; then
  shift
  if [[ -n "${CARGO:-}" && -x "${CARGO}" ]]; then
    exec "$CARGO" test --locked --manifest-path ext/areal-nsh-native/Cargo.toml "$@"
  fi
  if [[ "${_AREAL_BUILD_LOCK_HELD:-0}" != "1" ]] && [[ -f "../../scripts/local-cargo.py" ]]; then
    exec python3 "../../scripts/local-cargo.py" --lock-exec -- cargo test --locked --manifest-path ext/areal-nsh-native/Cargo.toml "$@"
  fi
  exec cargo test --locked --manifest-path ext/areal-nsh-native/Cargo.toml "$@"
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
if cores != [("0.12.0", "registry+https://github.com/rust-lang/crates.io-index")] or platform != [Path(os.environ["NSH_MACOS_SOURCE"])]:
    sys.exit(f"unexpected CLI dependencies: {cores}, {platform}")
print(cores, platform)'
  exit
fi
# 工作区全量测试按引擎分流。屏幕几何和截图断言必须使用无前台窗口的 macOS 后端。
if [[ "$#" == 2 && "$1" == test && "$2" == . ]]; then
  if [[ -n "${CARGO:-}" && -x "${CARGO}" ]]; then
    "$CARGO" test --locked --manifest-path ext/areal-nsh-native/Cargo.toml
  elif [[ "${_AREAL_BUILD_LOCK_HELD:-0}" != "1" ]] && [[ -f "../../scripts/local-cargo.py" ]]; then
    python3 "../../scripts/local-cargo.py" --lock-exec -- cargo test --locked --manifest-path ext/areal-nsh-native/Cargo.toml
  else
    cargo test --locked --manifest-path ext/areal-nsh-native/Cargo.toml
  fi
  shopt -s nullglob
  nsh test *.test.ts *.test.tsx tests/*.test.ts tests/*.test.tsx
  mkdir -p .nsh/visual/item204-{s1,s2,s3,s4,s5a,s5b}-capture \
    .nsh/visual/item375-after-screenshots .nsh/visual/item376-1a-3a
  nsh test --target macos --headless tests/visual/*Visual.test.tsx
  exec bash verification/visual.sh
fi
if [[ "${1:-}" == build ]]; then
  # NSH 对未识别的静态类只告警。保留完整输出，pipefail 同时传播原始构建失败。
  NO_COLOR=1 nsh "$@" 2>&1 | awk '
    { print }
    /unknown class/ { unknown = 1 }
    END { if (unknown) exit 1 }
  '
  exit
fi
exec nsh "$@"
