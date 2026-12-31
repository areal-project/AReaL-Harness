#!/usr/bin/env bash
# 所有实窗步骤仅针对离线样本，绝不自动发现或替换其他开发会话。
set -euo pipefail
_AREAL_VERIFY_CALLER_PWD="$PWD"
_AREAL_VERIFY_CALLER_CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-}"
_AREAL_VERIFY_CALLER_DISABLE_SCCACHE="${AREAL_DISABLE_SCCACHE:-}"
_AREAL_VERIFY_CALLER_WITH_CI_ENV_ACTIVE="${AREAL_WITH_CI_ENV_ACTIVE:-0}"
cd "$(dirname "$0")/.."
unset AREAL_NSH_TICKET_FILE
native=ext/areal-nsh-native

# 与 clients/nsh/scripts/nsh.sh 对齐：自动装配本地 with-ci-env.sh、stock rustup cargo、
# 共享目标目录隔离（workspace targets vs NSH nsh-target）、sccache UDS 及 local-cargo.py 锁门控，
# 避免 0% sccache 命中、~/.cargo/nsh-target 指纹分裂及绕过 lock-exec 的锁争抢。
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
    for candidate_dir in \
      "${CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER:+$(dirname "$CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER")}" \
      "${CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER:+$(dirname "$CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER")}"; do
      if [[ -n "$candidate_dir" && -r "$candidate_dir/with-ci-env.sh" ]]; then
        ci_env="$candidate_dir/with-ci-env.sh"
        break
      fi
    done
    if [[ -z "$ci_env" && -n "${_AREAL_VERIFY_CALLER_PWD:-}" && -d "${_AREAL_VERIFY_CALLER_PWD}" ]]; then
      primary="$(git -C "$_AREAL_VERIFY_CALLER_PWD" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p' || true)"
      if [[ -n "$primary" && -r "$primary/.agents/scripts/with-ci-env.sh" ]]; then
        ci_env="$primary/.agents/scripts/with-ci-env.sh"
      fi
    fi
  fi
  if [[ -z "$ci_env" ]]; then
    if [[ "$(uname -s)" == Darwin && -z "${CARGO_BUILD_JOBS:-}" ]]; then
      export CARGO_BUILD_JOBS=8
    fi
    if [[ -z "${RUST_TEST_THREADS:-}" ]]; then
      export RUST_TEST_THREADS=4
    fi
    return 0
  fi

  if [[ -z "${CARGO_TARGET_DIR:-}" ]]; then
    local huacnlee_bin="$HOME/.local/share/huacnlee-cargo/bin"
    if [[ "${AREAL_USE_RUSTUP_CARGO:-0}" == "1" || ! -x "$huacnlee_bin/cargo" ]]; then
      local cargo_home="${CARGO_HOME:-$HOME/.cargo}"
      export CARGO_TARGET_DIR="$cargo_home/nsh-target"
    fi
  fi

  # shellcheck disable=SC1090
  source "$ci_env"
}

prefer_rustup_cargo_for_nsh() {
  [[ "$(uname -s)" == Darwin ]] || return 0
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

  if [[ "${CARGO:-}" == *huacnlee* ]]; then
    unset CARGO
  fi
}

resolve_target_dirs() {
  local cargo_home="${CARGO_HOME:-${HOME:+$HOME/.cargo}}"
  local shared_nsh_target=""
  local shared_ws_target=""
  if [[ -n "$cargo_home" ]]; then
    shared_nsh_target="$cargo_home/nsh-target"
    shared_ws_target="$cargo_home/targets"
  fi

  local caller_target="${_AREAL_VERIFY_CALLER_CARGO_TARGET_DIR:-}"
  local norm_caller="${caller_target%/}"
  local norm_nsh="${shared_nsh_target%/}"

  # Workspace crate (../../Cargo.toml) 使用共享 targets，避免污染 ~/.cargo/nsh-target；
  # 若调用方显式指定了非 nsh-target 的 CARGO_TARGET_DIR（如 CI），则原样保留。
  if [[ -n "$norm_caller" && "$norm_caller" != "$norm_nsh" && "$(basename "$norm_caller")" != "nsh-target" ]]; then
    _AREAL_VERIFY_WORKSPACE_TARGET_DIR="$caller_target"
  elif [[ -n "$shared_ws_target" ]]; then
    _AREAL_VERIFY_WORKSPACE_TARGET_DIR="$shared_ws_target"
  else
    _AREAL_VERIFY_WORKSPACE_TARGET_DIR="$caller_target"
  fi

  # NSH crates (ext/areal-nsh-native、verification) 与 clients/nsh/scripts/nsh.sh 保持一致。
  local is_ci=0
  case "${CI:-}:${GITHUB_ACTIONS:-}" in
    true:*|TRUE:*|1:*|*:true|*:TRUE) is_ci=1 ;;
  esac
  if [[ -z "$caller_target" ]]; then
    if [[ -n "$shared_nsh_target" ]]; then
      export CARGO_TARGET_DIR="$shared_nsh_target"
    fi
  elif [[ "$is_ci" -eq 0 ]] \
    && [[ "${AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR:-0}" != "1" ]] \
    && [[ -z "${NSH_BUILD_RECORD:-}" ]] \
    && [[ -z "${NSH_TEST_RECORD:-}" ]] \
    && [[ -z "${AREAL_NSH_PACK_NATIVE:-}" ]]; then
    local is_private_tmp=0
    if [[ -z "$norm_nsh" || "$norm_caller" != "$norm_nsh" ]]; then
      local check_target="${norm_caller#/private}"
      case "$check_target" in
        /tmp|/tmp/*|/var/tmp|/var/tmp/*|/var/folders|/var/folders/*)
          is_private_tmp=1
          ;;
      esac
    fi
    if [[ "$is_private_tmp" -eq 1 ]]; then
      if [[ -z "$shared_nsh_target" ]]; then
        echo "[verify.sh] ERROR: refusing private temp CARGO_TARGET_DIR ($caller_target); set AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR=1 for isolated unit tests." >&2
        exit 1
      fi
      echo "[verify.sh] WARN: overriding private temp CARGO_TARGET_DIR ($caller_target) with shared $shared_nsh_target to preserve cross-worktree cache (set AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR=1 for isolated unit tests)." >&2
      export CARGO_TARGET_DIR="$shared_nsh_target"
    else
      export CARGO_TARGET_DIR="$caller_target"
    fi
  else
    export CARGO_TARGET_DIR="$caller_target"
    if [[ "$is_ci" -eq 1 ]]; then
      export AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR=1
    fi
  fi
}

configure_nsh_sccache_env() {
  local is_ci=0
  case "${CI:-}:${GITHUB_ACTIONS:-}" in
    true:*|TRUE:*|*:true|*:TRUE) is_ci=1 ;;
  esac
  if [[ "$is_ci" -eq 0 && -z "${CARGO_INCREMENTAL:-}" ]]; then
    export CARGO_INCREMENTAL=0
  fi
  [[ -r "scripts/nsh_test_cache.py" ]] || return 0
  local env_exports=""
  env_exports="$(
    python3 - "$PWD" <<'PY'
import os, shlex, sys
from pathlib import Path

nsh_root = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(nsh_root / "scripts"))
import nsh_test_cache as cache

updated = cache.prepare_miss_build_env(os.environ, nsh_root)
keys = (
    "RUSTC_WRAPPER",
    "SCCACHE_DIR",
    "SCCACHE_CACHE_SIZE",
    "SCCACHE_SERVER_UDS",
    "CARGO_INCREMENTAL",
    "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER",
)
for key in keys:
    val = updated.get(key)
    if val is not None and val != os.environ.get(key):
        print(f"export {key}={shlex.quote(val)}")
PY
  )" || return 0
  if [[ -n "$env_exports" ]]; then
    eval "$env_exports"
  fi
}

setup_verify_cargo_env() {
  if [[ "$_AREAL_VERIFY_CALLER_WITH_CI_ENV_ACTIVE" != "1" ]]; then
    case "${_AREAL_VERIFY_CALLER_DISABLE_SCCACHE}" in
      1|true|TRUE|yes|YES|on|ON)
        if [[ -z "${AREAL_NSH_SCCACHE:-}" ]]; then
          export AREAL_NSH_SCCACHE=0
        fi
        ;;
    esac
  fi
  bootstrap_ci_env
  prefer_rustup_cargo_for_nsh
  resolve_target_dirs
  configure_nsh_sccache_env
}

run_locked_cargo() {
  if [[ -f "../../scripts/local-cargo.py" ]]; then
    python3 "../../scripts/local-cargo.py" --lock-exec -- cargo "$@"
  else
    cargo "$@"
  fi
}

run_workspace_cargo() {
  if [[ -n "${_AREAL_VERIFY_WORKSPACE_TARGET_DIR:-}" ]]; then
    (
      export CARGO_TARGET_DIR="$_AREAL_VERIFY_WORKSPACE_TARGET_DIR"
      run_locked_cargo "$@"
    )
  else
    run_locked_cargo "$@"
  fi
}

case "${1:-all}" in
  all)
    bash verification/verify.sh cold-start
    bash scripts/smoke.sh --require-nsh
    python3 ../../scripts/sync-nsh-types.py --typecheck --project tsconfig.json
    bash verification/verify.sh verify-graph
    bash verification/verify.sh rust
    bash verification/verify.sh host
    ;;
  verify-graph)
    case "${CI:-}:${GITHUB_ACTIONS:-}" in
      true:*|TRUE:*|1:*|*:true|*:TRUE)
        if [[ -n "${CARGO_TARGET_DIR:-}" && -z "${AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR:-}" ]]; then
          export AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR=1
        fi
        ;;
    esac
    for workspace in .nsh/rust-describe .nsh/rust; do
      scripts/nsh.sh verify-graph "$workspace/Cargo.toml"
    done
    ;;
  mutations) shift; exec node verification/run-mutation-benchmark.mjs "$@" ;;
  l1) shift; exec node verification/l1-real-host.mjs "$@" ;;
  cold-start) python3 verification/cold-start.py ;;
  release) bash verification/release.sh "$2" "$3" "$4" ;;
  rust|rust-tests)
    setup_verify_cargo_env
    uds=(--locked --manifest-path ../../Cargo.toml -p areal-client-transport --no-default-features --features uds)
    run_workspace_cargo clippy "${uds[@]}" --tests -- -D warnings
    run_workspace_cargo test "${uds[@]}"
    scripts/nsh.sh prepare-longbridge
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    for dir in "$native" verification; do
      manifest="$dir/Cargo.toml"
      cargo tree --locked -d --manifest-path "$manifest"
      cargo metadata --locked --format-version 1 --manifest-path "$manifest" |
        python3 -c 'import json, sys
from pathlib import Path
packages = json.load(sys.stdin)["packages"]
cores = [(p["version"],p["source"]) for p in packages if p["name"]=="nsh-core"]
bases = [(p["version"],p["source"]) for p in packages if p["name"]=="nsh-base"]
if bases != cores:
    sys.exit("inconsistent nsh-base graph")
if any(p["name"]=="nsh-host-verification" for p in packages):
    dep=json.load(open("nsh.json"))["dependencies"]["nsh-longbridge"]
    locked=next(p for p in json.load(open("nsh.lock"))["packages"] if p["name"]=="nsh-longbridge")
    rev=dep["rev"]
    source="git+https://github.com/"+dep["github"]+"?rev="+rev
    retargeted=(Path(".nsh") / f"nsh-longbridge-{rev[:12]}-0.11.1" / "Cargo.toml").resolve()
    lb=[p for p in packages if p["name"]=="nsh-longbridge"]
    ok_lb=(
        len(lb)==1
        and lb[0]["version"]=="0.1.0"
        and (
            lb[0]["source"]==source+"#"+rev
            or (lb[0]["source"] is None and Path(lb[0]["manifest_path"]).resolve()==retargeted)
        )
    )
    if locked["commit"]!=rev or locked["source"]!=source or not ok_lb:
        sys.exit("inconsistent Longbridge graph")
print(cores)
if cores != [("0.11.1","registry+https://github.com/rust-lang/crates.io-index")]:
    sys.exit("unexpected nsh-core graph")'
      if [[ "$dir" == "$native" ]]; then
        scripts/nsh.sh test-native
      else
        run_locked_cargo test --locked --all-targets --manifest-path "$manifest"
      fi
    done
    if [[ "$1" == rust-tests ]]; then exit 0; fi
    manifest="$native/Cargo.toml"
    run_locked_cargo build --release --locked --manifest-path "$manifest"
    cargo tree --locked --manifest-path "$manifest" -e normal,build,features >"$work/tree"
    target="$(cargo metadata --locked --format-version 1 --no-deps --manifest-path "$manifest" |
      python3 -c 'import json,sys;print(json.load(sys.stdin)["target_directory"])')"
    nm "$target/release/libareal_nsh_native.rlib" >"$work/symbols"
    test -s "$work/symbols"
    if grep -Ei 'nsh[-_](testing|agent|dev|inspector)|ui[-_]probe|feature "(agent|testing|dev-protocol)"' "$work/tree" "$work/symbols"; then
      echo "unexpected debug dependency or symbol" >&2
      exit 1
    fi
    if run_locked_cargo build --release --locked --manifest-path "$manifest" --features ui-probe >"$work/rejected" 2>&1; then
      echo "unexpected ui-probe feature" >&2
      exit 1
    fi
    grep -E 'does not (contain|have).*feature.*ui-probe' "$work/rejected"
    ;;
  host|browser)
    : "${AREAL_TEST_BIN_DIR:?set the absolute directory of the matching areal build}"
    setup_verify_cargo_env
    scripts/nsh.sh build . -o .nsh/live-app
    scripts/nsh.sh build verification/LiveProbe.tsx -o .nsh/live-probe
    set -- "$1" .nsh/live-app .nsh/live-probe
    if [[ "$1" == browser ]]; then
      scripts/nsh.sh build verification/BrowserProbe.tsx -o .nsh/browser-probe
      set -- "$@" .nsh/browser-probe
    fi
    shift
    # 构建缓存可能在不同工作区间回收。最后一次构建后立即固定本次运行的副本。
    scripts/nsh.sh prepare-longbridge
    run_locked_cargo build --locked --manifest-path verification/Cargo.toml
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    runner_dir="$(cargo metadata --locked --manifest-path verification/Cargo.toml --format-version 1 --no-deps | python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')"
    cp "$runner_dir/debug/nsh-host-verification" "$work/runner"
    if [[ -n "${NSH_HELPER_IDENTITY:-}" ]]; then
      [[ "$NSH_HELPER_IDENTITY" =~ ^[0-9a-fA-F]{40}$ ]]
      codesign --force --timestamp=none --sign "$NSH_HELPER_IDENTITY" "$work/runner"
      codesign --verify --strict "$work/runner"
    fi
    node verification/local-host-e2e.mjs "$AREAL_TEST_BIN_DIR/areal" "$work/runner" "$@"
    ;;
  target)
    scripts/nsh.sh test --target macos tests/Window.test.tsx
    ;;
  attach)
    port="${2:?explicit dev port required}"
    pid="${3:?explicit dev server PID required}"
    [[ "$port" =~ ^[0-9]+$ && "$pid" =~ ^[0-9]+$ ]]
    [[ "$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t)" == "$pid" ]]
    [[ "$(lsof -a -p "$pid" -d cwd -Fn | grep '^n')" == "n$(pwd -P)" ]]
    scripts/nsh.sh test --attach="$port" --device macos tests/Window.test.tsx
    ;;
  media)
    video="${2:?absolute path of isolated window recording required}"
    [[ "$video" = /* && -s "$video" ]]
    ffprobe -v error -select_streams v:0 -show_entries stream=codec_type -of csv=p=0 "$video" | grep -qx video
    mkdir -p .nsh
    out="$(mktemp -d "$PWD/.nsh/video-XXXXXXXX")"
    python3 - "$out" "$video" <<'PY'
from pathlib import Path
import json, sys
out = Path(sys.argv[1])
media = dict(mediaId="impl01", role="implementation", kind="video", path=sys.argv[2], runId=out.name)
(out/"media-manifest.json").write_text(json.dumps(dict(runId=out.name, media=[media]), indent=2)+"\n")
PY
    echo "$out/media-manifest.json"
    node ../../scripts/video-qa-runner.mts --media-manifest "$out/media-manifest.json" \
      --question-id R-FLOW-015 --task 'Check chat continuity during sidebar resize' --out "$out/qa" --dry-run
    ;;
  *) echo "expected all, verify-graph, l1, mutations, cold-start, release, rust, rust-tests, host, browser, target, attach or media" >&2; exit 2 ;;
esac
