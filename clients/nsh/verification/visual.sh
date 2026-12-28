#!/usr/bin/env bash
set -euo pipefail
mkdir -p .nsh/visual
out=$(mktemp -d "$PWD/.nsh/visual/run-XXXXXXXX")
# 每次只读本轮的空目录。并发启动时拒绝复用另一个测试的截图。
mkdir .nsh/visual/capture
# 启动隔离本地受控 HTTP 页面，消除视觉矩阵对公网的依赖并验证裸地址 127.0.0.1:<port>/demo 真实提交。
port_file="$out/browse-port"
browse_host="127.0.0.1"
python3 - "$port_file" "$browse_host" <<'PY' &
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_GET(self):
        if self.path == "/tasks":
            self.send_response(302)
            self.send_header("Location", "/tasks")
            self.end_headers()
            return
        if self.path == "/__visual_ping":
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(b"areal-visual-ok")
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(
            b"""<!doctype html><html><head><title>AReaL Local Fixture</title></head>
            <body style="font-family:-apple-system,sans-serif;margin:0;padding:28px;background:#ffffff;color:#1a1c1f">
            <h2 style="margin:0 0 8px;font-size:20px">AReaL Local Fixture</h2>
            <p style="margin:0;color:#535557;font-size:14px">Deterministic offline loopback page loaded via normalized bare 127.0.0.1 address.</p>
            </body></html>"""
        )

bind_host = sys.argv[2]
server = None
for port in range(48190, 48210):
    try:
        server = ThreadingHTTPServer((bind_host, port), Handler)
        break
    except OSError:
        continue
if server is None:
    raise RuntimeError(f"no free loopback port in 48190..48209 on {bind_host} for visual fixture")
Path(sys.argv[1]).write_text(str(server.server_port))
server.serve_forever()
PY
browse_pid=$!
cleanup_visual() {
  kill "$browse_pid" 2>/dev/null || true
  wait "$browse_pid" 2>/dev/null || true
  if [[ -d .nsh/visual/capture ]]; then
    mv .nsh/visual/capture "$out/frames"
  fi
}
trap cleanup_visual EXIT
for _ in $(seq 1 50); do
  [[ -s "$port_file" ]] && break
  sleep 0.05
done
test -s "$port_file"
browse_port=$(tr -d '[:space:]' < "$port_file")
[[ "$browse_port" =~ ^[0-9]+$ ]]
# nsh test 运行时会按生产 nsh.json capabilities.process.env 过滤未白名单环境变量；
# 同步导出环境变量并在本轮隔离目录生成薄包装入口，将实际监听地址与端口注入 VisualMatrix.test.tsx（不改动生产清单）。
runner_rel=".nsh/visual/$(basename "$out")/run-matrix.test.tsx"
cat > "$runner_rel" <<EOF
import "../../../tests/visual/VisualMatrix.test.tsx";
const visualGlobals = globalThis as Record<string, unknown>;
visualGlobals.__AREAL_NSH_VISUAL_BROWSE_HOST__ = "${browse_host}";
visualGlobals.__AREAL_NSH_VISUAL_BROWSE_PORT__ = "${browse_port}";
visualGlobals.__AREAL_NSH_VISUAL_ENTRY_PREFIX__ = "../../../tests/visual/";
EOF
AREAL_NSH_VISUAL_BROWSE_HOST="$browse_host" \
  AREAL_NSH_VISUAL_BROWSE_PORT="$browse_port" \
  scripts/nsh.sh test --target macos --headless "$runner_rel"
mv .nsh/visual/capture "$out/frames"
kill "$browse_pid" 2>/dev/null || true
wait "$browse_pid" 2>/dev/null || true
trap - EXIT
