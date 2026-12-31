"""Exercise the product foreground endpoint and its real sandbox deployment."""

import http.server
import json
import os
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path


class EndpointTests(unittest.TestCase):
    def test_foreground_command(self):
        requests = []
        samples = []

        def runtimes():
            # macOS may reparent the daemon when the temporary starter exits.
            rows = subprocess.check_output(["ps", "-axo", "pid=,args="], text=True)
            return {
                int(parts[0])
                for line in rows.splitlines()
                if len(parts := line.split(None, 1)) == 2
                and "areal-runtime " in parts[1]
                and f"--workspace {workspace} " in parts[1]
            }

        class Model(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                samples.append(runtimes())
                tool = len(requests) <= 2
                delta = (
                    {
                        "tool_calls": [
                            {
                                "index": 0,
                                "id": f"call-{len(requests)}",
                                "type": "function",
                                "function": {
                                    "name": "run_command",
                                    "arguments": json.dumps(
                                        {"argv": ["/bin/echo", f"wave3-tool-{len(requests)}"]}
                                    ),
                                },
                            }
                        ]
                    }
                    if tool
                    else {"content": "Done"}
                )
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                for part, reason in [(delta, None), ({}, "tool_calls" if tool else "stop")]:
                    self.wfile.write(
                        b"data: "
                        + json.dumps(
                            {"choices": [{"index": 0, "delta": part, "finish_reason": reason}]}
                        ).encode()
                        + b"\n\n"
                    )
                self.wfile.write(b"data: [DONE]\n\n")

        with (
            tempfile.TemporaryDirectory() as d,
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model) as server,
        ):
            root = Path(d).resolve()
            workspace = root / "workspace"
            workspace.mkdir()
            model = root / "config.toml"
            model.write_text(
                f'schema_version=1\n[model]\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:{server.server_port}/v1/chat/completions"\n'
            )
            threading.Thread(target=server.serve_forever, daemon=True).start()
            binary = Path(
                os.environ.get(
                    "AREAL_TEST_BIN", Path(__file__).resolve().parents[2] / "target/debug/areal"
                )
            ).resolve()
            self.assertTrue(binary.is_file(), "run make build first")
            ready = root / "ready"
            env = {
                "HOME": d,
                "PATH": "/usr/bin:/bin",
                **{
                    key: str(root / key)
                    for key in (
                        "AREAL_HARNESS_SERVICE_HOME",
                        "AREAL_HARNESS_HOME",
                        "AREAL_CORE_HOME",
                        "AREAL_GUI_USER_DATA",
                    )
                },
            }
            service = subprocess.Popen(
                [
                    binary,
                    "serve",
                    "--config",
                    model,
                    "--data-dir",
                    root / "data",
                    "--listen",
                    "127.0.0.1:0",
                    "--workspace",
                    workspace,
                    "--sandbox-profile",
                    "native",
                    "--allow-write",
                    "--ready-file",
                    ready,
                    "--permissions",
                    "YOLO",
                ],
                env=env,
            )
            try:
                deadline = time.monotonic() + 15
                while not ready.exists():
                    self.assertIsNone(service.poll())
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.05)
                result = subprocess.run(
                    [
                        binary,
                        "exec",
                        "--no-session-name",
                        "--model",
                        "fixture:fixture",
                        "--endpoint",
                        ready.read_text().strip(),
                        "--auth-file",
                        root / "data/security/auth.json",
                        "hello",
                    ],
                    cwd=workspace,
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=35,
                )
                self.assertEqual(result.returncode, 0, result.stderr[:450])
                self.assertIn("Done", result.stdout)
                self.assertEqual(len(requests), 3)
                self.assertEqual(samples[0], set())
                self.assertEqual(len(samples[1]), 1)
                self.assertEqual(samples[2], samples[1])
                for index in (1, 2):
                    reply = str(requests[index]["messages"][-1])
                    self.assertIn(f"wave3-tool-{index}", reply)
                    self.assertIn('"commandStatus":"succeeded"', reply)
            finally:
                service.terminate()
                try:
                    service.wait(timeout=12)
                except subprocess.TimeoutExpired:
                    service.kill()
                    service.wait()
                    raise
                finally:
                    server.shutdown()
            self.assertEqual(service.returncode, 0)
            self.assertEqual(runtimes(), set())
