"""local-cargo.py 双槽非饥饿 flock 信号量单元测试。"""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
LOCAL_CARGO = ROOT / "scripts/local-cargo.py"


def _load_local_cargo():
    spec = importlib.util.spec_from_file_location("areal_local_cargo", LOCAL_CARGO)
    if spec is None or spec.loader is None:
        raise RuntimeError("failed to load scripts/local-cargo.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _write_executable(path: Path, content: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    path.chmod(0o755)
    return path


class LocalCargoSemaphoreTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="areal-build-lock-test-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.lock_prefix = str(self.tmp / "heavy-build.lock")
        self.bin_dir = self.tmp / "bin"
        self.active_dir = self.tmp / "active"
        self.active_dir.mkdir()
        self.events_log = self.tmp / "events.log"
        # 假 cargo：进入时创建活跃标记并采样并发数，退出前删除标记。
        _write_executable(
            self.bin_dir / "cargo",
            f"""#!{sys.executable}
import os, pathlib, sys, time
active_dir = pathlib.Path(os.environ["TEST_ACTIVE_DIR"])
events_log = pathlib.Path(os.environ["TEST_EVENTS_LOG"])
job_id = os.environ["TEST_JOB_ID"]
sleep_s = float(os.environ.get("TEST_SLEEP_S", "0.25"))
marker = active_dir / f"{{job_id}}.{{os.getpid()}}"
marker.write_text("1", encoding="utf-8")
try:
    count = len(list(active_dir.iterdir()))
    with events_log.open("a", encoding="utf-8") as fh:
        fh.write(f"enter {{job_id}} active={{count}}\\n")
    time.sleep(sleep_s)
    count_end = len(list(active_dir.iterdir()))
    with events_log.open("a", encoding="utf-8") as fh:
        fh.write(f"exit {{job_id}} active={{count_end}}\\n")
finally:
    marker.unlink(missing_ok=True)
""",
        )

    def _base_env(self, **extra: str) -> dict[str, str]:
        env = {
            "PATH": f"{self.bin_dir}:/usr/bin:/bin",
            "AREAL_DISABLE_SCCACHE": "1",
            "AREAL_BUILD_LOCK_PREFIX": self.lock_prefix,
            "TEST_ACTIVE_DIR": str(self.active_dir),
            "TEST_EVENTS_LOG": str(self.events_log),
            "CI": "",
            "GITHUB_ACTIONS": "",
        }
        env.update(extra)
        return env

    def _wait_for_active(self, expected: int, timeout_s: float = 5.0) -> None:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if len(list(self.active_dir.iterdir())) >= expected:
                return
            time.sleep(0.02)
        self.fail(
            f"timed out waiting for {expected} active holders; found {list(self.active_dir.iterdir())}"
        )

    def test_should_use_build_lock_respects_env_overrides_and_ci(self):
        mod = _load_local_cargo()
        self.assertTrue(mod.should_use_build_lock({}))
        self.assertFalse(mod.should_use_build_lock({"AREAL_BUILD_LOCK": "0"}))
        self.assertFalse(mod.should_use_build_lock({"AREAL_BUILD_LOCK": "false"}))
        self.assertFalse(mod.should_use_build_lock({"CI": "true"}))
        self.assertFalse(mod.should_use_build_lock({"GITHUB_ACTIONS": "true"}))
        # 本地 smoke.sh 为关闭彩色输出设置的 CI=1 不应误绕过本机 2 槽限流。
        self.assertTrue(mod.should_use_build_lock({"CI": "1"}))
        self.assertTrue(mod.should_use_build_lock({"CI": "true", "AREAL_BUILD_LOCK": "1"}))
        self.assertFalse(mod.should_use_build_lock({"_AREAL_BUILD_LOCK_HELD": "1"}))
        self.assertEqual(mod.parse_build_slots({}), 2)
        self.assertEqual(mod.parse_build_slots({"AREAL_BUILD_SLOTS": "3"}), 3)
        self.assertEqual(mod.parse_build_slots({"AREAL_BUILD_SLOTS": "0"}), 2)
        self.assertEqual(mod.parse_build_slots({"AREAL_BUILD_SLOTS": "invalid"}), 2)

    def test_two_slot_semaphore_caps_concurrency_at_two_without_starvation(self):
        procs = [
            subprocess.Popen(
                [sys.executable, str(LOCAL_CARGO), "build"],
                env=self._base_env(TEST_JOB_ID=f"job-{i}", TEST_SLEEP_S="0.25"),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for i in range(5)
        ]
        for proc in procs:
            _, stderr = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 0, stderr)

        lines = self.events_log.read_text(encoding="utf-8").splitlines()
        observed = [int(line.split("active=")[1]) for line in lines]
        self.assertEqual(len([line for line in lines if line.startswith("enter ")]), 5)
        self.assertLessEqual(max(observed), 2, lines)
        self.assertEqual(max(observed), 2, f"expected both slots to be utilized: {lines}")

    def test_slot_releases_on_sigkill_crash(self):
        holders = [
            subprocess.Popen(
                [sys.executable, str(LOCAL_CARGO), "build"],
                env=self._base_env(TEST_JOB_ID=f"hold-{i}", TEST_SLEEP_S="10"),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            for i in range(2)
        ]
        self.addCleanup(lambda: [p.kill() for p in holders if p.poll() is None])
        self._wait_for_active(2)

        waiter = subprocess.Popen(
            [sys.executable, str(LOCAL_CARGO), "build"],
            env=self._base_env(TEST_JOB_ID="waiter", TEST_SLEEP_S="0.05"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(lambda: waiter.kill() if waiter.poll() is None else None)
        time.sleep(0.15)
        self.assertIsNone(waiter.poll(), "3rd build must wait while both slots are held")

        # SIGKILL 杀死其中一个包装进程，内核必须立即回收 flock 槽位让等待者通过。
        os.kill(holders[0].pid, signal.SIGKILL)
        holders[0].wait(timeout=5)

        _, stderr = waiter.communicate(timeout=5)
        self.assertEqual(waiter.returncode, 0, stderr)
        holders[1].terminate()
        holders[1].wait(timeout=5)

    def test_bypass_when_disabled_or_in_ci(self):
        holders = [
            subprocess.Popen(
                [sys.executable, str(LOCAL_CARGO), "build"],
                env=self._base_env(TEST_JOB_ID=f"hold-{i}", TEST_SLEEP_S="10"),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            for i in range(2)
        ]
        self.addCleanup(lambda: [p.kill() for p in holders if p.poll() is None])
        self._wait_for_active(2)

        for label, extra in (
            ("disabled", {"AREAL_BUILD_LOCK": "0"}),
            ("ci-true", {"CI": "true"}),
        ):
            with self.subTest(mode=label):
                started = time.monotonic()
                res = subprocess.run(
                    [sys.executable, str(LOCAL_CARGO), "build"],
                    env=self._base_env(TEST_JOB_ID=label, TEST_SLEEP_S="0.02", **extra),
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertLess(time.monotonic() - started, 2.0)

        for proc in holders:
            proc.terminate()
            proc.wait(timeout=5)

    def test_detached_grandchild_does_not_leak_lock_fd(self):
        daemon_pid_file = self.tmp / "daemon.pid"
        _write_executable(
            self.bin_dir / "cargo",
            f"""#!{sys.executable}
import os, pathlib, subprocess, sys
p = subprocess.Popen(
    [sys.executable, "-c", "import time; time.sleep(10)"],
    start_new_session=True,
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
pathlib.Path({str(daemon_pid_file)!r}).write_text(str(p.pid), encoding="utf-8")
""",
        )
        first = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "build"],
            env=self._base_env(TEST_JOB_ID="spawner", AREAL_BUILD_SLOTS="1"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(first.returncode, 0, first.stderr)
        daemon_pid = int(daemon_pid_file.read_text(encoding="utf-8").strip())

        def _cleanup_daemon():
            try:
                os.kill(daemon_pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

        self.addCleanup(_cleanup_daemon)

        # 即便后台孙进程仍在运行，唯一槽位也已在首个 cargo 退出时释放。
        second = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "print('ok')",
            ],
            env=self._base_env(TEST_JOB_ID="after-daemon", AREAL_BUILD_SLOTS="1"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(second.stdout.strip(), "ok")

    def test_nested_invocation_under_lock_exec_does_not_deadlock(self):
        nested_cmd = [
            sys.executable,
            str(LOCAL_CARGO),
            "--lock-exec",
            "--",
            sys.executable,
            str(LOCAL_CARGO),
            "build",
        ]
        res = subprocess.run(
            nested_cmd,
            env=self._base_env(
                TEST_JOB_ID="nested",
                TEST_SLEEP_S="0.02",
                AREAL_BUILD_SLOTS="1",
            ),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr)


if __name__ == "__main__":
    unittest.main()
