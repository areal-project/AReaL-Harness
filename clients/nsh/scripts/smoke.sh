#!/usr/bin/env bash
# 校验实验性 NSH 桌面清单（macOS 窗口与本地 Host 权限），并在本机安装 nsh CLI 时静默过滤进度条执行 check/test。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NSH_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

MANIFEST_ONLY=0
REQUIRE_NSH=0
SKIP_VISUAL=0
COLD_START=0
for arg in "$@"; do
  case "$arg" in
    --manifest-only) MANIFEST_ONLY=1 ;;
    --require-nsh) REQUIRE_NSH=1 ;;
    --skip-visual) SKIP_VISUAL=1 ;;
    --cold-start) COLD_START=1 ;;
    -h|--help)
      echo "Usage: bash clients/nsh/scripts/smoke.sh [--manifest-only] [--require-nsh] [--skip-visual] [--cold-start]"
      exit 0
      ;;
    *)
      echo "[nsh-smoke] unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

if [ "$MANIFEST_ONLY" -eq 1 ] && [ "$REQUIRE_NSH" -eq 1 ]; then
  echo "[nsh-smoke] --manifest-only conflicts with --require-nsh" >&2
  exit 2
fi
if [ "$SKIP_VISUAL" -eq 1 ] && [ "$REQUIRE_NSH" -eq 1 ]; then
  echo "[nsh-smoke] --skip-visual conflicts with --require-nsh" >&2
  exit 2
fi
if [ "$COLD_START" -eq 1 ] && [ "$MANIFEST_ONLY" -eq 1 ]; then
  echo "[nsh-smoke] --cold-start conflicts with --manifest-only" >&2
  exit 2
fi
if [ "$COLD_START" -eq 1 ] && [ "$SKIP_VISUAL" -eq 1 ]; then
  echo "[nsh-smoke] --cold-start conflicts with --skip-visual" >&2
  exit 2
fi
if [ "${AREAL_NSH_FULL_VISUAL:-0}" = "1" ]; then
  SKIP_VISUAL=0
fi

python3 - "$NSH_DIR/nsh.json" <<'PY'
import json
import sys
from pathlib import Path

manifest_path = Path(sys.argv[1])
data = json.loads(manifest_path.read_text(encoding="utf-8"))
caps = data.get("capabilities")
if not isinstance(caps, dict):
    raise SystemExit("[nsh-smoke] nsh.json missing capabilities object")
if caps.get("application") is not True:
    raise SystemExit("[nsh-smoke] nsh.json must enable capabilities.application=true")
if caps.get("windows") is not True:
    raise SystemExit("[nsh-smoke] nsh.json must enable capabilities.windows=true for macOS desktop window launch")
hosts = (caps.get("network") or {}).get("hosts") or []
if "127.0.0.1" not in hosts:
    raise SystemExit("[nsh-smoke] nsh.json capabilities.network.hosts must include 127.0.0.1")
env_allow = (caps.get("process") or {}).get("env") or []
if "AREAL_NSH_TICKET_FILE" not in env_allow:
    raise SystemExit("[nsh-smoke] nsh.json capabilities.process.env must include AREAL_NSH_TICKET_FILE")
print("[nsh-smoke] manifest capabilities OK")
PY

if [ "$MANIFEST_ONLY" -eq 1 ]; then
  exit 0
fi

npm --prefix "$NSH_DIR" run lint

if ! command -v nsh >/dev/null 2>&1; then
  if [ "$REQUIRE_NSH" -eq 1 ]; then
    echo "[nsh-smoke] ERROR: nsh CLI not found on PATH (--require-nsh set)" >&2
    exit 1
  fi
  if [ "${AREAL_REQUIRE_NSH_CLI:-0}" = "1" ]; then
    echo "[nsh-smoke] ERROR: nsh CLI not found on PATH (AREAL_REQUIRE_NSH_CLI=1)" >&2
    exit 1
  fi
  echo "[nsh-smoke] WARNING: NSH_CLI_MISSING (manifest-only, NOT a native journey pass)" >&2
  if [ "${CI:-}" = "true" ] || [ "${CI:-}" = "1" ] || [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    echo "[nsh-smoke] ERROR: refusing silent manifest-only pass in CI without --manifest-only" >&2
    exit 1
  fi
  echo "[nsh-smoke] nsh CLI not installed; manifest check passed, skipping nsh check/test"
  exit 0
fi

# macOS 下仅在当前 Cargo 为 huacnlee/cargo 或缺失/不可用时，经 NSH 目录实测可用后再切回 stock rustup cargo，
# 同时导出 AREAL_USE_RUSTUP_CARGO=1（避免下游 scripts/nsh.sh -> with-ci-env.sh 告警并切回 huacnlee-cargo）
# 并隔离 NSH 的默认 CARGO_TARGET_DIR（保留用户显式设置，延迟由 Cargo 按需创建）。
prefer_rustup_cargo_for_nsh() {
  [[ "$(uname -s)" == Darwin ]] || return 0
  local nsh_dir="$NSH_DIR"
  local current_cargo="" current_ver="" need_override=0 stock_cargo_ready=0
  current_cargo="$(command -v cargo 2>/dev/null || true)"
  if [[ -z "$current_cargo" ]]; then
    need_override=1
  elif ! current_ver="$(cd "$nsh_dir" && "$current_cargo" --version 2>/dev/null)"; then
    need_override=1
  elif [[ "$current_cargo" == *huacnlee* || "$current_ver" == *huacnlee* ]]; then
    need_override=1
  else
    stock_cargo_ready=1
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
      stock_cargo_ready=1
      break
    done
  fi

  if [[ "$stock_cargo_ready" -eq 1 ]] && [[ -z "${AREAL_USE_RUSTUP_CARGO:-}" || "${AREAL_USE_RUSTUP_CARGO}" == "0" ]]; then
    export AREAL_USE_RUSTUP_CARGO=1
  fi

  if [[ -z "${CARGO_TARGET_DIR:-}" ]]; then
    local cargo_home="${CARGO_HOME:-${HOME:+$HOME/.cargo}}"
    if [[ -n "$cargo_home" ]]; then
      export CARGO_TARGET_DIR="$cargo_home/nsh-target"
    fi
  fi
}
prefer_rustup_cargo_for_nsh

if [ "$REQUIRE_NSH" -eq 1 ]; then
  cli="$(nsh --version)"
  compiler="$(cd "$NSH_DIR" && rustc --version)"
  echo "[nsh-smoke] $cli / $compiler"
  if [[ "${cli% (*}" != "nsh 0.11.1" || "${compiler% (*}" != "rustc 1.100.0" ]]; then
    echo "[nsh-smoke] expected nsh 0.11.1 and rustc 1.100.0" >&2
    exit 1
  fi
fi

run_nsh_clean() {
  local subcmd="$1"
  local log_file
  log_file="$(mktemp "${TMPDIR:-/tmp}/areal-nsh-smoke.XXXXXX")"
  trap 'rm -f "$log_file"' RETURN
  set +e
  if [[ "$subcmd" == test && "$SKIP_VISUAL" == 1 && "${AREAL_NSH_FULL_VISUAL:-0}" != 1 ]]; then
    # 本地快检跳过 macOS 视觉矩阵，保留原生单测与全部无头测试。
    (
      cd "$NSH_DIR"
      shopt -s nullglob
      headless_tests=(*.test.ts *.test.tsx tests/*.test.ts tests/*.test.tsx tests/unit/*.test.ts)
      (( ${#headless_tests[@]} > 0 )) || { echo "[nsh-smoke] no headless test files matched" >&2; exit 1; }
      if [[ -x scripts/nsh-cargo ]]; then
        CI=1 NO_COLOR=1 TERM=dumb scripts/nsh.sh test-native &&
          CI=1 NO_COLOR=1 TERM=dumb scripts/nsh.sh test "${headless_tests[@]}"
      else
        CI=1 NO_COLOR=1 TERM=dumb cargo test --locked --manifest-path ext/areal-nsh-native/Cargo.toml &&
          CI=1 NO_COLOR=1 TERM=dumb scripts/nsh.sh test "${headless_tests[@]}"
      fi
    ) >"$log_file" 2>&1
  else
    local -a command=(scripts/nsh.sh "$subcmd" .)
    local use_cold_start=0
    if [[ "$COLD_START" == 1 || "${AREAL_NSH_COLD_START:-}" == "1" ]]; then
      use_cold_start=1
    elif [[ "${AREAL_NSH_COLD_START:-}" != "0" && "${GITHUB_ACTIONS:-}" == "true" ]]; then
      use_cold_start=1
    fi
    if [[ "$REQUIRE_NSH" == 1 && "$subcmd" == test && "$(uname -sm)" == "Darwin arm64" && "$use_cold_start" == 1 ]]; then
      command=(python3 verification/cold-start.py test)
    fi
    (cd "$NSH_DIR" && CI=1 NO_COLOR=1 TERM=dumb "${command[@]}" >"$log_file" 2>&1)
  fi
  local status=$?
  set -e
  # 剥离 TTY 进度条回车覆盖帧，避免刷屏截断真实编译或单测报错。
  python3 - "$log_file" <<'PY'
import re
import sys
from pathlib import Path

raw = Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace")
ansi = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
spinner = re.compile(r"^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+(?:checking|building|testing)\b")
for line in raw.splitlines():
    cleaned = ansi.sub("", line.split("\r")[-1]).rstrip()
    if not cleaned or spinner.match(cleaned):
        continue
    print(cleaned)
PY
  return "$status"
}

node --experimental-transform-types --test \
  "$NSH_DIR/tests/localHostTransport.test.mjs" \
  "$NSH_DIR/tests/domainTransportAndDevLoop.test.mjs"

echo "[nsh-smoke] running nsh check ."
run_nsh_clean check
echo "[nsh-smoke] checking bundled classes"
(cd "$NSH_DIR" && CI=1 scripts/nsh.sh build . -o .nsh/smoke-app)
if [ "$SKIP_VISUAL" -eq 1 ]; then
  echo "[nsh-smoke] running nsh test (headless/unit only; visual matrices skipped, set AREAL_NSH_FULL_VISUAL=1 to force)"
else
  echo "[nsh-smoke] running nsh test ."
fi
run_nsh_clean test
echo "[nsh-smoke] passed"
