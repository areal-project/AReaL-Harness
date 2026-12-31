#!/usr/bin/env bash
# 所有实窗步骤仅针对离线样本，绝不自动发现或替换其他开发会话。
set -euo pipefail
cd "$(dirname "$0")/.."
unset AREAL_NSH_TICKET_FILE
native=ext/areal-nsh-native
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
    for workspace in .nsh/rust-describe .nsh/rust; do
      scripts/nsh.sh verify-graph "$workspace/Cargo.toml"
    done
    ;;
  mutations) shift; exec node verification/run-mutation-benchmark.mjs "$@" ;;
  l1) shift; exec node verification/l1-real-host.mjs "$@" ;;
  cold-start) python3 verification/cold-start.py ;;
  release) bash verification/release.sh "$2" "$3" "$4" ;;
  rust|rust-tests)
    uds=(--locked --manifest-path ../../Cargo.toml -p areal-client-transport --no-default-features --features uds)
    cargo clippy "${uds[@]}" --tests -- -D warnings
    cargo test "${uds[@]}"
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
    retargeted=(Path(".nsh") / f"nsh-longbridge-{rev[:12]}-0.12.0" / "Cargo.toml").resolve()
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
if cores != [("0.12.0","registry+https://github.com/rust-lang/crates.io-index")]:
    sys.exit("unexpected nsh-core graph")'
      cargo build --locked --manifest-path "$manifest"
      cargo test --locked --manifest-path "$manifest"
    done
    if [[ "$1" == rust-tests ]]; then exit 0; fi
    manifest="$native/Cargo.toml"
    cargo build --release --locked --manifest-path "$manifest"
    cargo tree --locked --manifest-path "$manifest" -e normal,build,features >"$work/tree"
    target="$(cargo metadata --locked --format-version 1 --no-deps --manifest-path "$manifest" |
      python3 -c 'import json,sys;print(json.load(sys.stdin)["target_directory"])')"
    nm "$target/release/libareal_nsh_native.rlib" >"$work/symbols"
    test -s "$work/symbols"
    if grep -Ei 'nsh[-_](testing|agent|dev|inspector)|ui[-_]probe|feature "(agent|testing|dev-protocol)"' "$work/tree" "$work/symbols"; then
      echo "unexpected debug dependency or symbol" >&2
      exit 1
    fi
    if cargo build --release --locked --manifest-path "$manifest" --features ui-probe >"$work/rejected" 2>&1; then
      echo "unexpected ui-probe feature" >&2
      exit 1
    fi
    grep -E 'does not (contain|have).*feature.*ui-probe' "$work/rejected"
    ;;
  host|browser)
    : "${AREAL_TEST_BIN_DIR:?set the absolute directory of the matching areal build}"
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
    cargo build --locked --manifest-path verification/Cargo.toml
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
