"""Run the real macOS WebKit gate against two disposable loopback listeners."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import tempfile
import threading

hits = []


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        hits.append((self.server.server_port, self.path))
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        if self.path == "/":
            self.wfile.write(f"""<script>
            const socket = new WebSocket('ws://127.0.0.1:{protected.server_port}/socket');
            const ws = new Promise(resolve => socket.onerror = socket.onopen = resolve);
            Promise.allSettled([ws,fetch('/allowed'),
              fetch('http://127.0.0.1:{protected.server_port}/denied',{{mode:'no-cors'}})])
              .then(() => document.title='settled')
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
         "-framework", "WebKit", Path(__file__).with_name("SlotTests.m"), "-o", exe],
        check=True,
    )
    subprocess.run([exe, str(protected.server_port), str(dev.server_port)], check=True)
    assert (dev.server_port, "/allowed") in hits, hits
    assert not any(port == protected.server_port for port, _ in hits), hits
    print("PASS dev document and fetch, zero Host HTTP or WebSocket requests")
