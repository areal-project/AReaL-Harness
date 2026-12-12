#!/usr/bin/env bash
# 开发服务器保持运行，使用相同的启动参数和驱动，只有开发宿主应当注册。
set -euo pipefail
bundle="$(cd "${1:?signed app required}" && pwd -P)"
port="${2:?live dev port required}"
server="${3:?server PID required}"
[[ "$port" =~ ^[0-9]+$ && "$server" =~ ^[0-9]+$ ]]
[[ "$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t)" == "$server" ]]
[[ "$(lsof -a -p "$server" -d cwd -Fn | grep '^n')" == "n$(pwd -P)" ]]
codesign --verify --deep --strict "$bundle"
plist="$bundle/Contents/Info.plist"
id=$(plutil -extract CFBundleIdentifier raw "$plist")
[[ "$id" == org.areal.harness.nsh ]]
exe="$bundle/Contents/MacOS/$(plutil -extract CFBundleExecutable raw "$plist")"
sha=$(shasum -a 256 "$exe")
work=$(mktemp -d)
HOME="$work" "$exe" --dev-server "ws://127.0.0.1:$port/ws" >"$work/app.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; rm -rf "$work"' EXIT
identity() {
  kill -0 "$pid"
  [[ "$sha" == "$(shasum -a 256 "$exe")" ]]
  lsof -a -p "$pid" -d txt -Fn | grep -Fx "n$exe"
  if lsof -nP -a -p "$pid" -iTCP -sTCP:LISTEN; then
    echo "unexpected release listener" >&2
    exit 1
  fi
  echo "$pid $id $sha"
}
swift verification/window.swift "$pid" "$exe"
identity
if bash verification/verify.sh attach "$port" "$server" >"$work/attach" 2>&1; then
  echo "unexpected release attach" >&2
  exit 1
fi
cat "$work/attach"
grep -F "no host is connected to the development session on port $port" "$work/attach"
identity
