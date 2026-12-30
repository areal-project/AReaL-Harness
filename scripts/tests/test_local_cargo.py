"""local-cargo.py 双槽非饥饿 flock 信号量单元测试。"""

from __future__ import annotations

import importlib.util
import json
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

    def _pid_alive(self, pid: int) -> bool:
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True

    def _wait_for_file(self, path: Path, timeout_s: float = 4.0) -> str:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if path.exists():
                content = path.read_text(encoding="utf-8").strip()
                if content:
                    return content
            time.sleep(0.02)
        self.fail(f"timed out waiting for non-empty file {path}")

    def _wait_until_pid_gone(self, pid: int, timeout_s: float = 4.0) -> None:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if not self._pid_alive(pid):
                return
            time.sleep(0.02)
        self.fail(f"process {pid} was still alive after {timeout_s}s")

    def _spawn_tree_script(self, *, ignore_sigterm: bool = False) -> Path:
        ignore_block = "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n" if ignore_sigterm else ""
        grandchild_code = (
            "import signal, time; "
            + ("signal.signal(signal.SIGTERM, signal.SIG_IGN); " if ignore_sigterm else "")
            + "time.sleep(30)"
        )
        return _write_executable(
            self.tmp / ("tree_stubborn.py" if ignore_sigterm else "tree.py"),
            f"""#!{sys.executable}
import os, pathlib, signal, subprocess, sys, time
{ignore_block}grandchild = subprocess.Popen([sys.executable, "-c", {grandchild_code!r}])
info = pathlib.Path(sys.argv[1])
tmp_info = info.with_suffix(".tmp")
tmp_info.write_text(f"{{os.getpid()}} {{grandchild.pid}}\\n", encoding="utf-8")
tmp_info.replace(info)
time.sleep(30)
""",
        )

    def test_timeout_and_command_summary_parsers(self):
        mod = _load_local_cargo()
        self.assertEqual(mod.parse_build_lock_timeout({}), 1500.0)
        self.assertIsNone(mod.parse_build_lock_timeout({"AREAL_BUILD_LOCK_TIMEOUT_SECS": "0"}))
        self.assertIsNone(mod.parse_build_lock_timeout({"AREAL_BUILD_LOCK_TIMEOUT_SECS": "0.0"}))
        self.assertEqual(
            mod.parse_build_lock_timeout({"AREAL_BUILD_LOCK_TIMEOUT_SECS": "45"}), 45.0
        )
        self.assertEqual(
            mod.parse_build_lock_timeout({"AREAL_BUILD_LOCK_TIMEOUT_SECS": "0.25"}), 0.25
        )
        self.assertEqual(
            mod.parse_build_lock_timeout({"AREAL_BUILD_LOCK_TIMEOUT_SECS": "-10"}), 1500.0
        )
        self.assertEqual(
            mod.parse_build_lock_timeout({"AREAL_BUILD_LOCK_TIMEOUT_SECS": "invalid"}), 1500.0
        )
        self.assertEqual(
            mod.parse_build_lock_timeout({"AREAL_BUILD_LOCK_TIMEOUT_SECS": "nan"}), 1500.0
        )

        long_cmd = ["cargo", "test", "--workspace", "--", "a" * 160]
        summary = mod.summarize_command(long_cmd)
        self.assertLessEqual(len(summary), mod.MAX_CMD_SUMMARY_CHARS)
        self.assertTrue(summary.endswith("..."))

    def test_lock_holder_metadata_written_surfaced_on_wait_and_cleaned_on_release(self):
        worktree_dir = self.tmp / "wt-telemetry-demo"
        worktree_dir.mkdir()
        release_file = self.tmp / "release.flag"
        ready_file = self.tmp / "holder.ready"

        holder_script = _write_executable(
            self.tmp / "holder.py",
            f"""#!{sys.executable}
import pathlib, time
pathlib.Path({str(ready_file)!r}).write_text("ready", encoding="utf-8")
release = pathlib.Path({str(release_file)!r})
while not release.exists():
    time.sleep(0.02)
""",
        )
        holder = subprocess.Popen(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                str(holder_script),
                "--tag",
                "metadata-holder-check",
            ],
            cwd=worktree_dir,
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(lambda: holder.kill() if holder.poll() is None else None)
        self._wait_for_file(ready_file)

        slot_path = Path(f"{self.lock_prefix}.0")
        meta = json.loads(slot_path.read_text(encoding="utf-8"))
        self.assertEqual(meta["pid"], holder.pid)
        self.assertIsInstance(meta["pgid"], int)
        self.assertEqual(meta["ppid"], os.getpid())
        self.assertEqual(meta["worktree"], "wt-telemetry-demo")
        self.assertIsInstance(meta["started_at"], (int, float))
        self.assertRegex(meta["started_at_iso"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
        self.assertIn("metadata-holder-check", meta["cmd"])

        waiter = subprocess.Popen(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "print('waiter-done')",
            ],
            cwd=worktree_dir,
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(lambda: waiter.kill() if waiter.poll() is None else None)
        time.sleep(0.18)
        self.assertIsNone(waiter.poll(), "waiter should block while single slot is held")

        release_file.write_text("go", encoding="utf-8")
        _, holder_err = holder.communicate(timeout=5)
        self.assertEqual(holder.returncode, 0, holder_err)

        waiter_out, waiter_err = waiter.communicate(timeout=5)
        self.assertEqual(waiter.returncode, 0, waiter_err)
        self.assertEqual(waiter_out.strip(), "waiter-done")
        self.assertIn("waiting for build slot", waiter_err)
        self.assertIn(f"pid={holder.pid}", waiter_err)
        self.assertIn("worktree=wt-telemetry-demo", waiter_err)
        self.assertIn("elapsed=", waiter_err)
        self.assertIn("metadata-holder-check", waiter_err)

        # 槽位释放后应清空元数据，避免残留过期持有者信息。
        self.assertEqual(slot_path.read_text(encoding="utf-8"), "")

    def test_signal_tears_down_entire_child_process_group_and_releases_lock(self):
        for label, sig, ignore_sigterm in (
            ("sigterm-clean", signal.SIGTERM, False),
            ("sigterm-escalate-kill", signal.SIGTERM, True),
            ("sighup-clean", signal.SIGHUP, False),
        ):
            with self.subTest(case=label):
                pids_file = self.tmp / f"{label}.pids"
                tree_script = self._spawn_tree_script(ignore_sigterm=ignore_sigterm)
                wrapper = subprocess.Popen(
                    [
                        sys.executable,
                        str(LOCAL_CARGO),
                        "--lock-exec",
                        "--",
                        sys.executable,
                        str(tree_script),
                        str(pids_file),
                    ],
                    env=self._base_env(
                        AREAL_BUILD_SLOTS="1",
                        AREAL_BUILD_LOCK_GRACE_SECS="0.2",
                    ),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                self.addCleanup(lambda p=wrapper: p.kill() if p.poll() is None else None)
                child_pid, grandchild_pid = (
                    int(tok) for tok in self._wait_for_file(pids_file).split()
                )
                self.addCleanup(
                    lambda gp=grandchild_pid: (
                        os.kill(gp, signal.SIGKILL) if self._pid_alive(gp) else None
                    )
                )

                os.kill(wrapper.pid, sig)
                _, stderr = wrapper.communicate(timeout=5)
                self.assertEqual(wrapper.returncode, 128 + sig, stderr)
                self._wait_until_pid_gone(child_pid)
                self._wait_until_pid_gone(grandchild_pid)
                self.assertEqual(
                    Path(f"{self.lock_prefix}.0").read_text(encoding="utf-8"),
                    "",
                )

                # 槽位必须已释放，新调用可立刻执行。
                followup = subprocess.run(
                    [
                        sys.executable,
                        str(LOCAL_CARGO),
                        "--lock-exec",
                        "--",
                        sys.executable,
                        "-c",
                        "print('slot-free')",
                    ],
                    env=self._base_env(AREAL_BUILD_SLOTS="1"),
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                self.assertEqual(followup.returncode, 0, followup.stderr)
                self.assertEqual(followup.stdout.strip(), "slot-free")

    def test_timeout_tears_down_child_group_and_zero_disables_timeout(self):
        pids_file = self.tmp / "timeout.pids"
        tree_script = self._spawn_tree_script(ignore_sigterm=False)
        started = time.monotonic()
        wrapper = subprocess.Popen(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                str(tree_script),
                str(pids_file),
            ],
            env=self._base_env(
                AREAL_BUILD_SLOTS="1",
                AREAL_BUILD_LOCK_TIMEOUT_SECS="0.3",
                AREAL_BUILD_LOCK_GRACE_SECS="0.2",
            ),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(lambda: wrapper.kill() if wrapper.poll() is None else None)
        child_pid, grandchild_pid = (int(tok) for tok in self._wait_for_file(pids_file).split())
        self.addCleanup(
            lambda: (
                os.kill(grandchild_pid, signal.SIGKILL) if self._pid_alive(grandchild_pid) else None
            )
        )

        _, stderr = wrapper.communicate(timeout=5)
        elapsed = time.monotonic() - started
        self.assertEqual(wrapper.returncode, 124, stderr)
        self.assertLess(elapsed, 3.0)
        self.assertIn("timed out", stderr)
        self.assertIn("AREAL_BUILD_LOCK_TIMEOUT_SECS=0", stderr)
        self._wait_until_pid_gone(child_pid)
        self._wait_until_pid_gone(grandchild_pid)
        self.assertEqual(Path(f"{self.lock_prefix}.0").read_text(encoding="utf-8"), "")

        # AREAL_BUILD_LOCK_TIMEOUT_SECS=0 关闭超时上限，短任务正常退出。
        disabled = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "import time; time.sleep(0.2); print('completed')",
            ],
            env=self._base_env(
                AREAL_BUILD_SLOTS="1",
                AREAL_BUILD_LOCK_TIMEOUT_SECS="0",
            ),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(disabled.returncode, 0, disabled.stderr)
        self.assertEqual(disabled.stdout.strip(), "completed")

    def test_orphan_parent_death_tears_down_child_group_and_releases_lock(self):
        pids_file = self.tmp / "orphan.pids"
        wrapper_pid_file = self.tmp / "orphan_wrapper.pid"
        wrapper_stderr_file = self.tmp / "orphan_wrapper.stderr"
        tree_script = self._spawn_tree_script(ignore_sigterm=False)
        launcher_script = _write_executable(
            self.tmp / "launcher.py",
            f"""#!{sys.executable}
import pathlib, subprocess, sys, time
with open({str(wrapper_stderr_file)!r}, "w", encoding="utf-8") as err_fh:
    proc = subprocess.Popen(
        [
            sys.executable,
            {str(LOCAL_CARGO)!r},
            "--lock-exec",
            "--",
            sys.executable,
            {str(tree_script)!r},
            {str(pids_file)!r},
        ],
        stdout=subprocess.DEVNULL,
        stderr=err_fh,
    )
    pathlib.Path({str(wrapper_pid_file)!r}).write_text(str(proc.pid), encoding="utf-8")
    time.sleep(30)
""",
        )
        launcher = subprocess.Popen(
            [sys.executable, str(launcher_script)],
            env=self._base_env(
                AREAL_BUILD_SLOTS="1",
                AREAL_BUILD_LOCK_GRACE_SECS="0.2",
            ),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(lambda: launcher.kill() if launcher.poll() is None else None)
        wrapper_pid = int(self._wait_for_file(wrapper_pid_file))
        child_pid, grandchild_pid = (int(tok) for tok in self._wait_for_file(pids_file).split())
        self.addCleanup(
            lambda: [
                os.kill(pid, signal.SIGKILL)
                for pid in (wrapper_pid, child_pid, grandchild_pid)
                if self._pid_alive(pid)
            ]
        )

        # 模拟上层 worker 异常崩溃（SIGKILL），local-cargo 成为孤儿后必须自动清理并释放槽位。
        os.kill(launcher.pid, signal.SIGKILL)
        launcher.wait(timeout=5)

        self._wait_until_pid_gone(wrapper_pid)
        self._wait_until_pid_gone(child_pid)
        self._wait_until_pid_gone(grandchild_pid)
        stderr_text = wrapper_stderr_file.read_text(encoding="utf-8")
        self.assertIn("invoking parent", stderr_text)
        self.assertEqual(Path(f"{self.lock_prefix}.0").read_text(encoding="utf-8"), "")

        followup = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "print('recovered')",
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(followup.returncode, 0, followup.stderr)
        self.assertEqual(followup.stdout.strip(), "recovered")

    def test_lock_exec_preserves_normal_and_nonzero_exit_codes(self):
        for label, extra_env, exit_code in (
            ("locked-zero", {}, 0),
            ("locked-nonzero", {}, 42),
            ("unlocked-nonzero", {"AREAL_BUILD_LOCK": "0"}, 7),
        ):
            with self.subTest(case=label):
                res = subprocess.run(
                    [
                        sys.executable,
                        str(LOCAL_CARGO),
                        "--lock-exec",
                        "--",
                        sys.executable,
                        "-c",
                        f"import sys; print('code={exit_code}'); sys.exit({exit_code})",
                    ],
                    env=self._base_env(AREAL_BUILD_SLOTS="1", **extra_env),
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                self.assertEqual(res.returncode, exit_code, res.stderr)
                self.assertEqual(res.stdout.strip(), f"code={exit_code}")


if __name__ == "__main__":
    unittest.main()
