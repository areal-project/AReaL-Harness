"""Run the real macOS WebKit gate against two disposable loopback listeners."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import subprocess
import tempfile
import threading

hosts = ["127.0.0.1", "[::ffff:0.0.0.0]", "[::ffff:0:0]", "a_b.localhost", "a~b.localhost"]
hits = []


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        hits.append((self.server.server_port, self.path))
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        if self.path == "/":
            self.wfile.write(f"""<script>
            function connect(target) {{
              const socket = new WebSocket('ws://' + target + '/socket');
              return new Promise(resolve => socket.onerror = socket.onopen = resolve);
            }}
            const requests = [fetch('/allowed'), connect(location.host)];
            for (const host of {json.dumps(hosts)}) {{
              const target = host + ':{protected.server_port}';
              requests.push(fetch('http://' + target + '/denied', {{mode:'no-cors'}}));
              requests.push(connect(target));
            }}
            Promise.allSettled(requests).then(() => document.title='settled');
            </script>""".encode())

    def log_message(self, *args):
        pass


with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as protected, ThreadingHTTPServer(
    ("127.0.0.1", 0), Handler
) as dev, tempfile.TemporaryDirectory() as tmp:
    for listener in (protected, dev):
        threading.Thread(target=listener.serve_forever, daemon=True).start()
    exe = Path(tmp) / "SlotTests"
    subprocess.run(
        ["xcrun", "clang", "-fobjc-arc", "-fblocks", "-framework", "AppKit",
         "-framework", "WebKit", "-framework", "Security", "-lsqlite3",
         Path(__file__).with_name("SlotTests.m"), "-o", exe],
        check=True,
    )
    subprocess.run([exe, str(protected.server_port), str(dev.server_port), *hosts], check=True)
    assert (dev.server_port, "/allowed") in hits, hits
    assert (dev.server_port, "/socket") in hits, hits
    assert not any(port == protected.server_port for port, _ in hits), hits
    print("PASS dev document, fetch and WebSocket upgrade request, zero protected hits for", hosts)
