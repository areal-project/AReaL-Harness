#!/usr/bin/env python3
"""Launcher lifecycle regression tests using isolated executable fixtures."""

import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

LAUNCHER = Path(__file__).resolve().parents[1] / "launch.py"


class LauncherTests(unittest.TestCase):
    def setUp(self):
        # 真实服务使用 Unix socket；系统默认 TMPDIR 在 macOS 上可能超出路径长度上限。
        self.temporary = tempfile.TemporaryDirectory(
            prefix="areal-launch-test-", dir="/tmp" if os.name == "posix" else None
        )
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.data = self.root / "data"
        dispatcher = self.bin / "areal"
        dispatcher.write_text(
            f"#!{sys.executable}\nimport sys, json\nfrom pathlib import Path\n"
            + "if sys.argv[1:3] == ['config', 'show']:\n"
            + f"    print(json.dumps({{'server': {{'data_dir': {str(self.data)!r}}}, 'model': {{'protocol': 'chat-completions'}}}}))\n"
            + "    sys.exit(0)\n"
            + "mode = 'app-server' if sys.argv[1] == 'app-server' else 'interactive'\n"
            + "if mode == 'app-server': del sys.argv[1]\n"
            + f"exec((Path({str(self.root)!r}) / (mode + '.py')).read_text())\n"
        )
        dispatcher.chmod(0o755)
        self.children = []
        self.addCleanup(self.cleanup_children)
        self.fixture("areal-runtime", "sys.stdin.read()")
        self.fixture("areal-runtime-fs", "pass")
        self.fixture("areal-runtime-reaper", "pass")
        self.fixture(
            "app-server",
            """
def publish(path, text):
    # 与真实 Core 一样原子发布，存在即代表完整就绪回执。
    target = Path(path)
    pending = target.with_suffix('.pending')
    pending.write_text(text)
    pending.replace(target)

args = sys.argv[1:]
if '--ready-file' in args:
    time.sleep(0.15)
    publish(args[args.index('--ready-file') + 1], 'ws://127.0.0.1:12345')
if '--ready-metadata-file' in args:
    publish(args[args.index('--ready-metadata-file') + 1], json.dumps({'authFile': '/fixture/auth.json', 'endpoint': 'ws://127.0.0.1:12345'}))
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
while True: time.sleep(0.02)
""",
        )
        self.fixture(
            "interactive",
            """
assert sys.argv[1:3] == ['--endpoint', 'ws://127.0.0.1:12345']
assert sys.argv[3:5] == ['--auth-file', '/fixture/auth.json']
assert sys.argv[5:] == ['--resume=thread-id', '--prompt=-hello with spaces']
print('fixture reply')
""",
        )
        self.command = [
            sys.executable,
            str(LAUNCHER),
            "--bin-dir",
            str(self.bin),
            "--workspace",
            str(self.workspace),
            "--data-dir",
            str(self.data),
            "--model",
            "fixture",
            "--model-endpoint",
            "http://127.0.0.1:1",
            "--tui",
            "--resume",
            "thread-id",
            "--prompt=-hello with spaces",
        ]

    def fixture(self, name, body):
        path = (
            self.root / (name + ".py") if name in ("app-server", "interactive") else self.bin / name
        )
        pid_file = self.root / (name + ".pid")
        path.write_text(
            f"#!{sys.executable}\nimport os, sys, time, signal, json\nfrom pathlib import Path\n"
            + f"Path({str(pid_file)!r}).write_text(str(os.getpid()))\n"
            + body
            + "\n"
        )
        path.chmod(0o755)

    def start(self, command=None):
        child = subprocess.Popen(
            command or self.command,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.children.append(child)
        return child

    def cleanup_children(self):
        for child in self.children:
            if child.poll() is None:
                child.terminate()
                child.communicate(timeout=35)
        # A failed assertion must not leak the fixture processes either.
        for path in self.root.glob("*.pid"):
            try:
                os.kill(int(path.read_text()), signal.SIGKILL)
            except ProcessLookupError:
                pass

    def assert_reaped(self):
        for path in self.root.glob("*.pid"):
            with self.assertRaises(ProcessLookupError, msg=str(path)):
                os.kill(int(path.read_text()), 0)

    def wait_for(self, path, child):
        deadline = time.monotonic() + 5
        while not path.exists():
            self.assertIsNone(child.poll())
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.02)

    def failure(self, stderr):
        reports = [json.loads(line) for line in stderr.splitlines() if line.startswith("{")]
        return next(record for record in reports if record.get("state") == "failed")

    def stopping(self):
        lines = next(self.data.glob("launch-*.log")).read_text().splitlines()
        reports = [json.loads(line) for line in lines if line.startswith("{")]
        return next(record for record in reports if record.get("state") == "stopping")

    def test_local_success_forwards_args_and_reaps_services(self):
        child = self.start()
        out, err = child.communicate(timeout=10)
        self.assertEqual(child.returncode, 0, err)
        self.assertEqual(out.strip(), "fixture reply")
        self.assertEqual(self.stopping()["observedExits"], [{"role": "tui", "exitCode": 0}])
        self.assert_reaped()

    def test_ssh_agent_environment_reaches_only_full_access_runtime(self):
        report = self.root / "runtime-environment.json"
        self.fixture(
            "areal-runtime",
            f"""
Path({str(report)!r}).write_text(json.dumps({{
    'socket': os.environ.get('SSH_AUTH_SOCK'),
    'model_key': os.environ.get('MODEL_KEY'),
    'git_token': os.environ.get('GITHUB_TOKEN'),
}}))
sys.stdin.read()
""",
        )
        socket = str(self.root / "synthetic agent.sock")
        for profile in ["full-access", "native"]:
            with self.subTest(profile=profile):
                child = subprocess.Popen(
                    [*self.command, "--sandbox-profile", profile, "--allow-network"],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    env={
                        **os.environ,
                        "SSH_AUTH_SOCK": socket,
                        "MODEL_KEY": "synthetic-model-secret",
                        "GITHUB_TOKEN": "synthetic-git-secret",
                    },
                )
                self.children.append(child)
                _, err = child.communicate(timeout=10)
                self.assertEqual(child.returncode, 0, err)
                observed = json.loads(report.read_text())
                self.assertEqual(observed["socket"], socket if profile == "full-access" else None)
                self.assertIsNone(observed["model_key"])
                self.assertIsNone(observed["git_token"])
                self.assert_reaped()

    def test_startup_failure_reports_diagnostics_and_reaps_runtime(self):
        self.fixture(
            "app-server",
            "print('fixture startup failure', file=sys.stderr); sys.exit(7)",
        )
        child = self.start()
        _, err = child.communicate(timeout=10)
        self.assertNotEqual(child.returncode, 0)
        self.assertIn("fixture startup failure", err)
        report = self.failure(err)
        self.assertEqual((report["phase"], report["trigger"]), ("startup", "childExit"))
        self.assertIn({"role": "core", "exitCode": 7}, report["observedExits"])
        self.assertFalse((self.root / "interactive.pid").exists())
        self.assert_reaped()

    def test_owned_interactive_prompt_is_forwarded_after_option_terminator(self):
        self.fixture("interactive", "assert sys.argv[-2:] == ['--', '-initial with spaces']")
        child = self.start([*self.command[:-1], "--initial-prompt=-initial with spaces"])
        _, err = child.communicate(timeout=10)
        self.assertEqual(child.returncode, 0, err)
        self.assert_reaped()

    def test_client_failure_reaps_services(self):
        self.fixture("interactive", "sys.exit(3)")
        child = self.start()
        _, err = child.communicate(timeout=10)
        self.assertNotEqual(child.returncode, 0)
        report = self.failure(err)
        self.assertEqual(report["observedExits"], [{"role": "tui", "exitCode": 3}])
        self.assertEqual((report["phase"], report["trigger"]), ("running", "childExit"))
        self.assertEqual(self.stopping()["observedAtMs"], report["observedAtMs"])
        self.assertIsInstance(report["observedAtMs"], int)
        self.assertIsInstance(report["settledAtMs"], int)
        core = next(row for row in report["cleanup"] if row["role"] == "core")
        self.assertTrue(core["terminationRequested"])
        self.assertNotIn("-hello with spaces", json.dumps(report))
        self.assert_reaped()

    def test_service_zero_before_active_tui_is_not_success(self):
        self.fixture("interactive", "while True: time.sleep(0.02)")
        self.fixture(
            "areal-runtime",
            f"while not Path({str(self.root / 'interactive.pid')!r}).exists(): time.sleep(0.01)",
        )
        child = self.start()
        _, err = child.communicate(timeout=10)
        self.assertNotEqual(child.returncode, 0, err)
        report = self.failure(err)
        self.assertEqual(report["observedExits"], [{"role": "runtime", "exitCode": 0}])
        self.assertIn("runtime (exit 0)", report["reason"])
        self.assertNotIn("tui (signal", report["reason"])
        self.assert_reaped()

    def test_runtime_signal_and_numeric_exit_137_stay_distinct(self):
        self.fixture("interactive", "while True: time.sleep(0.02)")
        for body, expected in (
            ("os.kill(os.getpid(), signal.SIGKILL)", {"signal": int(signal.SIGKILL)}),
            ("sys.exit(137)", {"exitCode": 137}),
        ):
            with self.subTest(expected=expected):
                marker = self.root / "interactive.pid"
                marker.unlink(missing_ok=True)
                self.fixture(
                    "areal-runtime",
                    f"while not Path({str(marker)!r}).exists(): time.sleep(0.01)\n{body}",
                )
                child = self.start()
                _, err = child.communicate(timeout=10)
                self.assertNotEqual(child.returncode, 0, err)
                self.assertEqual(
                    self.failure(err)["observedExits"], [{"role": "runtime", **expected}]
                )
                self.assert_reaped()

    def test_tui_success_does_not_hide_later_runtime_cleanup_failure(self):
        self.fixture("areal-runtime", "sys.stdin.read(); sys.exit(19)")
        child = self.start()
        _, err = child.communicate(timeout=10)
        self.assertNotEqual(child.returncode, 0, err)
        report = self.failure(err)
        self.assertEqual(report["observedExits"], [{"role": "tui", "exitCode": 0}])
        self.assertIn("during cleanup: runtime (exit 19)", report["reason"])
        runtime = next(row for row in report["cleanup"] if row["role"] == "runtime")
        self.assertFalse(runtime["terminationRequested"])
        self.assert_reaped()

    def test_signal_and_exit_code_in_same_poll_have_no_implied_order(self):
        # 暂停本次启动的 launcher，确认两个子进程都已退出才恢复观察。
        self.fixture("interactive", "while True: time.sleep(0.02)")
        child = self.start()
        self.wait_for(self.root / "interactive.pid", child)
        pids = [
            int((self.root / (name + ".pid")).read_text()) for name in ["interactive", "app-server"]
        ]
        # macOS Rust launcher 还要等它拥有的中转进程收到真实子进程的退出回执。
        native_parents = subprocess.check_output(
            ["ps", "-o", "ppid=", "-p", ",".join(map(str, pids))], text=True
        ).split()
        observed_pids = set(pids) | {int(pid) for pid in native_parents if int(pid) != child.pid}
        child.send_signal(signal.SIGSTOP)
        try:
            _, stopped = os.waitpid(child.pid, os.WUNTRACED)
            self.assertTrue(os.WIFSTOPPED(stopped))
            os.kill(pids[0], signal.SIGKILL)
            os.kill(pids[1], signal.SIGTERM)
            deadline = time.monotonic() + 5
            while True:
                processes = subprocess.run(
                    ["ps", "-o", "stat=", "-p", ",".join(map(str, observed_pids))],
                    text=True,
                    capture_output=True,
                    check=False,
                )
                self.assertIn(processes.returncode, (0, 1))
                if all(state.startswith("Z") for state in processes.stdout.split()):
                    break
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.01)
        finally:
            child.send_signal(signal.SIGCONT)
        _, err = child.communicate(timeout=10)
        report = self.failure(err)
        self.assertIn({"role": "tui", "signal": int(signal.SIGKILL)}, report["observedExits"])
        self.assertIn({"role": "core", "exitCode": 0}, report["observedExits"])
        self.assert_reaped()

    def test_startup_timeout_has_no_invented_process_exit(self):
        self.fixture("app-server", "while True: time.sleep(0.02)")
        child = self.start([*self.command, "--startup-timeout", "0.2"])
        _, err = child.communicate(timeout=10)
        self.assertNotEqual(child.returncode, 0, err)
        report = self.failure(err)
        self.assertEqual((report["phase"], report["trigger"]), ("startup", "startupTimeout"))
        self.assertEqual(report["observedExits"], [])
        self.assert_reaped()

    def test_signal_reaps_client_and_services(self):
        self.fixture("interactive", "while True: time.sleep(0.02)")
        child = self.start()
        self.wait_for(self.root / "interactive.pid", child)
        child.terminate()
        _, err = child.communicate(timeout=10)
        self.assertEqual(child.returncode, 0, err)
        observed = self.stopping()
        self.assertEqual((observed["phase"], observed["trigger"]), ("running", "launcherSignal"))
        self.assertEqual(observed["launcherSignal"], signal.SIGTERM)
        self.assertEqual(observed["observedExits"], [])
        self.assert_reaped()

    def test_signal_during_startup_reaps_services(self):
        self.fixture("app-server", "while True: time.sleep(0.02)")
        child = self.start()
        self.wait_for(self.root / "app-server.pid", child)
        child.terminate()
        child.communicate(timeout=10)
        self.assertFalse((self.root / "interactive.pid").exists())
        self.assert_reaped()

    def test_lost_parent_during_startup_is_distinct_from_child_exit(self):
        child = self.start([*self.command, "--parent-pid", "0"])
        _, err = child.communicate(timeout=10)
        self.assertEqual(child.returncode, 0, err)
        observed = self.stopping()
        self.assertEqual((observed["phase"], observed["trigger"]), ("startup", "ownerLost"))
        self.assertEqual(observed["observedExits"], [])
        self.assertFalse((self.root / "interactive.pid").exists())
        self.assert_reaped()

    def test_lost_parent_does_not_hide_an_already_expired_startup(self):
        self.fixture("app-server", "while True: time.sleep(0.02)")
        child = self.start([*self.command, "--parent-pid", "0", "--startup-timeout", "0.000000001"])
        _, err = child.communicate(timeout=10)
        self.assertNotEqual(child.returncode, 0, err)
        report = self.failure(err)
        self.assertEqual((report["phase"], report["trigger"]), ("startup", "startupTimeout"))
        self.assertTrue(report["startupDeadlineReached"])
        self.assertTrue(report["ownerLost"])
        self.assertEqual(report["observedExits"], [])
        self.assert_reaped()

    def test_explicit_server_mode_keeps_running_without_client(self):
        child = self.start(self.command[: self.command.index("--tui")])
        self.wait_for(self.root / "app-server.pid", child)
        time.sleep(0.1)
        self.assertIsNone(child.poll())
        self.assertFalse((self.root / "interactive.pid").exists())
        child.terminate()
        _, err = child.communicate(timeout=10)
        self.assertEqual(child.returncode, 0, err)
        self.assert_reaped()

    def test_stderr_reader_closing_does_not_interrupt_owned_shutdown(self):
        ready = self.root / "service-ready.json"
        child = self.start(
            [*self.command[: self.command.index("--tui")], "--ready-metadata-file", str(ready)]
        )
        self.wait_for(ready, child)
        child.stderr.close()
        child.stderr = None
        child.terminate()
        child.communicate(timeout=10)
        self.assertEqual(child.returncode, 0)
        self.assert_reaped()

    def test_full_stderr_pipe_does_not_block_owned_shutdown(self):
        ready = self.root / "service-ready-full-stderr.json"
        # Core 立即发布就绪文件，刻意撞上 launcher 写 PID 的 100ms 背压窗口，验证信号在子进程启动前已注册。
        self.fixture(
            "app-server",
            """
def publish(path, text):
    target = Path(path)
    pending = target.with_suffix('.pending')
    pending.write_text(text)
    pending.replace(target)

args = sys.argv[1:]
if '--ready-file' in args:
    publish(args[args.index('--ready-file') + 1], 'ws://127.0.0.1:12345')
if '--ready-metadata-file' in args:
    publish(args[args.index('--ready-metadata-file') + 1], json.dumps({'authFile': '/fixture/auth.json', 'endpoint': 'ws://127.0.0.1:12345'}))
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
while True: time.sleep(0.02)
""",
        )
        read_fd, write_fd = os.pipe()
        self.addCleanup(lambda: os.close(read_fd))
        try:
            # 填满匿名管道后还原阻塞模式，模拟调用方保持 stderr 读端打开但停止读取的背压场景。
            os.set_blocking(write_fd, False)
            chunk = b"x" * 4096
            while True:
                try:
                    os.write(write_fd, chunk)
                except BlockingIOError:
                    break
            os.set_blocking(write_fd, True)
            child = subprocess.Popen(
                [
                    *self.command[: self.command.index("--tui")],
                    "--ready-metadata-file",
                    str(ready),
                ],
                stdout=subprocess.DEVNULL,
                stderr=write_fd,
            )
            self.children.append(child)
        finally:
            os.close(write_fd)
        self.wait_for(ready, child)
        child.terminate()
        self.assertEqual(child.wait(timeout=10), 0)
        self.assertFalse(ready.exists())
        self.assert_reaped()

    def test_full_stderr_pipe_does_not_block_abnormal_exit(self):
        ready = self.root / "service-ready-abnormal-full-stderr.json"
        self.fixture(
            "app-server",
            """
def publish(path, text):
    target = Path(path)
    pending = target.with_suffix('.pending')
    pending.write_text(text)
    pending.replace(target)

args = sys.argv[1:]
if '--ready-file' in args:
    publish(args[args.index('--ready-file') + 1], 'ws://127.0.0.1:12345')
if '--ready-metadata-file' in args:
    publish(args[args.index('--ready-metadata-file') + 1], json.dumps({'authFile': '/fixture/auth.json', 'endpoint': 'ws://127.0.0.1:12345'}))
time.sleep(0.05)
sys.exit(1)
""",
        )
        read_fd, write_fd = os.pipe()
        self.addCleanup(lambda: os.close(read_fd))
        try:
            os.set_blocking(write_fd, False)
            chunk = b"x" * 4096
            while True:
                try:
                    os.write(write_fd, chunk)
                except BlockingIOError:
                    break
            os.set_blocking(write_fd, True)
            child = subprocess.Popen(
                [
                    *self.command[: self.command.index("--tui")],
                    "--ready-metadata-file",
                    str(ready),
                ],
                stdout=subprocess.DEVNULL,
                stderr=write_fd,
            )
            self.children.append(child)
        finally:
            os.close(write_fd)
        self.assertEqual(child.wait(timeout=10), 1)
        self.assertFalse(ready.exists())
        self.assert_reaped()

    def test_startup_cancellation_reaps_writer_before_removing_ready_directory(self):
        marker = self.root / "handler-installed"
        witness = self.root / "ready-directory-survived"
        self.fixture(
            "app-server",
            f"""
ready = Path(sys.argv[sys.argv.index('--ready-file') + 1])
def stop(*_):
    time.sleep(0.05)
    ready.write_text('late startup result')
    Path({str(witness)!r}).write_text('writer stopped before cleanup')
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
Path({str(marker)!r}).touch()
while True: time.sleep(0.02)
""",
        )
        child = self.start()
        self.wait_for(marker, child)
        child.terminate()
        _, err = child.communicate(timeout=10)
        self.assertEqual(child.returncode, 0, err)
        self.assertTrue(witness.exists(), err)
        self.assert_reaped()


if __name__ == "__main__":
    unittest.main()
