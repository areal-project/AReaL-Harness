"""Exercise native WebKit with loopback-only, counted effects."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import hashlib
import json
import sys
import subprocess
import tempfile
import threading
import time

effects = []

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/slow.js":
            time.sleep(0.35)
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript")
            self.end_headers()
            self.wfile.write(b'document.querySelector("button").textContent = "Dialog"')
            return
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location","https://outside.invalid/")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        if self.path == "/frame":
            self.wfile.write(b'<body style="background:red">private</body>')
            return
        self.wfile.write(f"""<style>button{{width:120px;height:50px}}</style>
            <input id=otp autocomplete=one-time-code style="position:absolute;top:100px;left:0px" value=123456>
            <button onclick="alert('hi')">Loading</button><input id=safe>
            <form action=/commit method=post><button>Commit</button></form>
            <form action=/fail method=post><button>Fail</button></form>
            <a href="https://outside.invalid/">External</a><a href="#section2">Section</a><span id=section2></span>
            <iframe id=frame style="position:absolute;top:220px;left:0px" src="http://127.0.0.1:{other.server_port}/frame"></iframe>
            <script src="/slow.js"></script>""".encode())

    def do_POST(self):
        if self.path.startswith("/areal/blobs?"):
            data = self.rfile.read(int(self.headers["Content-Length"]))
            assert data.startswith(b"\x89PNG") and "itemId=item" in self.path
            self.send_response(201)
            self.send_header("Content-Type","application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"uri":"areal://blob/"+hashlib.sha256(data).hexdigest(),
                "sizeBytes":len(data),"mimeType":"image/png"}).encode())
            return
        effects.append(self.path)
        if self.path == "/fail":
            self.send_response(303)
            self.send_header("Location","http://127.0.0.1:1/refused")
            self.end_headers()
        else:
            self.do_GET()

    def log_message(self, *args):
        pass

with ThreadingHTTPServer(("127.0.0.1",0),Handler) as server, ThreadingHTTPServer(("127.0.0.1",0),Handler) as other, tempfile.TemporaryDirectory() as tmp:
    for listener in (server,other):
        threading.Thread(target=listener.serve_forever,daemon=True).start()
    exe = Path(tmp) / "agent"
    subprocess.run(["xcrun","clang","-fobjc-arc","-fblocks","-framework","AppKit","-framework","WebKit","-framework","CoreGraphics","-framework","Security","-lsqlite3",Path(__file__).with_name("AgentTests.m"),Path(__file__).resolve().parents[1] / "src" / "CookieImport.m","-o",exe],check=True)
    subprocess.run([*([Path(".agents/scripts/local-test-runner.sh")] if Path(".agents/scripts/local-test-runner.sh").exists() else []),exe,f"http://127.0.0.1:{server.server_port}/",*sys.argv[1:]],check=True)
    if "--provider" in sys.argv:
        sys.exit(0)
    assert effects == ["/commit","/fail"], effects
    print("PASS counted POST", effects)
