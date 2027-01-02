"""local-cargo.py 双槽非饥饿 flock 信号量单元测试。"""

from __future__ import annotations

import fcntl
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
from unittest import mock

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

    def _cleanup_proc(
        self,
        proc: subprocess.Popen[str] | subprocess.Popen[bytes],
        *,
        grace_s: float = 3.0,
    ) -> None:
        """Gracefully terminate a test subprocess via SIGTERM first so local-cargo.py can
        forward SIGTERM to its child PGID, falling back to PGID/process SIGKILL only if alive.
        """
        if proc.poll() is None:
            pgid: int | None = None
            if os.name == "posix":
                try:
                    candidate_pgid = os.getpgid(proc.pid)
                    if candidate_pgid == proc.pid and candidate_pgid != os.getpgrp():
                        pgid = candidate_pgid
                except OSError:
                    pgid = None
            try:
                proc.terminate()
            except OSError:
                pass
            try:
                proc.wait(timeout=grace_s)
            except subprocess.TimeoutExpired:
                if os.name == "posix":
                    lock_path = Path(self.lock_prefix)
                    for meta_path in lock_path.parent.glob(f"{lock_path.name}.*.meta.json"):
                        try:
                            record = json.loads(meta_path.read_text(encoding="utf-8"))
                        except (OSError, ValueError):
                            continue
                        child_pgid = record.get("child_pgid")
                        if (
                            record.get("pid") == proc.pid
                            and isinstance(child_pgid, int)
                            and child_pgid > 0
                            and child_pgid != os.getpgrp()
                        ):
                            try:
                                os.killpg(child_pgid, signal.SIGKILL)
                            except OSError:
                                pass
                if pgid is not None:
                    try:
                        os.killpg(pgid, signal.SIGKILL)
                    except OSError:
                        pass
                try:
                    proc.kill()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=5.0)
                except subprocess.TimeoutExpired:
                    pass
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass

    def _cleanup_pid(self, pid: int) -> None:
        if pid <= 0:
            return
        if os.name == "posix":
            try:
                pgid = os.getpgid(pid)
                if pgid == pid and pgid != os.getpgrp():
                    os.killpg(pgid, signal.SIGKILL)
                    return
            except OSError:
                pass
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass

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
        # 未授权 AREAL_BUILD_LOCK=0 / 伪造重入标记不可绕过全局编译锁。
        self.assertTrue(mod.should_use_build_lock({"AREAL_BUILD_LOCK": "0"}))
        self.assertTrue(mod.should_use_build_lock({"AREAL_BUILD_LOCK": "false"}))
        self.assertTrue(mod.should_use_build_lock({"_AREAL_BUILD_LOCK_HELD": "1"}))
        self.assertTrue(
            mod.should_use_build_lock(
                {
                    "AREAL_BUILD_LOCK_PREFIX": self.lock_prefix,
                    "AREAL_BUILD_LOCK_HELD_PGID": str(os.getpgrp()),
                }
            )
        )
        # 显式单测 harness 标志配合 AREAL_BUILD_LOCK=0 才允许跳过锁。
        self.assertFalse(
            mod.should_use_build_lock(
                {"AREAL_BUILD_LOCK": "0", "AREAL_BUILD_LOCK_TEST_BYPASS": "1"}
            )
        )
        self.assertFalse(
            mod.should_use_build_lock(
                {"AREAL_BUILD_LOCK": "false", "AREAL_BUILD_LOCK_TEST_BYPASS": "true"}
            )
        )
        self.assertFalse(mod.should_use_build_lock({"CI": "true"}))
        self.assertFalse(mod.should_use_build_lock({"GITHUB_ACTIONS": "true"}))
        # 本地 smoke.sh 为关闭彩色输出设置的 CI=1 不应误绕过本机 2 槽限流。
        self.assertTrue(mod.should_use_build_lock({"CI": "1"}))
        self.assertTrue(mod.should_use_build_lock({"CI": "true", "AREAL_BUILD_LOCK": "1"}))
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
            self.addCleanup(self._cleanup_proc, proc)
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
        for proc in holders:
            self.addCleanup(self._cleanup_proc, proc)
        self._wait_for_active(2)

        waiter_stderr_file = self.tmp / "sigkill-waiter.stderr"
        with waiter_stderr_file.open("w", encoding="utf-8") as waiter_err_fh:
            waiter = subprocess.Popen(
                [sys.executable, str(LOCAL_CARGO), "build"],
                env=self._base_env(TEST_JOB_ID="waiter", TEST_SLEEP_S="0.05"),
                stdout=subprocess.PIPE,
                stderr=waiter_err_fh,
                text=True,
            )
        self.addCleanup(self._cleanup_proc, waiter)
        self._wait_for_file_contains(waiter_stderr_file, "waiting for build slot")
        self.assertIsNone(waiter.poll(), "3rd build must wait while both slots are held")

        # SIGKILL 杀死其中一个包装进程，内核必须立即回收 flock 槽位让等待者通过。
        for marker in self.active_dir.glob("hold-0.*"):
            self.addCleanup(self._cleanup_pid, int(marker.name.split(".", 1)[1]))
        os.kill(holders[0].pid, signal.SIGKILL)
        holders[0].wait(timeout=5)

        waiter.communicate(timeout=5)
        self.assertEqual(waiter.returncode, 0, waiter_stderr_file.read_text(encoding="utf-8"))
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
        for proc in holders:
            self.addCleanup(self._cleanup_proc, proc)
        self._wait_for_active(2)

        for label, extra in (
            (
                "test-harness-disabled",
                {"AREAL_BUILD_LOCK": "0", "AREAL_BUILD_LOCK_TEST_BYPASS": "1"},
            ),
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
        self.assertIn("reusing parent build slot 0", res.stderr)
        self.assertIn("verified re-entrant lock token", res.stderr)

        # 多层子进程（shell -> local-cargo）同样通过父锁令牌重入而不死锁。
        deep_cmd = [
            sys.executable,
            str(LOCAL_CARGO),
            "--lock-exec",
            "--",
            "/bin/sh",
            "-c",
            f'"{sys.executable}" "{LOCAL_CARGO}" build',
        ]
        res_deep = subprocess.run(
            deep_cmd,
            env=self._base_env(
                TEST_JOB_ID="nested-deep",
                TEST_SLEEP_S="0.02",
                AREAL_BUILD_SLOTS="1",
            ),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(res_deep.returncode, 0, res_deep.stderr)
        self.assertIn("reusing parent build slot 0", res_deep.stderr)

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

    def _wait_for_file_contains(self, path: Path, needle: str, timeout_s: float = 5.0) -> str:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if path.exists():
                content = path.read_text(encoding="utf-8", errors="replace")
                if needle in content:
                    return content
            time.sleep(0.02)
        actual = (
            path.read_text(encoding="utf-8", errors="replace") if path.exists() else "<missing>"
        )
        self.fail(f"timed out waiting for {needle!r} in {path}; got: {actual!r}")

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

        long_cmd = ["cargo", "test", "-p", "a" * 160]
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
import os, pathlib, time
pathlib.Path({str(ready_file)!r}).write_text("ready", encoding="utf-8")
release = pathlib.Path({str(release_file)!r})
release_parent = str(release.parent)
deadline = time.monotonic() + 30.0
while not release.exists():
    if time.monotonic() >= deadline or not os.path.isdir(release_parent):
        raise SystemExit(1)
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
                "--package",
                "metadata-holder-check",
                "--token",
                "super-secret-value",
            ],
            cwd=worktree_dir,
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(self._cleanup_proc, holder)
        self._wait_for_file(ready_file)

        slot_path = Path(f"{self.lock_prefix}.0")
        sidecar_path = Path(f"{self.lock_prefix}.0.meta.json")
        meta = json.loads(slot_path.read_text(encoding="utf-8"))
        sidecar_meta = json.loads(sidecar_path.read_text(encoding="utf-8"))
        for record in (meta, sidecar_meta):
            self.assertEqual(record["pid"], holder.pid)
            self.assertIsInstance(record["pgid"], int)
            self.assertEqual(record["ppid"], os.getpid())
            self.assertEqual(record["cwd"], str(worktree_dir.resolve()))
            self.assertEqual(record["worktree"], "wt-telemetry-demo")
            self.assertIsInstance(record["started_at"], (int, float))
            self.assertRegex(record["started_at_iso"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
            self.assertEqual(record["cmd"], "lock-exec holder.py")
            self.assertNotIn("metadata-holder-check", record["cmd"])
            self.assertNotIn("--token", record["cmd"])
            self.assertNotIn("super-secret-value", record["cmd"])

        waiter_stderr_file = self.tmp / "metadata-waiter.stderr"
        with waiter_stderr_file.open("w", encoding="utf-8") as waiter_err_fh:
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
                stderr=waiter_err_fh,
                text=True,
            )
        self.addCleanup(self._cleanup_proc, waiter)
        self._wait_for_file_contains(waiter_stderr_file, "waiting for build slot")
        self.assertIsNone(waiter.poll(), "waiter should block while single slot is held")

        release_file.write_text("go", encoding="utf-8")
        _, holder_err = holder.communicate(timeout=5)
        self.assertEqual(holder.returncode, 0, holder_err)

        waiter_out, _ = waiter.communicate(timeout=5)
        waiter_err = waiter_stderr_file.read_text(encoding="utf-8")
        self.assertEqual(waiter.returncode, 0, waiter_err)
        self.assertEqual(waiter_out.strip(), "waiter-done")
        self.assertIn("waiting for build slot", waiter_err)
        self.assertIn(f"pid={holder.pid}", waiter_err)
        self.assertIn("worktree=wt-telemetry-demo", waiter_err)
        self.assertIn("elapsed=", waiter_err)
        self.assertIn("lock-exec holder.py", waiter_err)
        self.assertNotIn("metadata-holder-check", waiter_err)
        self.assertNotIn("super-secret-value", waiter_err)

        # 槽位释放后应清空元数据并清理 sidecar 文件，避免残留过期持有者信息。
        self.assertEqual(slot_path.read_text(encoding="utf-8"), "")
        self.assertFalse(sidecar_path.exists())

    def test_signal_tears_down_entire_child_process_group_and_releases_lock(self):
        for label, sig, ignore_sigterm in (
            ("sigterm-clean", signal.SIGTERM, False),
            ("sigterm-escalate-kill", signal.SIGTERM, True),
            ("sigint-clean", signal.SIGINT, False),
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
                self.addCleanup(self._cleanup_proc, wrapper)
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
        self.addCleanup(self._cleanup_proc, wrapper)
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
        self.addCleanup(self._cleanup_proc, launcher)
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
            (
                "unlocked-nonzero",
                {"AREAL_BUILD_LOCK": "0", "AREAL_BUILD_LOCK_TEST_BYPASS": "1"},
                7,
            ),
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

    def test_broken_stderr_pipe_still_tears_down_process_group_on_signal_timeout_and_orphan(self):
        tree_script = self._spawn_tree_script(ignore_sigterm=False)

        # 1) SIGTERM + closed stderr pipe
        pids_sig = self.tmp / "broken-pipe-sig.pids"
        wrapper_sig = subprocess.Popen(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                str(tree_script),
                str(pids_sig),
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1", AREAL_BUILD_LOCK_GRACE_SECS="0.2"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        self.addCleanup(self._cleanup_proc, wrapper_sig)
        child_pid, grandchild_pid = (int(tok) for tok in self._wait_for_file(pids_sig).split())
        self.addCleanup(
            lambda: [
                os.kill(pid, signal.SIGKILL)
                for pid in (child_pid, grandchild_pid)
                if self._pid_alive(pid)
            ]
        )
        assert wrapper_sig.stderr is not None
        wrapper_sig.stderr.close()
        os.kill(wrapper_sig.pid, signal.SIGTERM)
        self.assertEqual(wrapper_sig.wait(timeout=5), 128 + signal.SIGTERM)
        self._wait_until_pid_gone(child_pid)
        self._wait_until_pid_gone(grandchild_pid)

        # 2) Timeout + closed stderr pipe
        pids_to = self.tmp / "broken-pipe-timeout.pids"
        wrapper_to = subprocess.Popen(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                str(tree_script),
                str(pids_to),
            ],
            env=self._base_env(
                AREAL_BUILD_SLOTS="1",
                AREAL_BUILD_LOCK_TIMEOUT_SECS="0.3",
                AREAL_BUILD_LOCK_GRACE_SECS="0.2",
            ),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        self.addCleanup(self._cleanup_proc, wrapper_to)
        to_child, to_grandchild = (int(tok) for tok in self._wait_for_file(pids_to).split())
        self.addCleanup(
            lambda: [
                os.kill(pid, signal.SIGKILL)
                for pid in (to_child, to_grandchild)
                if self._pid_alive(pid)
            ]
        )
        assert wrapper_to.stderr is not None
        wrapper_to.stderr.close()
        self.assertEqual(wrapper_to.wait(timeout=5), 124)
        self._wait_until_pid_gone(to_child)
        self._wait_until_pid_gone(to_grandchild)

        # 3) Parent-death + closed stderr pipe
        pids_orphan = self.tmp / "broken-pipe-orphan.pids"
        wrapper_pid_file = self.tmp / "broken-pipe-orphan-wrapper.pid"
        launcher_script = _write_executable(
            self.tmp / "broken_pipe_launcher.py",
            f"""#!{sys.executable}
import pathlib, subprocess, sys, time
proc = subprocess.Popen(
    [
        sys.executable,
        {str(LOCAL_CARGO)!r},
        "--lock-exec",
        "--",
        sys.executable,
        {str(tree_script)!r},
        {str(pids_orphan)!r},
    ],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.PIPE,
)
assert proc.stderr is not None
proc.stderr.close()
pathlib.Path({str(wrapper_pid_file)!r}).write_text(str(proc.pid), encoding="utf-8")
time.sleep(30)
""",
        )
        launcher = subprocess.Popen(
            [sys.executable, str(launcher_script)],
            env=self._base_env(AREAL_BUILD_SLOTS="1", AREAL_BUILD_LOCK_GRACE_SECS="0.2"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(self._cleanup_proc, launcher)
        orphan_wrapper_pid = int(self._wait_for_file(wrapper_pid_file))
        orphan_child, orphan_grandchild = (
            int(tok) for tok in self._wait_for_file(pids_orphan).split()
        )
        self.addCleanup(
            lambda: [
                os.kill(pid, signal.SIGKILL)
                for pid in (orphan_wrapper_pid, orphan_child, orphan_grandchild)
                if self._pid_alive(pid)
            ]
        )
        os.kill(launcher.pid, signal.SIGKILL)
        launcher.wait(timeout=5)
        self._wait_until_pid_gone(orphan_wrapper_pid)
        self._wait_until_pid_gone(orphan_child)
        self._wait_until_pid_gone(orphan_grandchild)

        # 槽位必须保持可用且元数据已清理。
        followup = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "print('ok-after-broken-pipe')",
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(followup.returncode, 0, followup.stderr)
        self.assertEqual(followup.stdout.strip(), "ok-after-broken-pipe")

    def test_surviving_grandchild_reaped_on_direct_child_exit_and_stdin_eof_orphan(self):
        # 1) 直接子进程正常退出 0 时，同进程组内残留孙进程也必须在释放槽位前被回收。
        normal_gc_pid_file = self.tmp / "normal-exit-gc.pid"
        spawner = _write_executable(
            self.tmp / "spawn_and_exit.py",
            f"""#!{sys.executable}
import pathlib, subprocess, sys
gc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
pathlib.Path({str(normal_gc_pid_file)!r}).write_text(str(gc.pid), encoding="utf-8")
""",
        )
        res = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                str(spawner),
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1", AREAL_BUILD_LOCK_GRACE_SECS="0.2"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        normal_gc_pid = int(normal_gc_pid_file.read_text(encoding="utf-8").strip())
        self.addCleanup(
            lambda: (
                os.kill(normal_gc_pid, signal.SIGKILL) if self._pid_alive(normal_gc_pid) else None
            )
        )
        self._wait_until_pid_gone(normal_gc_pid, timeout_s=1.0)

        # 2) 持有 stdin 写端的父进程被 SIGKILL 后，子进程因 EOF 退出 0，同组孙进程仍必须被回收。
        eof_pids_file = self.tmp / "stdin-eof.pids"
        eof_wrapper_pid_file = self.tmp / "stdin-eof-wrapper.pid"
        eof_child_script = _write_executable(
            self.tmp / "stdin_eof_child.py",
            f"""#!{sys.executable}
import os, pathlib, subprocess, sys
gc = subprocess.Popen(
    [sys.executable, "-c", "import time; time.sleep(30)"],
    stdin=subprocess.DEVNULL,
)
info = pathlib.Path({str(eof_pids_file)!r})
tmp_info = info.with_suffix(".tmp")
tmp_info.write_text(f"{{os.getpid()}} {{gc.pid}}\\n", encoding="utf-8")
tmp_info.replace(info)
sys.stdin.read()
sys.exit(0)
""",
        )
        eof_launcher_script = _write_executable(
            self.tmp / "stdin_eof_launcher.py",
            f"""#!{sys.executable}
import pathlib, subprocess, sys, time
proc = subprocess.Popen(
    [
        sys.executable,
        {str(LOCAL_CARGO)!r},
        "--lock-exec",
        "--",
        sys.executable,
        {str(eof_child_script)!r},
    ],
    stdin=subprocess.PIPE,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
pathlib.Path({str(eof_wrapper_pid_file)!r}).write_text(str(proc.pid), encoding="utf-8")
time.sleep(30)
""",
        )
        launcher = subprocess.Popen(
            [sys.executable, str(eof_launcher_script)],
            env=self._base_env(AREAL_BUILD_SLOTS="1", AREAL_BUILD_LOCK_GRACE_SECS="0.2"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(self._cleanup_proc, launcher)
        wrapper_pid = int(self._wait_for_file(eof_wrapper_pid_file))
        child_pid, gc_pid = (int(tok) for tok in self._wait_for_file(eof_pids_file).split())
        self.addCleanup(
            lambda: [
                os.kill(pid, signal.SIGKILL)
                for pid in (wrapper_pid, child_pid, gc_pid)
                if self._pid_alive(pid)
            ]
        )
        os.kill(launcher.pid, signal.SIGKILL)
        launcher.wait(timeout=5)
        self._wait_until_pid_gone(wrapper_pid)
        self._wait_until_pid_gone(child_pid)
        self._wait_until_pid_gone(gc_pid)

    def test_tight_timeout_deadline_enforced_near_poll_boundary(self):
        res = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "import time; time.sleep(0.28)",
            ],
            env=self._base_env(
                AREAL_BUILD_SLOTS="1",
                AREAL_BUILD_LOCK_TIMEOUT_SECS="0.21",
                AREAL_BUILD_LOCK_GRACE_SECS="0.2",
            ),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(res.returncode, 124, res.stderr)
        self.assertIn("timed out", res.stderr)

    def test_lock_and_metadata_paths_reject_hardlinks_fifos_symlinks_and_non_private_files(self):
        mod = _load_local_cargo()

        # 1) Hardlink at slot path must never truncate the linked victim file.
        victim = self.tmp / "victim.txt"
        victim.write_text("do-not-truncate", encoding="utf-8")
        victim.chmod(0o600)
        slot_path = Path(f"{self.lock_prefix}.0")
        os.link(victim, slot_path)
        self.assertIsNone(mod.read_slot_metadata(str(slot_path)))
        with victim.open("r+b") as fh:
            mod._write_slot_metadata(fh.fileno(), {"pid": 1})
            mod._clear_slot_metadata(fh.fileno())
        self.assertEqual(victim.read_text(encoding="utf-8"), "do-not-truncate")

        res_hardlink = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "print('hardlink-safe')",
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(res_hardlink.returncode, 0, res_hardlink.stderr)
        self.assertEqual(res_hardlink.stdout.strip(), "hardlink-safe")
        self.assertIn("build semaphore unavailable", res_hardlink.stderr)
        self.assertEqual(victim.read_text(encoding="utf-8"), "do-not-truncate")
        slot_path.unlink()

        # 2) FIFO at slot or queue path must never hang open() or read_slot_metadata().
        for label, suffix in (("slot-fifo", ".0"), ("queue-fifo", ".queue")):
            with self.subTest(case=label):
                fifo_prefix = str(self.tmp / f"{label}.lock")
                fifo_path = Path(f"{fifo_prefix}{suffix}")
                os.mkfifo(fifo_path, 0o600)
                started = time.monotonic()
                self.assertIsNone(mod.read_slot_metadata(str(fifo_path)))
                res_fifo = subprocess.run(
                    [
                        sys.executable,
                        str(LOCAL_CARGO),
                        "--lock-exec",
                        "--",
                        sys.executable,
                        "-c",
                        "print('fifo-no-hang')",
                    ],
                    env=self._base_env(AREAL_BUILD_SLOTS="1", AREAL_BUILD_LOCK_PREFIX=fifo_prefix),
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                self.assertLess(time.monotonic() - started, 3.0)
                self.assertEqual(res_fifo.returncode, 0, res_fifo.stderr)
                self.assertEqual(res_fifo.stdout.strip(), "fifo-no-hang")
                self.assertIn("build semaphore unavailable", res_fifo.stderr)

        # 3) Symlink and non-private (0o644) regular files are rejected without truncation.
        sym_target = self.tmp / "sym-target.txt"
        sym_target.write_text("keep-symlink-target", encoding="utf-8")
        sym_target.chmod(0o600)
        sym_prefix = str(self.tmp / "sym.lock")
        os.symlink(sym_target, f"{sym_prefix}.0")
        self.assertIsNone(mod.read_slot_metadata(f"{sym_prefix}.0"))
        res_sym = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "print('sym-safe')",
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1", AREAL_BUILD_LOCK_PREFIX=sym_prefix),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(res_sym.returncode, 0, res_sym.stderr)
        self.assertEqual(sym_target.read_text(encoding="utf-8"), "keep-symlink-target")

        world_readable = self.tmp / "world-readable.lock.0"
        world_readable.write_text('{"pid":123}\n', encoding="utf-8")
        world_readable.chmod(0o644)
        self.assertIsNone(mod.read_slot_metadata(str(world_readable)))

    def test_command_summary_sanitization_and_non_utf8_posix_args(self):
        mod = _load_local_cargo()
        cargo_summary = mod.summarize_command(
            [
                "/usr/local/bin/cargo",
                "publish",
                "--package",
                "areal-core",
                "--token",
                "secret-tok-1",
                "--api-key=secret-tok-2",
                "-H",
                "Authorization: Bearer secret-tok-3",
                "-tsecret-tok-4",
                "API_KEY=secret-tok-5",
                "https://user:pass@example.com/private?token=secret-tok-6",
            ],
            max_len=300,
        )
        self.assertEqual(cargo_summary, "cargo publish -p areal-core")
        self.assertEqual(
            mod.summarize_command(["cargo", "test", "-p", "--sampleValue"]),
            "cargo test",
        )
        self.assertEqual(
            mod.summarize_command(["cargo", "+nightly", "clippy", "--all-targets", "-p", "foo"]),
            "cargo clippy -p foo",
        )
        self.assertEqual(
            mod.summarize_command(["cargo", "test", "--", "-p", "not-a-package"]),
            "cargo test",
        )

        # --lock-exec 模式严格白名单：仅允许安全 basename 及极少数受控工具子命令。
        self.assertEqual(
            mod.summarize_command(["uploader", "--token", "--sampleValue"], lock_exec=True),
            "lock-exec uploader",
        )
        self.assertEqual(
            mod.summarize_command(["docker", "login", "-p", "sampleValue"], lock_exec=True),
            "lock-exec docker",
        )
        self.assertEqual(
            mod.summarize_command(
                ["/bin/bash", "scripts/nsh.sh", "test", "--token", "secret"], lock_exec=True
            ),
            "lock-exec nsh.sh test",
        )
        self.assertEqual(
            mod.summarize_command(
                ["/usr/bin/python3", "scripts/tool.py", "--api-key", "secret"], lock_exec=True
            ),
            "lock-exec tool.py",
        )
        self.assertEqual(
            mod.summarize_command(["/usr/bin/python3", "-c", "secret.py"], lock_exec=True),
            "lock-exec python3",
        )
        self.assertEqual(
            mod.summarize_command(["npm", "run", "dev", "--", "--token", "secret"], lock_exec=True),
            "lock-exec npm run",
        )
        self.assertEqual(
            mod.summarize_command(["cargo", "publish", "--token", "secret-tok-1"], lock_exec=True),
            "lock-exec cargo",
        )

        # POSIX non-UTF-8 原始参数（0xff -> surrogateescape \udcff）不得触发 UnicodeEncodeError。
        raw_non_utf8 = os.fsdecode(b"arg-\xff-end")
        meta = mod.build_slot_metadata(["cargo", "test", "--", raw_non_utf8])
        slot_file = self.tmp / "non-utf8.lock.0"
        fd = os.open(str(slot_file), os.O_CREAT | os.O_RDWR, 0o600)
        try:
            mod._write_slot_metadata(fd, meta)
        finally:
            os.close(fd)
        raw_bytes = slot_file.read_bytes()
        raw_bytes.decode("ascii")
        parsed = mod.read_slot_metadata(str(slot_file))
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["cmd"], "cargo test")

        # 端到端子进程传入非 UTF-8 字节参数，正常通过不崩溃。
        res = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "import sys; print(len(sys.argv))",
                raw_non_utf8,
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            capture_output=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), b"2")

    def _make_full_blocking_pipe(self) -> tuple[int, int]:
        r_fd, w_fd = os.pipe()
        orig_flags = fcntl.fcntl(w_fd, fcntl.F_GETFL)
        fcntl.fcntl(w_fd, fcntl.F_SETFL, orig_flags | os.O_NONBLOCK)
        written_total = 0
        chunk = b"x" * 4096
        try:
            while True:
                written_total += os.write(w_fd, chunk)
        except BlockingIOError:
            pass
        finally:
            fcntl.fcntl(w_fd, fcntl.F_SETFL, orig_flags)
        self.assertGreaterEqual(written_total, 65536)
        return r_fd, w_fd

    def test_full_stderr_pipe_does_not_block_teardown_or_hold_flock(self):
        tree_script = self._spawn_tree_script(ignore_sigterm=False)

        for label, mode in (("timeout", "timeout"), ("sigterm", "sigterm")):
            with self.subTest(case=label):
                r_fd, w_fd = self._make_full_blocking_pipe()
                self.addCleanup(lambda fd=r_fd: os.close(fd))
                pids_file = self.tmp / f"full-pipe-{label}.pids"
                extra_env = {"AREAL_BUILD_SLOTS": "1", "AREAL_BUILD_LOCK_GRACE_SECS": "0.15"}
                if mode == "timeout":
                    extra_env["AREAL_BUILD_LOCK_TIMEOUT_SECS"] = "0.5"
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
                    env=self._base_env(**extra_env),
                    stdout=subprocess.DEVNULL,
                    stderr=w_fd,
                )
                os.close(w_fd)
                self.addCleanup(self._cleanup_proc, wrapper)
                child_pid, grandchild_pid = (
                    int(tok) for tok in self._wait_for_file(pids_file).split()
                )
                self.addCleanup(
                    lambda c=child_pid, g=grandchild_pid: [
                        os.kill(pid, signal.SIGKILL) for pid in (c, g) if self._pid_alive(pid)
                    ]
                )
                if mode == "sigterm":
                    os.kill(wrapper.pid, signal.SIGTERM)

                # 在绝不排空 stderr 管道的前提下，wrapper 必须立刻退出且释放 flock。
                exit_code = wrapper.wait(timeout=3.0)
                elapsed = time.monotonic() - started
                expected_rc = 124 if mode == "timeout" else (128 + signal.SIGTERM)
                self.assertEqual(exit_code, expected_rc)
                self.assertLess(elapsed, 2.5)
                self._wait_until_pid_gone(child_pid)
                self._wait_until_pid_gone(grandchild_pid)
                self.assertEqual(Path(f"{self.lock_prefix}.0").read_text(encoding="utf-8"), "")

                followup = subprocess.run(
                    [
                        sys.executable,
                        str(LOCAL_CARGO),
                        "--lock-exec",
                        "--",
                        sys.executable,
                        "-c",
                        "print('slot-free-after-full-pipe')",
                    ],
                    env=self._base_env(AREAL_BUILD_SLOTS="1"),
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                self.assertEqual(followup.returncode, 0, followup.stderr)
                self.assertEqual(followup.stdout.strip(), "slot-free-after-full-pipe")

        # 确定性验证：触发超时诊断写 stderr 时，flock 与槽位元数据已提前释放清空。
        mod = _load_local_cargo()
        slot_path = Path(f"{self.lock_prefix}.0")
        observed: list[tuple[bool, str, str]] = []

        def _probe_write_stderr(message: str) -> None:
            fd = os.open(str(slot_path), os.O_RDWR)
            try:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    lock_free = True
                    fcntl.flock(fd, fcntl.LOCK_UN)
                except OSError:
                    lock_free = False
            finally:
                os.close(fd)
            observed.append((lock_free, slot_path.read_text(encoding="utf-8"), message))

        test_env = self._base_env(
            AREAL_BUILD_SLOTS="1",
            AREAL_BUILD_LOCK_TIMEOUT_SECS="0.15",
            AREAL_BUILD_LOCK_GRACE_SECS="0.1",
        )
        with (
            mock.patch.dict(os.environ, test_env, clear=False),
            mock.patch.object(mod, "_write_stderr", side_effect=_probe_write_stderr),
        ):
            rc = mod._run_locked_command(
                [sys.executable, "-c", "import time; time.sleep(2)"],
                lock_exec=True,
            )
        self.assertEqual(rc, 124)
        self.assertEqual(len(observed), 1)
        lock_free, meta_contents, diag_msg = observed[0]
        self.assertTrue(lock_free, "flock must already be released before teardown stderr write")
        self.assertEqual(meta_contents, "")
        self.assertIn("timed out", diag_msg)

    def test_lock_exec_never_leaks_credentials_to_metadata_or_stderr(self):
        cases = (
            ("uploader", ["uploader", "--token", "--sampleValue"], "lock-exec uploader"),
            ("docker", ["docker", "login", "-p", "sampleValue"], "lock-exec docker"),
        )
        for tool_name, cmd_args, expected_summary in cases:
            with self.subTest(tool=tool_name):
                ready_file = self.tmp / f"{tool_name}.ready"
                _write_executable(
                    self.bin_dir / tool_name,
                    f"#!/bin/sh\nprintf 'ready\\n' > '{ready_file}'\nexec /bin/sleep 30\n",
                )
                holder = subprocess.Popen(
                    [sys.executable, str(LOCAL_CARGO), "--lock-exec", "--", *cmd_args],
                    env=self._base_env(
                        AREAL_BUILD_SLOTS="1",
                        AREAL_BUILD_LOCK_GRACE_SECS="0.15",
                    ),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    text=True,
                )

                self.addCleanup(self._cleanup_proc, holder)
                self._wait_for_file(ready_file, timeout_s=8.0)

                slot_path = Path(f"{self.lock_prefix}.0")
                raw_meta = slot_path.read_text(encoding="utf-8")
                meta = json.loads(raw_meta)
                self.assertEqual(meta["cmd"], expected_summary)
                for forbidden in ("--sampleValue", "sampleValue", "--token", " -p "):
                    self.assertNotIn(forbidden, raw_meta)

                waiter_stderr_file = self.tmp / f"{tool_name}-waiter.stderr"
                with waiter_stderr_file.open("w", encoding="utf-8") as err_fh:
                    waiter = subprocess.Popen(
                        [
                            sys.executable,
                            str(LOCAL_CARGO),
                            "--lock-exec",
                            "--",
                            sys.executable,
                            "-c",
                            "print('ok')",
                        ],
                        env=self._base_env(AREAL_BUILD_SLOTS="1"),
                        stdout=subprocess.PIPE,
                        stderr=err_fh,
                        text=True,
                    )
                self.addCleanup(self._cleanup_proc, waiter)
                self._wait_for_file_contains(waiter_stderr_file, "waiting for build slot")

                # 终止持有者以触发持有者 teardown stderr，验证持有者与等待者 stderr 均无泄漏。
                os.kill(holder.pid, signal.SIGTERM)
                _, holder_err = holder.communicate(timeout=5)
                self.assertEqual(holder.returncode, 128 + signal.SIGTERM, holder_err)

                waiter_out, _ = waiter.communicate(timeout=5)
                waiter_err = waiter_stderr_file.read_text(encoding="utf-8")
                self.assertEqual(waiter.returncode, 0, waiter_err)
                self.assertEqual(waiter_out.strip(), "ok")

                for stderr_text in (holder_err, waiter_err):
                    self.assertIn(expected_summary, stderr_text)
                    self.assertNotIn("--sampleValue", stderr_text)
                    self.assertNotIn("sampleValue", stderr_text)

    def test_child_finishing_before_timeout_wakes_immediately_without_spurious_124(self):
        mod = _load_local_cargo()
        # 即使 poll_interval_s 很大，proc.wait(timeout=...) 也应在子进程退出时立刻唤醒并返 0。
        sleep_cmd = (
            ["/bin/sleep", "0.08"]
            if Path("/bin/sleep").exists()
            else [sys.executable, "-c", "import time; time.sleep(0.08)"]
        )
        started = time.monotonic()
        rc, diag = mod._run_with_forwarded_signals(
            sleep_cmd,
            self._base_env(
                AREAL_BUILD_SLOTS="1",
                AREAL_BUILD_LOCK_TIMEOUT_SECS="0.35",
            ),
            lock_exec=True,
            poll_interval_s=2.0,
        )
        elapsed = time.monotonic() - started
        self.assertEqual(rc, 0, diag)
        self.assertIsNone(diag)
        self.assertLess(elapsed, 0.35)

        # 跨过 0.2s 边界但早于超时上限结束的子进程不得因粗粒度 sleep 误判为 124。
        sleep_past_200ms_cmd = (
            ["/bin/sleep", "0.22"]
            if Path("/bin/sleep").exists()
            else [sys.executable, "-c", "import time; time.sleep(0.22)"]
        )
        rc2, diag2 = mod._run_with_forwarded_signals(
            sleep_past_200ms_cmd,
            self._base_env(
                AREAL_BUILD_SLOTS="1",
                AREAL_BUILD_LOCK_TIMEOUT_SECS="0.35",
            ),
            lock_exec=True,
            poll_interval_s=0.5,
        )
        self.assertEqual(rc2, 0, diag2)
        self.assertIsNone(diag2)

        # 端到端 CLI 验证：0.08s 子进程在 0.35s 超时下正常退出 0。
        res = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "--lock-exec", "--", *sleep_cmd],
            env=self._base_env(
                AREAL_BUILD_SLOTS="1",
                AREAL_BUILD_LOCK_TIMEOUT_SECS="0.35",
            ),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_unauthorized_build_lock_zero_and_spoofed_reentrant_token_cannot_stampede(self):
        release_file = self.tmp / "stampede.release"
        ready_file = self.tmp / "stampede.ready"
        holder_script = _write_executable(
            self.tmp / "stampede_holder.py",
            f"""#!{sys.executable}
import os, pathlib, time
pathlib.Path({str(ready_file)!r}).write_text("ready", encoding="utf-8")
release = pathlib.Path({str(release_file)!r})
release_parent = str(release.parent)
deadline = time.monotonic() + 30.0
while not release.exists():
    if time.monotonic() >= deadline or not os.path.isdir(release_parent):
        raise SystemExit(1)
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
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        self.addCleanup(self._cleanup_proc, holder)
        self._wait_for_file(ready_file)
        holder_meta = json.loads(
            Path(f"{self.lock_prefix}.0.meta.json").read_text(encoding="utf-8")
        )

        # 1) 未授权 AREAL_BUILD_LOCK=0 不得绕过锁，必须排队并输出诊断。
        unauth_stderr = self.tmp / "unauth.stderr"
        with unauth_stderr.open("w", encoding="utf-8") as err_fh:
            unauth = subprocess.Popen(
                [sys.executable, str(LOCAL_CARGO), "build"],
                env=self._base_env(
                    TEST_JOB_ID="unauth-zero",
                    TEST_SLEEP_S="0.02",
                    AREAL_BUILD_SLOTS="1",
                    AREAL_BUILD_LOCK="0",
                ),
                stdout=subprocess.PIPE,
                stderr=err_fh,
                text=True,
                start_new_session=True,
            )
        self.addCleanup(self._cleanup_proc, unauth)
        self._wait_for_file_contains(unauth_stderr, "ignoring unauthorized AREAL_BUILD_LOCK=0")
        self.assertIsNone(unauth.poll(), "unauthorized AREAL_BUILD_LOCK=0 must still wait for slot")

        # 2) 非祖先/异 PGID 进程伪造活跃持有者的 PGID/PID 令牌不得劫持槽位。
        spoof_stderr = self.tmp / "spoof.stderr"
        with spoof_stderr.open("w", encoding="utf-8") as err_fh:
            spoof = subprocess.Popen(
                [sys.executable, str(LOCAL_CARGO), "build"],
                env=self._base_env(
                    TEST_JOB_ID="spoof-token",
                    TEST_SLEEP_S="0.02",
                    AREAL_BUILD_SLOTS="1",
                    _AREAL_BUILD_LOCK_HELD="1",
                    AREAL_BUILD_LOCK_HELD_PGID=str(holder_meta["pgid"]),
                    AREAL_BUILD_LOCK_HELD_PID=str(holder_meta["pid"]),
                    AREAL_BUILD_LOCK_HELD_SLOT="0",
                ),
                stdout=subprocess.PIPE,
                stderr=err_fh,
                text=True,
                start_new_session=True,
            )
        self.addCleanup(self._cleanup_proc, spoof)
        self._wait_for_file_contains(spoof_stderr, "ignoring unverified re-entrant lock token")
        self.assertIsNone(spoof.poll(), "spoofed re-entrant token must still wait for slot")

        release_file.write_text("go", encoding="utf-8")
        _, holder_err = holder.communicate(timeout=5)
        self.assertEqual(holder.returncode, 0, holder_err)
        unauth.communicate(timeout=5)
        spoof.communicate(timeout=5)
        self.assertEqual(unauth.returncode, 0, unauth_stderr.read_text(encoding="utf-8"))
        self.assertEqual(spoof.returncode, 0, spoof_stderr.read_text(encoding="utf-8"))

    def test_status_cli_reports_active_holders_and_stale_metadata_after_sigkill(self):
        worktree_dir = self.tmp / "wt-status-demo"
        worktree_dir.mkdir()
        ready_file = self.tmp / "status.ready"
        holder_script = _write_executable(
            self.tmp / "status_holder.py",
            f"""#!{sys.executable}
import os, pathlib, time
pathlib.Path({str(ready_file)!r}).write_text(str(os.getpid()), encoding="utf-8")
time.sleep(30)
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
            ],
            cwd=worktree_dir,
            env=self._base_env(AREAL_BUILD_SLOTS="2"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(self._cleanup_proc, holder)
        status_child_pid = int(self._wait_for_file(ready_file))
        self.addCleanup(self._cleanup_pid, status_child_pid)

        # 活跃持有期间 --status --json 应报告 slot 0 held、slot 1 free。
        active_res = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "--status", "--json"],
            env=self._base_env(AREAL_BUILD_SLOTS="2"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(active_res.returncode, 0, active_res.stderr)
        active_data = json.loads(active_res.stdout)
        self.assertEqual(active_data["active_count"], 1)
        self.assertEqual(active_data["stale_count"], 0)
        slot0 = active_data["slot_states"][0]
        self.assertEqual(slot0["state"], "held")
        self.assertTrue(slot0["locked"])
        self.assertFalse(slot0["stale"])
        self.assertTrue(slot0["holder_alive"])
        self.assertEqual(slot0["metadata"]["pid"], holder.pid)
        self.assertEqual(slot0["metadata"]["cwd"], str(worktree_dir.resolve()))
        self.assertEqual(slot0["metadata"]["cmd"], "lock-exec status_holder.py")
        self.assertEqual(active_data["slot_states"][1]["state"], "free")

        # SIGKILL 杀死持有者后内核释放 flock 但留下陈旧 sidecar/slot 元数据，--status 必须诊断为 stale_metadata。
        os.kill(holder.pid, signal.SIGKILL)
        holder.wait(timeout=5)

        stale_json_res = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "--status", "--json"],
            env=self._base_env(AREAL_BUILD_SLOTS="2"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(stale_json_res.returncode, 0, stale_json_res.stderr)
        stale_data = json.loads(stale_json_res.stdout)
        self.assertEqual(stale_data["active_count"], 0)
        self.assertEqual(stale_data["stale_count"], 1)
        stale_slot0 = stale_data["slot_states"][0]
        self.assertEqual(stale_slot0["state"], "stale_metadata")
        self.assertFalse(stale_slot0["locked"])
        self.assertTrue(stale_slot0["stale"])
        self.assertFalse(stale_slot0["holder_alive"])

        stale_text_res = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "--status"],
            env=self._base_env(AREAL_BUILD_SLOTS="2"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(stale_text_res.returncode, 0, stale_text_res.stderr)
        self.assertIn("STALE_METADATA", stale_text_res.stdout)
        self.assertIn("STALE: lock not held", stale_text_res.stdout)

        # 新构建复用该槽位并正常退出后，陈旧元数据被自动清理，状态回到 free。
        clean_run = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "print('ok')",
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="2"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(clean_run.returncode, 0, clean_run.stderr)
        free_res = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "--status", "--json"],
            env=self._base_env(AREAL_BUILD_SLOTS="2"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(free_res.returncode, 0, free_res.stderr)
        free_data = json.loads(free_res.stdout)
        self.assertEqual(free_data["active_count"], 0)
        self.assertEqual(free_data["stale_count"], 0)
        self.assertEqual(free_data["slot_states"][0]["state"], "free")

    def test_is_non_compiling_cargo_invocation_classification(self):
        mod = _load_local_cargo()
        non_compiling_cases = [
            ["--version"],
            ["-V"],
            ["--help"],
            ["-h"],
            ["+stable", "--version"],
            ["-q", "-V"],
            ["fmt"],
            ["fmt", "--all", "--", "--check"],
            ["+stable", "fmt", "--check"],
            ["+nightly-2026-01-01", "fmt", "--all", "--", "--check"],
            ["--color", "always", "metadata", "--no-deps"],
            ["--color=never", "-q", "-vv", "--frozen", "--locked", "--offline", "tree"],
            ["--config", "net.offline=true", "locate-project"],
            ["--config=net.offline=true", "pkgid"],
            ["--manifest-path", "core/Cargo.toml", "verify-project"],
            ["--manifest-path=core/Cargo.toml", "read-manifest"],
            ["-Z", "unstable-options", "metadata"],
            ["-Zunstable-options", "metadata"],
            ["-C", "core", "locate-project"],
            ["version"],
            ["help"],
            ["help", "clippy"],
            ["run", "--help"],
            ["run", "-h"],
            ["clippy", "--help"],
            ["clippy", "-h"],
            ["+stable", "--color", "never", "test", "-h"],
        ]
        for args in non_compiling_cases:
            with self.subTest(non_compiling=args):
                self.assertTrue(mod.is_non_compiling_cargo_invocation(args))

        compiling_or_unsafe_cases = [
            [],
            ["--"],
            ["build"],
            ["build", "-p", "areal-core", "--help"],
            ["check"],
            ["clippy"],
            ["clippy", "--all-targets", "--", "-D", "warnings"],
            ["test"],
            ["test", "--", "--help"],
            ["run", "--", "-h"],
            ["run", "foo", "--help"],
            ["run", "--bin", "foo", "--help"],
            ["preview", "--help"],
            ["preview", "-h"],
            ["nextest", "run"],
            ["run"],
            ["doc"],
            ["bench"],
            ["install", "ripgrep"],
            ["publish"],
            ["package"],
            ["rustc"],
            ["rustdoc"],
            ["fix"],
            ["miri", "test"],
            ["expand"],
            ["+stable", "clippy"],
            ["--color", "always", "check"],
            # 值参数消费掉看起来像非编译子命令的 token 时必须 fail-closed
            ["--color", "fmt", "build"],
            ["--color", "fmt"],
            ["--config", "fmt"],
            ["--manifest-path", "metadata"],
            ["--color"],
            ["-Z"],
            # 未知全局标志必须 fail-closed
            ["--unknown-flag", "fmt"],
            ["--unknown-flag=1", "metadata"],
        ]
        for args in compiling_or_unsafe_cases:
            with self.subTest(compiling=args):
                self.assertFalse(mod.is_non_compiling_cargo_invocation(args))

    def test_non_compiling_cargo_bypasses_saturated_slots_while_compiling_waits(self):
        release_file = self.tmp / "non-compiling-release.flag"
        ready_file = self.tmp / "non-compiling-holder.ready"
        holder_script = _write_executable(
            self.tmp / "non_compiling_holder.py",
            f"""#!{sys.executable}
import os, pathlib, time
pathlib.Path({str(ready_file)!r}).write_text("ready", encoding="utf-8")
release = pathlib.Path({str(release_file)!r})
release_parent = str(release.parent)
deadline = time.monotonic() + 30.0
while not release.exists():
    if time.monotonic() >= deadline or not os.path.isdir(release_parent):
        raise SystemExit(1)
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
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(self._cleanup_proc, holder)
        self._wait_for_file(ready_file)

        # 所有槽位被占满时，非编译命令必须立即穿透不阻塞。
        for args in (
            ["fmt", "--all", "--", "--check"],
            ["+stable", "fmt", "--check"],
            ["--color", "always", "metadata", "--no-deps"],
            ["run", "--help"],
            ["clippy", "--help"],
        ):
            with self.subTest(bypass=args):
                started = time.monotonic()
                res = subprocess.run(
                    [sys.executable, str(LOCAL_CARGO), *args],
                    env=self._base_env(
                        TEST_JOB_ID="bypass",
                        TEST_SLEEP_S="0.01",
                        AREAL_BUILD_SLOTS="1",
                    ),
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertLess(time.monotonic() - started, 2.0)
                self.assertNotIn("waiting for build slot", res.stderr)

        # 编译类子命令及带额外参数或未知/别名子命令的 `--help` 仍必须等待槽位释放。
        waiters: list[tuple[list[str], subprocess.Popen[str], Path]] = []
        for idx, args in enumerate(
            (
                ["clippy"],
                ["check"],
                ["build"],
                ["test"],
                ["test", "--", "--help"],
                ["run", "foo", "--help"],
                ["run", "--bin", "foo", "--help"],
                ["preview", "--help"],
            )
        ):
            stderr_path = self.tmp / f"compile-waiter-{idx}.stderr"
            with stderr_path.open("w", encoding="utf-8") as err_fh:
                proc = subprocess.Popen(
                    [sys.executable, str(LOCAL_CARGO), *args],
                    env=self._base_env(
                        TEST_JOB_ID=f"compile-{idx}",
                        TEST_SLEEP_S="0.01",
                        AREAL_BUILD_SLOTS="1",
                    ),
                    stdout=subprocess.DEVNULL,
                    stderr=err_fh,
                    text=True,
                )
            self.addCleanup(self._cleanup_proc, proc)
            waiters.append((args, proc, stderr_path))

        # 确认队头等待者确实阻塞在槽位上，且全部需持锁子命令尚未退出。
        self._wait_for_file_contains(waiters[0][2], "waiting for build slot")
        for args, proc, _ in waiters:
            self.assertIsNone(proc.poll(), f"compiling command {args!r} must wait for build slot")

        release_file.write_text("go", encoding="utf-8")
        holder.wait(timeout=5)
        for args, proc, stderr_path in waiters:
            proc.communicate(timeout=5)
            self.assertEqual(
                proc.returncode, 0, f"{args}: {stderr_path.read_text(encoding='utf-8')}"
            )

    def test_nsh_cargo_command_summary_and_worktree_resolution(self):
        mod = _load_local_cargo()
        self.assertEqual(
            mod.summarize_command(
                [
                    "nsh-cargo",
                    "build",
                    "--manifest-path",
                    "/tmp/secret/Cargo.toml",
                    "-p",
                    "nsh-app-areal-test",
                    "--token",
                    "secret-val",
                ]
            ),
            "nsh-cargo build -p nsh-app-areal-test",
        )
        self.assertEqual(
            mod.summarize_command(
                [
                    "nsh-cargo",
                    "--config",
                    "patch.crates-io.x.path=/secret",
                    "build",
                    "--package=nsh-app-areal-describe",
                ]
            ),
            "nsh-cargo build -p nsh-app-areal-describe",
        )
        self.assertEqual(
            mod.summarize_command(["nsh-cargo", "check", "--manifest-path", "/a/Cargo.toml"]),
            "nsh-cargo check",
        )
        self.assertEqual(mod.summarize_command(["nsh-cargo"]), "nsh-cargo")

        # 1) Primary git repo: clients/nsh -> worktree name is repo root name, not "nsh"
        primary_wt = self.tmp / "wt-primary-repo"
        (primary_wt / ".git").mkdir(parents=True)
        primary_nsh = primary_wt / "clients/nsh"
        primary_nsh.mkdir(parents=True)
        self.assertEqual(
            mod.build_slot_metadata(["nsh-cargo", "build"], cwd=primary_nsh)["worktree"],
            "wt-primary-repo",
        )

        # 2) Linked git worktree (.git is a file): nested .nsh/rust -> worktree root name
        linked_wt = self.tmp / "triton-demo"
        linked_wt.mkdir(parents=True)
        (linked_wt / ".git").write_text(
            "gitdir: /somewhere/.git/worktrees/triton-demo\n", encoding="utf-8"
        )
        linked_rust = linked_wt / "clients/nsh/.nsh/rust"
        linked_rust.mkdir(parents=True)
        self.assertEqual(
            mod.build_slot_metadata(["nsh-cargo", "build"], cwd=linked_rust)["worktree"],
            "triton-demo",
        )

        # 3) Non-git checkout with scripts/local-cargo.py: clients/nsh -> checkout root name
        archive_wt = self.tmp / "wt-archive-checkout"
        (archive_wt / "scripts").mkdir(parents=True)
        (archive_wt / "scripts/local-cargo.py").write_text("# stub\n", encoding="utf-8")
        archive_nsh = archive_wt / "clients/nsh"
        archive_nsh.mkdir(parents=True)
        self.assertEqual(
            mod.build_slot_metadata(["nsh-cargo", "build"], cwd=archive_nsh)["worktree"],
            "wt-archive-checkout",
        )

        # 4) Standalone non-git dir falls back to cwd.name
        standalone = self.tmp / "standalone-dir"
        standalone.mkdir()
        self.assertEqual(
            mod.build_slot_metadata(["cargo", "build"], cwd=standalone)["worktree"],
            "standalone-dir",
        )

    def test_cargo_shim_routes_through_local_cargo_enforces_slots_and_avoids_recursion(self):
        mod = _load_local_cargo()
        shim_dir = ROOT / "scripts/cargo-shim"
        shim_cargo = shim_dir / "cargo"
        self.assertTrue(shim_cargo.is_file() and os.access(shim_cargo, os.X_OK))

        # resolve_real_cargo skips ROOT/scripts/cargo-shim, AREAL_CARGO_SHIM_DIR, and sibling worktree shims.
        sibling_shim_dir = self.tmp / "other-wt/scripts/cargo-shim"
        _write_executable(sibling_shim_dir / "cargo", "#!/bin/sh\nexit 99\n")
        (self.tmp / "other-wt/scripts/local-cargo.py").write_text("# stub\n", encoding="utf-8")
        custom_shim_dir = self.tmp / "custom-shim"
        _write_executable(custom_shim_dir / "cargo", "#!/bin/sh\nexit 99\n")
        resolved = mod.resolve_real_cargo(
            {
                "PATH": f"{shim_dir}:{sibling_shim_dir}:{custom_shim_dir}:{self.bin_dir}:/usr/bin:/bin",
                "AREAL_CARGO_SHIM_DIR": str(custom_shim_dir),
            }
        )
        self.assertEqual(resolved, str(self.bin_dir / "cargo"))

        # Run 4 concurrent `cargo build` through the shim with 2 slots: capped at 2, zero recursion.
        shim_path = f"{shim_dir}:{self.bin_dir}:{Path(sys.executable).parent}:/usr/bin:/bin"
        procs = [
            subprocess.Popen(
                [str(shim_cargo), "build"],
                env=self._base_env(
                    PATH=shim_path,
                    TEST_JOB_ID=f"shim-job-{i}",
                    TEST_SLEEP_S="0.2",
                    AREAL_BUILD_SLOTS="2",
                ),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for i in range(4)
        ]
        for proc in procs:
            self.addCleanup(self._cleanup_proc, proc)
        for proc in procs:
            _, stderr = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 0, stderr)

        lines = self.events_log.read_text(encoding="utf-8").splitlines()
        observed = [int(line.split("active=")[1]) for line in lines]
        self.assertEqual(len([line for line in lines if line.startswith("enter ")]), 4)
        self.assertLessEqual(max(observed), 2, lines)
        self.assertEqual(max(observed), 2, f"expected both slots utilized via shim: {lines}")

        # Explicit recursion guard (_AREAL_CARGO_SHIM_ACTIVE=1) falls directly through to real cargo.
        direct_bin = self.tmp / "direct-cargo-bin"
        _write_executable(
            direct_bin / "cargo",
            '#!/bin/sh\necho "DIRECT_OK:$*:${_AREAL_BUILD_LOCK_HELD:-unset}"\n',
        )
        guard_res = subprocess.run(
            [str(shim_cargo), "build", "--release"],
            env=self._base_env(
                PATH=f"{shim_dir}:{direct_bin}:{Path(sys.executable).parent}:/usr/bin:/bin",
                _AREAL_CARGO_SHIM_ACTIVE="1",
            ),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(guard_res.returncode, 0, guard_res.stderr)
        self.assertEqual(guard_res.stdout.strip(), "DIRECT_OK:build --release:unset")

    def test_cargo_shim_nested_subcommand_does_not_self_deadlock(self):
        shim_dir = ROOT / "scripts/cargo-shim"
        nested_bin = self.tmp / "nested-cargo-bin"
        _write_executable(
            nested_bin / "cargo",
            f"""#!{sys.executable}
import os, subprocess, sys
args = sys.argv[1:]
if args[:1] == ["clippy"]:
    # Simulate cargo-clippy spawning an inner `cargo check` found via PATH (hits cargo-shim!).
    inner = subprocess.run(["cargo", "check"], capture_output=True, text=True, check=False)
    print(f"OUTER_HELD={{os.environ.get('_AREAL_BUILD_LOCK_HELD')}} INNER_RC={{inner.returncode}} INNER_OUT={{inner.stdout.strip()}}")
    if inner.stderr:
        sys.stderr.write(inner.stderr)
    raise SystemExit(inner.returncode)
print(f"INNER_ARGS={{' '.join(args)}} HELD={{os.environ.get('_AREAL_BUILD_LOCK_HELD')}}")
""",
        )
        env = self._base_env(
            PATH=f"{shim_dir}:{nested_bin}:{Path(sys.executable).parent}:/usr/bin:/bin",
            AREAL_BUILD_SLOTS="1",
        )
        res = subprocess.run(
            [str(shim_dir / "cargo"), "clippy"],
            env=env,
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(
            res.stdout.strip(),
            "OUTER_HELD=1 INNER_RC=0 INNER_OUT=INNER_ARGS=check HELD=1",
        )
        self.assertIn("reusing parent build slot 0", res.stderr)

    def test_cargo_shim_non_compiling_fmt_and_ci_bypass_saturated_slots(self):
        shim_dir = ROOT / "scripts/cargo-shim"
        release_file = self.tmp / "shim-release.flag"
        ready_file = self.tmp / "shim-holder.ready"
        holder_script = _write_executable(
            self.tmp / "shim_holder.py",
            f"""#!{sys.executable}
import os, pathlib, time
pathlib.Path({str(ready_file)!r}).write_text("ready", encoding="utf-8")
release = pathlib.Path({str(release_file)!r})
release_parent = str(release.parent)
deadline = time.monotonic() + 30.0
while not release.exists():
    if time.monotonic() >= deadline or not os.path.isdir(release_parent):
        raise SystemExit(1)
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
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(self._cleanup_proc, holder)
        self._wait_for_file(ready_file)

        shim_path = f"{shim_dir}:{self.bin_dir}:{Path(sys.executable).parent}:/usr/bin:/bin"
        # Non-compiling invocations through shim bypass saturated lock immediately.
        for args in (["fmt", "--all", "--", "--check"], ["--version"], ["metadata", "--no-deps"]):
            with self.subTest(non_compiling=args):
                started = time.monotonic()
                res = subprocess.run(
                    [str(shim_dir / "cargo"), *args],
                    env=self._base_env(
                        PATH=shim_path,
                        TEST_JOB_ID="shim-bypass",
                        TEST_SLEEP_S="0.01",
                        AREAL_BUILD_SLOTS="1",
                    ),
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertLess(time.monotonic() - started, 2.0)
                self.assertNotIn("waiting for build slot", res.stderr)

        # CI=true and authorized test bypass also pass through shim without waiting.
        for label, extra in (
            ("github-actions", {"GITHUB_ACTIONS": "true"}),
            (
                "test-bypass",
                {"AREAL_BUILD_LOCK": "0", "AREAL_BUILD_LOCK_TEST_BYPASS": "1"},
            ),
        ):
            with self.subTest(mode=label):
                started = time.monotonic()
                res = subprocess.run(
                    [str(shim_dir / "cargo"), "build"],
                    env=self._base_env(
                        PATH=shim_path,
                        TEST_JOB_ID=f"shim-{label}",
                        TEST_SLEEP_S="0.01",
                        AREAL_BUILD_SLOTS="1",
                        **extra,
                    ),
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertLess(time.monotonic() - started, 2.0)

        release_file.write_text("go", encoding="utf-8")
        holder.wait(timeout=5)

    def test_atomic_sidecar_metadata_never_exposes_partial_json_under_concurrent_reads(self):
        import threading

        mod = _load_local_cargo()
        sidecar_path = self.tmp / "atomic.lock.0.meta.json"
        mod._write_slot_sidecar_metadata(str(sidecar_path), {"seq": 0, "cmd": "cargo build"})

        stop = threading.Event()
        errors: list[str] = []
        reads = 0

        def _reader() -> None:
            nonlocal reads
            while not stop.is_set():
                try:
                    raw = sidecar_path.read_text(encoding="utf-8")
                    data = json.loads(raw)
                    if not isinstance(data, dict) or "seq" not in data:
                        errors.append(f"unexpected payload: {data!r}")
                    reads += 1
                except Exception as exc:  # noqa: BLE001 - capture any decode/partial read error
                    errors.append(f"{type(exc).__name__}: {exc}")

        reader = threading.Thread(target=_reader, daemon=True)
        reader.start()
        try:
            for seq in range(1, 201):
                mod._write_slot_sidecar_metadata(
                    str(sidecar_path),
                    {
                        "seq": seq,
                        "pid": os.getpid(),
                        "child_pgid": os.getpid() + seq,
                        "cmd": f"cargo check -p pkg-{seq:04d}",
                    },
                )
        finally:
            stop.set()
            reader.join(timeout=5)

        self.assertEqual(errors, [], f"concurrent reader saw partial/invalid JSON: {errors[:5]}")
        self.assertGreater(reads, 0)
        final_data = json.loads(sidecar_path.read_text(encoding="utf-8"))
        self.assertEqual(final_data["seq"], 200)
        self.assertEqual(os.stat(sidecar_path).st_mode & 0o777, 0o600)
        leftovers = list(self.tmp.glob("atomic.lock.0.meta.json.*.tmp"))
        self.assertEqual(leftovers, [], f"stale temp files leaked: {leftovers}")

        # Sidecar writer also refuses symlink targets without modifying the target file.
        victim = self.tmp / "sidecar-victim.txt"
        victim.write_text("intact", encoding="utf-8")
        victim.chmod(0o600)
        sym_sidecar = self.tmp / "sym.lock.0.meta.json"
        os.symlink(victim, sym_sidecar)
        mod._write_slot_sidecar_metadata(str(sym_sidecar), {"pid": 999})
        self.assertEqual(victim.read_text(encoding="utf-8"), "intact")
        self.assertTrue(sym_sidecar.is_symlink())

    def test_sidecar_release_preserves_open_reader_inode_without_truncation(self):
        """P1-2: exiting a slot unlinks the sidecar without truncating its published inode."""
        mod = _load_local_cargo()
        env = self._base_env(AREAL_BUILD_SLOTS="1")
        sidecar_path = Path(f"{self.lock_prefix}.0.meta.json")
        slot_path = Path(f"{self.lock_prefix}.0")

        reader_fh = None
        try:
            with mod.acquire_build_slot(env, cmd=["cargo", "check"]) as slot_index:
                self.assertEqual(slot_index, 0)
                self.assertTrue(sidecar_path.is_file())
                # Open unbuffered descriptor BEFORE slot release; read ONLY after release.
                reader_fh = open(sidecar_path, "rb", buffering=0)
            self.assertFalse(sidecar_path.exists(), "sidecar path must be unlinked on release")
            self.assertEqual(
                slot_path.read_bytes(),
                b"",
                "persistent flock file must still be truncated on release",
            )
            raw = reader_fh.read()
        finally:
            if reader_fh is not None:
                reader_fh.close()

        self.assertTrue(raw, "open descriptor must not see 0 bytes after sidecar release")
        parsed = json.loads(raw.decode("utf-8"))
        self.assertEqual(parsed["pid"], os.getpid())
        self.assertEqual(parsed["slot"], 0)
        self.assertIn("cargo check", parsed["cmd"])

        # Cleanup refuses symlinks, hardlinks, and non-private permissions.
        victim = self.tmp / "clear-victim.json"
        victim.write_text('{"keep":1}\n', encoding="utf-8")
        victim.chmod(0o600)
        sym_target = self.tmp / "clear-sym.meta.json"
        os.symlink(victim, sym_target)
        mod._clear_slot_sidecar_metadata(str(sym_target))
        self.assertTrue(sym_target.is_symlink())
        self.assertEqual(victim.read_text(encoding="utf-8"), '{"keep":1}\n')

        hardlink_a = self.tmp / "clear-hard-a.meta.json"
        hardlink_b = self.tmp / "clear-hard-b.meta.json"
        hardlink_a.write_text('{"keep":2}\n', encoding="utf-8")
        hardlink_a.chmod(0o600)
        os.link(hardlink_a, hardlink_b)
        mod._clear_slot_sidecar_metadata(str(hardlink_a))
        self.assertTrue(hardlink_a.exists())

        group_readable = self.tmp / "clear-group.meta.json"
        group_readable.write_text('{"keep":3}\n', encoding="utf-8")
        group_readable.chmod(0o644)
        mod._clear_slot_sidecar_metadata(str(group_readable))
        self.assertTrue(group_readable.exists())

    def test_cargo_shim_relative_and_dot_path_entries_do_not_recurse_and_preserve_symlinks(self):
        """P1-1: `.`, empty PATH segment, and `./bin` resolve to absolute paths without looping."""
        mod = _load_local_cargo()
        shim_dir = ROOT / "scripts/cargo-shim"

        # 1) resolve_real_cargo returns absolute paths for `.`, `""`, and `./bin`, preserving proxy symlinks.
        work = self.tmp / "dot-path-work"
        sub_bin = work / "bin"
        work.mkdir()
        sub_bin.mkdir()
        _write_executable(work / "cargo", '#!/bin/sh\necho "REAL_OK:$*"\n')
        rustup_proxy = _write_executable(
            self.tmp / "rustup-proxy-target", '#!/bin/sh\necho "PROXY_OK:$0:$*"\n'
        )
        (sub_bin / "cargo").symlink_to(rustup_proxy)

        prev_cwd = os.getcwd()
        os.chdir(work)
        try:
            real_cwd = os.getcwd()
            resolved_dot = mod.resolve_real_cargo({"PATH": f"{shim_dir}:.:/usr/bin:/bin"})
            self.assertEqual(resolved_dot, os.path.join(real_cwd, "cargo"))
            self.assertTrue(os.path.isabs(resolved_dot))

            resolved_empty = mod.resolve_real_cargo({"PATH": f"{shim_dir}::/usr/bin:/bin"})
            self.assertEqual(resolved_empty, os.path.join(real_cwd, "cargo"))

            resolved_rel_symlink = mod.resolve_real_cargo(
                {"PATH": f"{shim_dir}:./bin:/usr/bin:/bin"}
            )
            self.assertEqual(resolved_rel_symlink, os.path.join(real_cwd, "bin", "cargo"))
            self.assertNotEqual(resolved_rel_symlink, str(rustup_proxy))
        finally:
            os.chdir(prev_cwd)

        # 2) End-to-end bounded test with counting python3 launcher (exits 89 on pass >= 3).
        counter_bin = self.tmp / "counting-py-bin"
        count_file = self.tmp / "local-cargo-passes.count"
        _write_executable(
            counter_bin / "python3",
            f"""#!{sys.executable}
import os, pathlib, sys
args = sys.argv[1:]
if any("local-cargo.py" in a for a in args):
    p = pathlib.Path({str(count_file)!r})
    n = int(p.read_text(encoding="utf-8").strip()) + 1 if p.exists() else 1
    p.write_text(str(n), encoding="utf-8")
    if n >= 3:
        sys.stderr.write(f"RECURSION_ABORT pass={{n}}\\n")
        raise SystemExit(89)
os.execv({sys.executable!r}, [{sys.executable!r}, *args])
""",
        )

        for label, rel_segment, expected_prefix in (
            ("dot", ".", "REAL_OK:"),
            ("empty-segment", "", "REAL_OK:"),
            ("rel-bin-symlink", "./bin", f"PROXY_OK:{work.resolve() / 'bin/cargo'}:"),
        ):
            for cargo_args in (["--version"], ["build"]):
                with self.subTest(entry=label, args=cargo_args):
                    if count_file.exists():
                        count_file.unlink()
                    path_val = f"{shim_dir}:{rel_segment}:{counter_bin}:{Path(sys.executable).parent}:/usr/bin:/bin"
                    res = subprocess.run(
                        [str(shim_dir / "cargo"), *cargo_args],
                        cwd=work,
                        env=self._base_env(PATH=path_val, AREAL_BUILD_SLOTS="1"),
                        capture_output=True,
                        text=True,
                        timeout=10,
                        check=False,
                    )
                    self.assertEqual(res.returncode, 0, res.stderr)
                    self.assertEqual(
                        res.stdout.strip(),
                        f"{expected_prefix}{' '.join(cargo_args)}",
                    )
                    self.assertEqual(
                        int(count_file.read_text(encoding="utf-8").strip()),
                        1,
                        f"expected single local-cargo.py pass, stderr={res.stderr!r}",
                    )

        # 3) Symlink-parent traversal (`current/../bin` where `current -> toolchain/2026`):
        #    must NOT lexically collapse `current/..` into `work/bin` (absent or symlinked to shim).
        sym_work = self.tmp / "symlink-parent-work"
        (sym_work / "toolchain/2026").mkdir(parents=True)
        (sym_work / "toolchain/bin").mkdir(parents=True)
        _write_executable(
            sym_work / "toolchain/bin/cargo",
            '#!/bin/sh\necho "SYMLINK_PARENT_OK:$*"\n',
        )
        (sym_work / "current").symlink_to(sym_work / "toolchain/2026")

        for bin_state in ("absent-work-bin", "work-bin-symlinked-to-shim"):
            if bin_state == "work-bin-symlinked-to-shim":
                (sym_work / "bin").symlink_to(shim_dir)
            for path_kind, entry in (
                ("rel", "./current/../bin"),
                ("abs", f"{sym_work}/current/../bin"),
            ):
                for cargo_args in (["--version"], ["build"]):
                    with self.subTest(bin_state=bin_state, path_kind=path_kind, args=cargo_args):
                        if count_file.exists():
                            count_file.unlink()
                        path_val = f"{shim_dir}:{entry}:{counter_bin}:{Path(sys.executable).parent}:/usr/bin:/bin"
                        res = subprocess.run(
                            [str(shim_dir / "cargo"), *cargo_args],
                            cwd=sym_work,
                            env=self._base_env(PATH=path_val, AREAL_BUILD_SLOTS="1"),
                            capture_output=True,
                            text=True,
                            timeout=10,
                            check=False,
                        )
                        self.assertEqual(res.returncode, 0, res.stderr)
                        self.assertEqual(
                            res.stdout.strip(),
                            f"SYMLINK_PARENT_OK:{' '.join(cargo_args)}",
                        )
                        self.assertEqual(
                            int(count_file.read_text(encoding="utf-8").strip()),
                            1,
                            f"expected single local-cargo.py pass, stderr={res.stderr!r}",
                        )

    def _wait_for_ticket_count(
        self, tickets_dir: Path, expected: int, timeout_s: float = 5.0
    ) -> list[Path]:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if tickets_dir.is_dir():
                tickets = sorted(tickets_dir.glob("*.ticket"))
                if len(tickets) >= expected:
                    return tickets
            time.sleep(0.02)
        found = sorted(tickets_dir.glob("*.ticket")) if tickets_dir.is_dir() else []
        self.fail(f"timed out waiting for {expected} tickets in {tickets_dir}; found {found}")

    def test_fifo_queue_strict_ordering_under_multi_waiter_contention_and_dead_waiter_recovery(
        self,
    ):
        mod = _load_local_cargo()
        tickets_dir = Path(mod.ticket_queue_dir(self.lock_prefix))
        order_log = self.tmp / "fifo-order.log"

        holder_ready = self.tmp / "fifo-holder.ready"
        holder_release = self.tmp / "fifo-holder.release"
        holder_script = _write_executable(
            self.tmp / "fifo_holder.py",
            f"""#!{sys.executable}
import os, pathlib, time
pathlib.Path({str(holder_ready)!r}).write_text("1", encoding="utf-8")
release = pathlib.Path({str(holder_release)!r})
release_parent = str(release.parent)
deadline = time.monotonic() + 30.0
while not release.exists():
    if time.monotonic() >= deadline or not os.path.isdir(release_parent):
        raise SystemExit(1)
    time.sleep(0.02)
""",
        )
        waiter_script = _write_executable(
            self.tmp / "fifo_waiter.py",
            f"""#!{sys.executable}
import os, pathlib, sys, time
label = sys.argv[1]
log_path = pathlib.Path({str(order_log)!r})
with log_path.open("a", encoding="utf-8") as fh:
    fh.write(f"{{label}}\\n")
time.sleep(0.06)
""",
        )

        # 1) Multi-waiter strict FIFO ordering (W1 -> W2 -> W3 -> W4) with 1 slot.
        holder = subprocess.Popen(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                str(holder_script),
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(self._cleanup_proc, holder)
        self._wait_for_file(holder_ready)

        waiters: list[subprocess.Popen[str]] = []
        for idx in range(1, 5):
            proc = subprocess.Popen(
                [
                    sys.executable,
                    str(LOCAL_CARGO),
                    "--lock-exec",
                    "--",
                    sys.executable,
                    str(waiter_script),
                    f"W{idx}",
                ],
                env=self._base_env(AREAL_BUILD_SLOTS="1"),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            self.addCleanup(self._cleanup_proc, proc)
            waiters.append(proc)
            self._wait_for_ticket_count(tickets_dir, idx)

        status_res = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "--status", "--json"],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(status_res.returncode, 0, status_res.stderr)
        status_data = json.loads(status_res.stdout)
        self.assertEqual(status_data["active_count"], 1)
        self.assertEqual(status_data["queued_waiters"], 4)

        holder_release.write_text("go", encoding="utf-8")
        holder.wait(timeout=5)
        self.assertEqual(holder.returncode, 0)
        for proc in waiters:
            _, stderr = proc.communicate(timeout=10)
            self.assertEqual(proc.returncode, 0, stderr)

        self.assertEqual(
            order_log.read_text(encoding="utf-8").splitlines(),
            ["W1", "W2", "W3", "W4"],
        )
        self.assertEqual(list(tickets_dir.glob("*.ticket")), [])

        # 2) Dead-waiter (SIGKILL) ticket recovery preserves strict FIFO for remaining waiters.
        order_log.unlink()
        holder_ready.unlink()
        holder_release.unlink()

        holder2 = subprocess.Popen(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                str(holder_script),
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(self._cleanup_proc, holder2)
        self._wait_for_file(holder_ready)

        waiters2: list[subprocess.Popen[str]] = []
        tickets_before: list[Path] = []
        for idx in range(1, 4):
            proc = subprocess.Popen(
                [
                    sys.executable,
                    str(LOCAL_CARGO),
                    "--lock-exec",
                    "--",
                    sys.executable,
                    str(waiter_script),
                    f"K{idx}",
                ],
                env=self._base_env(AREAL_BUILD_SLOTS="1"),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            self.addCleanup(self._cleanup_proc, proc)
            waiters2.append(proc)
            tickets_before = self._wait_for_ticket_count(tickets_dir, idx)

        self.assertEqual(len(tickets_before), 3)
        k1_ticket, k2_ticket, k3_ticket = tickets_before
        self.assertIn(f"-{waiters2[0].pid}-", k1_ticket.name)

        # SIGKILL head waiter K1; K2's poll loop reaps K1's unlocked ticket while
        # K2 and K3 remain queued behind holder2.
        os.kill(waiters2[0].pid, signal.SIGKILL)
        self.assertEqual(waiters2[0].wait(timeout=5), -signal.SIGKILL)
        if waiters2[0].stdout is not None:
            waiters2[0].stdout.close()
        if waiters2[0].stderr is not None:
            waiters2[0].stderr.close()

        reap_deadline = time.monotonic() + 5.0
        while k1_ticket.exists() and time.monotonic() < reap_deadline:
            time.sleep(0.02)
        self.assertFalse(k1_ticket.exists(), f"stale ticket {k1_ticket} was not reaped")
        self.assertEqual(sorted(tickets_dir.glob("*.ticket")), [k2_ticket, k3_ticket])
        self.assertEqual(mod._count_live_tickets(self.lock_prefix), 2)

        holder_release.write_text("go", encoding="utf-8")
        holder2.wait(timeout=5)
        self.assertEqual(holder2.returncode, 0)
        for proc in waiters2[1:]:
            _, stderr = proc.communicate(timeout=10)
            self.assertEqual(proc.returncode, 0, stderr)

        self.assertEqual(
            order_log.read_text(encoding="utf-8").splitlines(),
            ["K2", "K3"],
        )
        self.assertEqual(list(tickets_dir.glob("*.ticket")), [])

        # 3) Unsafe (non-private / symlink) ticket dir degrades cleanly without touching target.
        unsafe_target = self.tmp / "unsafe-tickets-target"
        unsafe_target.mkdir()
        unsafe_prefix = str(self.tmp / "unsafe-qdir.lock")
        os.symlink(unsafe_target, f"{unsafe_prefix}.tickets")
        res_unsafe = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "print('unsafe-qdir-ok')",
            ],
            env=self._base_env(AREAL_BUILD_SLOTS="1", AREAL_BUILD_LOCK_PREFIX=unsafe_prefix),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(res_unsafe.returncode, 0, res_unsafe.stderr)
        self.assertEqual(res_unsafe.stdout.strip(), "unsafe-qdir-ok")
        self.assertIn("build semaphore unavailable", res_unsafe.stderr)
        self.assertEqual(list(unsafe_target.iterdir()), [])

    def test_test_compile_handoff_classification_and_safety_guards(self):
        mod = _load_local_cargo()
        host_target = mod._default_host_cargo_target()
        self.assertIsNotNone(host_target)
        host_var = mod._cargo_runner_env_var(host_target)
        self.assertIsNotNone(host_var)

        clean_cwd = self.tmp / "clean-ws"
        clean_cwd.mkdir()
        clean_cargo_home = self.tmp / "clean-cargo-home"
        clean_cargo_home.mkdir()
        clean_env = {"CARGO_HOME": str(clean_cargo_home)}

        for eligible_cmd, extra_env, expected_var in (
            (["cargo", "test", "-p", "areal-host", "--lib"], {}, host_var),
            (["cargo", "test", "--tests"], {}, host_var),
            (["cargo", "test", "--test", "concurrency"], {}, host_var),
            (["cargo", "test", "--test=concurrency"], {}, host_var),
            (["cargo", "test", "--bins"], {}, host_var),
            (["cargo", "test", "--bin", "areal"], {}, host_var),
            (["cargo", "test", "--examples"], {}, host_var),
            (["cargo", "test", "--example", "demo"], {}, host_var),
            (["cargo", "test", "--benches"], {}, host_var),
            (["cargo", "test", "--bench", "perf"], {}, host_var),
            (["cargo", "test", "--all-targets"], {}, host_var),
            (
                [
                    "cargo",
                    "+stable",
                    "--locked",
                    "test",
                    "-p",
                    "areal-host",
                    "--lib",
                    "--",
                    "--doc",
                    "--no-run",
                ],
                {},
                host_var,
            ),
            (
                ["cargo", "test", "--lib", "--target", "x86_64-unknown-linux-gnu"],
                {},
                "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER",
            ),
            (
                ["cargo", "test", "--lib"],
                {"CARGO_BUILD_TARGET": "aarch64-apple-darwin"},
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER",
            ),
            (
                ["cargo", "test", "--lib", "--config", "net.offline=true"],
                {},
                host_var,
            ),
        ):
            with self.subTest(eligible_cmd=eligible_cmd, extra_env=extra_env):
                config, exe, flags = mod.resolve_test_compile_handoff(
                    eligible_cmd, env={**clean_env, **extra_env}, cwd=clean_cwd
                )
                ((target, settings),) = mod.tomllib.loads(config)["target"].items()
                self.assertEqual(mod._cargo_runner_env_var(target), expected_var)
                self.assertEqual(settings["runner"], [str(mod.TEST_RUNNER_HANDOFF_SCRIPT)])
                self.assertEqual((exe, flags), (None, None))

        # Ineligible / unsafe invocations must never enable early compile-slot release.
        for cmd, extra_env, lock_exec in (
            (["cargo", "test"], {}, False),
            (["cargo", "test", "-p", "areal-host"], {}, False),
            (["cargo", "test", "--workspace"], {}, False),
            (["cargo", "test", "--", "--lib"], {}, False),
            (["cargo", "test", "-p", "--lib"], {}, False),
            (["cargo", "test", "--no-run"], {}, False),
            (["cargo", "test", "--lib", "--no-run"], {}, False),
            (["cargo", "test", "-p", "areal-host", "--no-run"], {}, False),
            (["cargo", "test", "--doc"], {}, False),
            (["cargo", "test", "--lib", "--doc"], {}, False),
            (["cargo", "test", "--test", "--doc"], {}, False),
            (["cargo", "test", "-p", "areal-host", "--doc"], {}, False),
            (["cargo", "test", "--lib", "--help"], {}, False),
            (["cargo", "-C", str(clean_cwd), "test", "--lib"], {}, False),
            (["cargo", "build"], {}, False),
            (["cargo", "check", "-p", "areal-host"], {}, False),
            (["cargo", "clippy"], {}, False),
            (["cargo", "run"], {}, False),
            (["nsh-cargo", "test", "--lib"], {}, False),
            (["cargo", "test", "--lib"], {}, True),
            (["cargo", "test", "--lib"], {"AREAL_BUILD_LOCK_HOLD_THROUGH_TESTS": "1"}, False),
            (
                [
                    "cargo",
                    "test",
                    "--lib",
                    "--target",
                    "aarch64-apple-darwin",
                    "--target",
                    "x86_64-apple-darwin",
                ],
                {},
                False,
            ),
            # --config runner or unparseable --config always disables handoff (even if env runner set).
            (
                [
                    "cargo",
                    "--config",
                    f'target.{host_target}.runner="/bin/true"',
                    "test",
                    "--lib",
                ],
                {host_var: "/bin/echo"},
                False,
            ),
            (
                [
                    "cargo",
                    "test",
                    "--lib",
                    '--config=target."cfg(all())".runner=["/bin/true"]',
                ],
                {},
                False,
            ),
            (
                ["cargo", "test", "--lib", "--config", "not-a-valid-file-or-toml"],
                {},
                False,
            ),
            (
                ["cargo", "test", "--lib", "--config", 'build.target="wasm32-unknown-unknown"'],
                {},
                False,
            ),
            # Non-lossless runner strings (quotes, backslashes, tabs/newlines) bail out of handoff.
            (["cargo", "test", "--lib"], {host_var: ""}, False),
            (["cargo", "test", "--lib"], {host_var: "   "}, False),
            (["cargo", "test", "--lib"], {host_var: '"/tmp/my runner" --flag'}, False),
            (["cargo", "test", "--lib"], {host_var: "./runner 'a b'"}, False),
            (["cargo", "test", "--lib"], {host_var: "./runner\\ --flag"}, False),
            (["cargo", "test", "--lib"], {host_var: "./runner\t--flag"}, False),
            (["cargo", "test", "--lib"], {host_var: "./runner\n--flag"}, False),
        ):
            with self.subTest(cmd=cmd, extra_env=extra_env, lock_exec=lock_exec):
                self.assertIsNone(
                    mod.resolve_test_compile_handoff(
                        cmd,
                        lock_exec=lock_exec,
                        env={**clean_env, **extra_env},
                        cwd=clean_cwd,
                    )
                )

        # Cargo config files in ancestor dirs or $CARGO_HOME with a runner or invalid TOML disable handoff.
        ancestor_ws = self.tmp / "ancestor-cfg" / "sub" / "pkg"
        ancestor_ws.mkdir(parents=True)
        ancestor_cfg = self.tmp / "ancestor-cfg" / ".cargo" / "config"
        ancestor_cfg.parent.mkdir(parents=True)
        ancestor_cfg.write_text(
            f'[target.{host_target}]\nrunner = "/bin/false"\n', encoding="utf-8"
        )
        self.assertIsNone(
            mod.resolve_test_compile_handoff(
                ["cargo", "test", "--lib"], env=clean_env, cwd=ancestor_ws
            )
        )
        # A CLI array would conflict with the TOML string before Cargo applies the env runner.
        self.assertIsNone(
            mod.resolve_test_compile_handoff(
                ["cargo", "test", "--lib"],
                env={**clean_env, host_var: "./runner"},
                cwd=ancestor_ws,
            )
        )
        # Unparseable TOML fails closed.
        ancestor_cfg.write_text("[[[not valid toml", encoding="utf-8")
        self.assertIsNone(
            mod.resolve_test_compile_handoff(
                ["cargo", "test", "--lib"], env=clean_env, cwd=ancestor_ws
            )
        )
        # [build].target without explicit --target or CARGO_BUILD_TARGET fails closed.
        ancestor_cfg.write_text('[build]\ntarget = "wasm32-unknown-unknown"\n', encoding="utf-8")
        self.assertIsNone(
            mod.resolve_test_compile_handoff(
                ["cargo", "test", "--lib"], env=clean_env, cwd=ancestor_ws
            )
        )

        # Runner script path containing whitespace fails closed.
        spaced_dir = self.tmp / "dir with space"
        spaced_runner = _write_executable(spaced_dir / "runner.sh", '#!/bin/sh\nexec "$@"\n')
        self.assertIsNone(
            mod.resolve_test_compile_handoff(
                ["cargo", "test", "--lib"],
                env=clean_env,
                runner_script=spaced_runner,
                cwd=clean_cwd,
            )
        )

    def test_cargo_test_releases_compile_slot_on_test_start_while_preserving_supervision_and_timeout(
        self,
    ):
        mod = _load_local_cargo()
        host_var = mod._cargo_runner_env_var(mod._default_host_cargo_target())
        self.assertIsNotNone(host_var)

        handoff_bin_dir = self.tmp / "handoff-bin"
        compile_started = self.tmp / "compile.started"
        compile_done = self.tmp / "compile.done"
        test_started = self.tmp / "test.started"
        test_release = self.tmp / "test.release"
        runner_record = self.tmp / "next-runner.json"
        check_entered = self.tmp / "check.entered"
        grandchild_pid_file = self.tmp / "grandchild.pid"

        # Custom downstream runner (mirrors .agents/scripts/local-test-runner.sh)
        next_runner = _write_executable(
            self.tmp / "custom_next_runner.py",
            f"""#!{sys.executable}
import json, os, pathlib, sys
record = {{
    "argv": sys.argv[1:],
    "runner_env": os.environ.get({host_var!r}),
    "has_release_file": "AREAL_BUILD_LOCK_RELEASE_FILE" in os.environ,
    "has_release_token": "AREAL_BUILD_LOCK_RELEASE_TOKEN" in os.environ,
    "has_lock_held": "_AREAL_BUILD_LOCK_HELD" in os.environ,
    "has_lock_pgid": "AREAL_BUILD_LOCK_HELD_PGID" in os.environ,
}}
pathlib.Path({str(runner_record)!r}).write_text(json.dumps(record), encoding="utf-8")
os.execv(sys.argv[1], sys.argv[1:])
""",
        )

        # Compiled test binary that signals test_started, optionally spawns a grandchild, and waits.
        fake_test_bin = _write_executable(
            self.tmp / "fake_test_bin.py",
            f"""#!{sys.executable}
import os, pathlib, subprocess, sys, time
gc = None
if os.environ.get("TEST_SPAWN_GRANDCHILD") == "1":
    gc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    pathlib.Path({str(grandchild_pid_file)!r}).write_text(str(gc.pid), encoding="utf-8")
pathlib.Path({str(test_started)!r}).write_text("1", encoding="utf-8")
release = pathlib.Path({str(test_release)!r})
release_parent = str(release.parent)
deadline = time.monotonic() + 30.0
while not release.exists():
    if time.monotonic() >= deadline or not os.path.isdir(release_parent):
        if gc is not None and gc.poll() is None:
            gc.kill()
        raise SystemExit(1)
    time.sleep(0.02)
""",
        )

        # Fake cargo supporting `test` (compile -> runner -> test_bin) and `check`.
        _write_executable(
            handoff_bin_dir / "cargo",
            f"""#!{sys.executable}
import json, os, pathlib, subprocess, sys, time
args = sys.argv[1:]
if args[:1] == ["check"]:
    pathlib.Path({str(check_entered)!r}).write_text("check-ok", encoding="utf-8")
    raise SystemExit(0)
if args[:1] == ["test"]:
    pathlib.Path({str(compile_started)!r}).write_text(
        os.environ.get("AREAL_BUILD_LOCK_RELEASE_FILE", ""), encoding="utf-8"
    )
    release = pathlib.Path({str(compile_done)!r})
    release_parent = str(release.parent)
    deadline = time.monotonic() + 30.0
    while not release.exists():
        if time.monotonic() >= deadline or not os.path.isdir(release_parent):
            raise SystemExit(1)
        time.sleep(0.02)
    if "--no-run" in args or "--doc" in args:
        raise SystemExit(0)
    runner = os.environ.get({host_var!r}, "").split()
    if "--config" in args:
        assert os.environ.get({host_var!r}) in (None, {str(next_runner)!r})
        runner = json.loads(args[args.index("--config") + 1].split("=", 1)[1])
    cmd = [*runner, {str(fake_test_bin)!r}, "--nocapture"]
    raise SystemExit(subprocess.call(cmd))
raise SystemExit(0)
""",
        )

        isolated_cargo_home = self.tmp / "handoff-cargo-home"
        isolated_cargo_home.mkdir()
        base_env = self._base_env(
            PATH=f"{handoff_bin_dir}:/usr/bin:/bin",
            CARGO_HOME=str(isolated_cargo_home),
            AREAL_BUILD_SLOTS="1",
            **{host_var: str(next_runner)},
        )

        # 1) Slot stays held during compile, releases as soon as test binary runs, and chains next_runner cleanly.
        test_proc = subprocess.Popen(
            [sys.executable, str(LOCAL_CARGO), "test", "-p", "areal-host", "--lib"],
            env=base_env,
            cwd=str(self.tmp),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(self._cleanup_proc, test_proc)
        self._wait_for_file(compile_started)
        release_file_path = Path(compile_started.read_text(encoding="utf-8").strip())
        self.assertTrue(release_file_path.parent.is_dir())

        # Start a competing `cargo check` while `cargo test` is still compiling.
        check_proc = subprocess.Popen(
            [sys.executable, str(LOCAL_CARGO), "check", "-p", "areal-core"],
            env=base_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(self._cleanup_proc, check_proc)
        time.sleep(0.2)
        self.assertIsNone(check_proc.poll(), "cargo check must wait while cargo test is compiling")
        self.assertFalse(check_entered.exists())

        # Finish compilation -> cargo invokes runner -> slot releases while test binary is still running!
        compile_done.write_text("1", encoding="utf-8")
        self._wait_for_file(test_started)

        # Competing cargo check must now finish promptly while fake_test_bin is still running!
        _, check_err = check_proc.communicate(timeout=5)
        self.assertEqual(check_proc.returncode, 0, check_err)
        self.assertTrue(check_entered.exists())
        self.assertIsNone(
            test_proc.poll(), "test binary should still be running after slot release"
        )

        # Verify downstream runner chained cleanly with restored runner env and stripped internal vars.
        rec = json.loads(runner_record.read_text(encoding="utf-8"))
        self.assertEqual(rec["argv"], [str(fake_test_bin), "--nocapture"])
        self.assertEqual(rec["runner_env"], str(next_runner))
        self.assertFalse(rec["has_release_file"])
        self.assertFalse(rec["has_release_token"])
        self.assertFalse(rec["has_lock_held"])
        self.assertFalse(rec["has_lock_pgid"])

        # Let test finish and verify handoff temp dir is cleaned up.
        test_release.write_text("1", encoding="utf-8")
        _, test_err = test_proc.communicate(timeout=5)
        self.assertEqual(test_proc.returncode, 0, test_err)
        self.assertFalse(release_file_path.parent.exists())

        # 2) Timeout & process-group teardown remain active AFTER early compile-slot release.
        for p in (compile_started, test_started, test_release, check_entered, grandchild_pid_file):
            p.unlink(missing_ok=True)
        # compile_done already exists so compile finishes immediately and enters test phase.
        timeout_env = {
            **base_env,
            "AREAL_BUILD_LOCK_TIMEOUT_SECS": "0.9",
            "AREAL_BUILD_LOCK_GRACE_SECS": "0.2",
            "TEST_SPAWN_GRANDCHILD": "1",
        }
        hung_test = subprocess.Popen(
            [sys.executable, str(LOCAL_CARGO), "test", "-p", "areal-host", "--lib"],
            env=timeout_env,
            cwd=str(self.tmp),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(self._cleanup_proc, hung_test)
        self._wait_for_file(test_started)
        self._wait_for_file(grandchild_pid_file)
        gc_pid = int(grandchild_pid_file.read_text(encoding="utf-8").strip())

        # While hung_test is still executing (before timeout), another cargo check succeeds immediately!
        quick_check = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "check"],
            env=base_env,
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(quick_check.returncode, 0, quick_check.stderr)
        self.assertTrue(check_entered.exists())

        # hung_test must still be terminated by timeout (exit 124) along with its grandchild!
        _, hung_err = hung_test.communicate(timeout=5)
        self.assertEqual(hung_test.returncode, mod.TIMEOUT_EXIT_CODE, hung_err)
        self.assertIn("timed out", hung_err)
        self.assertFalse(mod._pid_alive(gc_pid), f"grandchild pid {gc_pid} survived timeout")

        # 3) Signal (SIGTERM) tears down test process group after early release even without a next runner.
        for p in (compile_started, test_started, test_release, grandchild_pid_file):
            p.unlink(missing_ok=True)
        no_next_runner_env = {
            **base_env,
            "AREAL_BUILD_LOCK_GRACE_SECS": "0.2",
            "TEST_SPAWN_GRANDCHILD": "1",
        }
        no_next_runner_env.pop(host_var, None)
        sig_test = subprocess.Popen(
            [sys.executable, str(LOCAL_CARGO), "test", "-p", "areal-host", "--lib"],
            env=no_next_runner_env,
            cwd=str(self.tmp),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(self._cleanup_proc, sig_test)
        self._wait_for_file(test_started)
        self._wait_for_file(grandchild_pid_file)
        sig_gc_pid = int(grandchild_pid_file.read_text(encoding="utf-8").strip())
        # Verify slot is released before SIGTERM arrives.
        check_entered.unlink(missing_ok=True)
        sig_check = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "check"],
            env=no_next_runner_env,
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(sig_check.returncode, 0, sig_check.stderr)
        self.assertTrue(check_entered.exists())
        os.kill(sig_test.pid, signal.SIGTERM)
        _, sig_err = sig_test.communicate(timeout=5)
        self.assertEqual(sig_test.returncode, 128 + signal.SIGTERM, sig_err)
        self.assertIn("SIGTERM", sig_err)
        self.assertFalse(
            mod._pid_alive(sig_gc_pid), f"grandchild pid {sig_gc_pid} survived SIGTERM"
        )

        # 4) --no-run, --doc, and default mixed `cargo test` must NOT enable handoff.
        test_release.write_text("1", encoding="utf-8")
        for extra_args in (["--no-run"], ["--doc"], []):
            with self.subTest(extra_args=extra_args):
                compile_started.unlink(missing_ok=True)
                res_guarded = subprocess.run(
                    [sys.executable, str(LOCAL_CARGO), "test", *extra_args],
                    env=base_env,
                    cwd=str(self.tmp),
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                self.assertEqual(res_guarded.returncode, 0, res_guarded.stderr)
                self.assertEqual(compile_started.read_text(encoding="utf-8"), "")

    def _real_cargo_env(self, cargo_home: Path, **extra: str) -> dict[str, str]:
        path_val = os.environ.get("PATH", "/usr/bin:/bin")
        # huacnlee/cargo fork ignores isolated target overrides and can SIGKILL ad-hoc binaries
        # under redirected CARGO_HOME on macOS arm64; prefer stock toolchain Cargo when present.
        try:
            ver = subprocess.run(
                ["cargo", "--version"],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            if "huacnlee" in (ver.stdout + ver.stderr):
                stock = subprocess.run(
                    ["rustup", "which", "cargo"],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                if stock.returncode == 0 and stock.stdout.strip():
                    stock_dir = str(Path(stock.stdout.strip()).parent)
                    path_val = f"{stock_dir}{os.pathsep}{path_val}"
        except OSError:
            pass
        env = {
            "PATH": path_val,
            "HOME": os.environ.get("HOME", str(self.tmp)),
            "CARGO_HOME": str(cargo_home),
            "AREAL_DISABLE_SCCACHE": "1",
            "AREAL_BUILD_LOCK_PREFIX": self.lock_prefix,
            "AREAL_BUILD_SLOTS": "1",
            "CI": "",
            "GITHUB_ACTIONS": "",
        }
        for key in ("RUSTUP_HOME", "TMPDIR", "SDKROOT", "DEVELOPER_DIR", "CC", "CXX"):
            if key in os.environ:
                env[key] = os.environ[key]
        env.update(extra)
        return env

    def test_p1_1_ticket_minting_concurrent_status_interleaving_never_unlocks(self):
        """P1-1: 并发 --status 探测无法抢锁未发布票据，等待者绝不降级无锁进入。"""
        slot0_path = f"{self.lock_prefix}.0"
        slot0_fd = os.open(slot0_path, os.O_CREAT | os.O_RDWR, 0o600)
        self.addCleanup(os.close, slot0_fd)
        fcntl.flock(slot0_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.addCleanup(lambda: fcntl.flock(slot0_fd, fcntl.LOCK_UN))

        paused_marker = self.tmp / "p1-1-paused"
        resume_marker = self.tmp / "p1-1-resume"
        entered_marker = self.tmp / "p1-1-entered"
        tickets_dir = Path(f"{self.lock_prefix}.tickets")

        # 与盲审复现一致：用 sys.settrace 在 _mint_fifo_ticket 调用 flock 前暂停，
        # 期间并发运行真实 --status --json，确认其无法看到或抢锁临时票据。
        entered_code = (
            f"import pathlib; pathlib.Path({str(entered_marker)!r})"
            ".write_text('entered', encoding='utf-8')"
        )
        traced_driver = self.tmp / "p1_1_traced_waiter.py"
        traced_driver.write_text(
            f"""import importlib.util, linecache, os, pathlib, sys, time

spec = importlib.util.spec_from_file_location("local_cargo_traced", {str(LOCAL_CARGO)!r})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

paused = pathlib.Path({str(paused_marker)!r})
resume = pathlib.Path({str(resume_marker)!r})
resume_parent = str(resume.parent)
did_pause = False

def tracer(frame, event, arg):
    global did_pause
    if (
        not did_pause
        and event == "line"
        and frame.f_code.co_name == "_mint_fifo_ticket"
    ):
        src = linecache.getline(frame.f_code.co_filename, frame.f_lineno)
        if "fcntl.flock(ticket_fd" in src:
            did_pause = True
            paused.write_text(str(frame.f_lineno), encoding="utf-8")
            deadline = time.monotonic() + 30.0
            while not resume.exists():
                if time.monotonic() >= deadline or not os.path.isdir(resume_parent):
                    raise SystemExit(1)
                time.sleep(0.01)
    return tracer

sys.settrace(tracer)
try:
    rc = mod.main([
        "--lock-exec",
        "--",
        sys.executable,
        "-c",
        {entered_code!r},
    ])
finally:
    sys.settrace(None)
raise SystemExit(rc)
""",
            encoding="utf-8",
        )

        waiter = subprocess.Popen(
            [sys.executable, str(traced_driver)],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(self._cleanup_proc, waiter)
        self._wait_for_file(paused_marker, timeout_s=5.0)

        # 票据已创建但尚未 flock/rename：目录内只有扫描器忽略的临时文件，--status 不可见也不抢锁。
        self.assertEqual(list(tickets_dir.glob("*.ticket")), [])
        self.assertTrue(list(tickets_dir.glob(".tmp-*.ticket.part")))

        status_before = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "--status", "--json"],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(status_before.returncode, 0, status_before.stderr)
        payload_before = json.loads(status_before.stdout)
        self.assertEqual(payload_before["active_count"], 1)
        self.assertEqual(payload_before["queued_waiters"], 0)

        # 恢复等待者，但仍持有 slot 0：必须完成 flock + 原子发布，绝不降级无锁进入。
        resume_marker.write_text("go", encoding="utf-8")
        self._wait_for_ticket_count(tickets_dir, 1, timeout_s=5.0)
        time.sleep(0.15)
        self.assertIsNone(waiter.poll(), "waiter must remain blocked while slot 0 is held")
        self.assertFalse(entered_marker.exists())

        status_after = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "--status", "--json"],
            env=self._base_env(AREAL_BUILD_SLOTS="1"),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(status_after.returncode, 0, status_after.stderr)
        payload_after = json.loads(status_after.stdout)
        self.assertEqual(payload_after["active_count"], 1)
        self.assertEqual(payload_after["queued_waiters"], 1)

        # 释放 slot 0 后等待者正常进入并完成，且无 build semaphore unavailable 降级告警。
        fcntl.flock(slot0_fd, fcntl.LOCK_UN)
        _, stderr = waiter.communicate(timeout=5)
        self.assertEqual(waiter.returncode, 0, stderr)
        self.assertTrue(entered_marker.exists())
        self.assertNotIn("build semaphore unavailable", stderr)
        self.assertNotIn("continuing unlocked", stderr)

    def test_p1_2_real_cargo_toml_and_cli_config_runner_not_shadowed(self):
        """P1-2: 真实离线 Cargo 的 .cargo/config.toml、$CARGO_HOME/config.toml 与 --config runner 绝不被静默覆盖。"""
        mod = _load_local_cargo()
        host_target = mod._default_host_cargo_target()
        host_var = mod._cargo_runner_env_var(host_target)
        self.assertIsNotNone(host_target)
        self.assertIsNotNone(host_var)

        proj = self.tmp / "p1-2-toml-runner"
        (proj / "src").mkdir(parents=True)
        (proj / "Cargo.toml").write_text(
            '[package]\nname = "toml-probe"\nversion = "0.1.0"\nedition = "2021"\n',
            encoding="utf-8",
        )
        (proj / "src" / "lib.rs").write_text(
            "#[test]\nfn passes() { assert_eq!(2 + 2, 4); }\n",
            encoding="utf-8",
        )

        mandatory_runner = _write_executable(
            self.tmp / "mandatory-runner.sh",
            '#!/bin/sh\necho "mandatory-runner-used" >&2\nexit 42\n',
        )
        cargo_home = self.tmp / "p1-2-cargo-home"
        cargo_home.mkdir()
        env = self._real_cargo_env(cargo_home)

        # 1) 项目 .cargo/config.toml 的 [target.<host_triple>].runner 必须生效并退出 42。
        proj_cfg = proj / ".cargo" / "config.toml"
        proj_cfg.parent.mkdir(parents=True)
        proj_cfg.write_text(
            f'[target.{host_target}]\nrunner = "{mandatory_runner}"\n',
            encoding="utf-8",
        )
        res_proj = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "test", "--offline", "--lib"],
            env=env,
            cwd=str(proj),
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(res_proj.returncode, 42, res_proj.stdout + res_proj.stderr)
        self.assertIn("mandatory-runner-used", res_proj.stderr)

        # An env runner must still override a string in TOML without an array/string merge error.
        proj_cfg.write_text(f'[target.{host_target}]\nrunner = "/bin/false"\n', encoding="utf-8")
        res_env = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "test", "--offline", "--lib"],
            env={**env, host_var: str(mandatory_runner)},
            cwd=proj,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(res_env.returncode, 42, res_env.stdout + res_env.stderr)
        self.assertIn("mandatory-runner-used", res_env.stderr)

        # Cargo resolves includes relative to the including file, including --config files.
        proj_cfg.with_name("shared.toml").write_text(
            f'[target.{host_target}]\nrunner = "{mandatory_runner}"\n', encoding="utf-8"
        )
        proj_cfg.write_text('include = ["shared.toml"]\n', encoding="utf-8")
        for via_cli in (False, True):
            with self.subTest(include_via_cli=via_cli):
                args = [sys.executable, str(LOCAL_CARGO), "test", "--offline", "--lib"]
                if via_cli:
                    proj_cfg = proj_cfg.rename(proj_cfg.with_name("extra.toml"))
                    args.extend(["--config", str(proj_cfg)])
                included = subprocess.run(
                    args, env=env, cwd=proj, capture_output=True, text=True, timeout=60
                )
                self.assertEqual(included.returncode, 42, included.stdout + included.stderr)
                self.assertIn("mandatory-runner-used", included.stderr)

        # 2) $CARGO_HOME/config.toml 的 [target.'cfg(all())'].runner 同样必须生效。
        proj_cfg.unlink()
        (cargo_home / "config.toml").write_text(
            f"[target.'cfg(all())']\nrunner = [\"{mandatory_runner}\"]\n",
            encoding="utf-8",
        )
        res_home = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "test", "--offline", "--lib"],
            env=env,
            cwd=str(proj),
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(res_home.returncode, 42, res_home.stdout + res_home.stderr)
        self.assertIn("mandatory-runner-used", res_home.stderr)

        # 3) --config runner 优先级高于环境变量 runner，即便 env 已设 runner 也必须生效并退出 42。
        (cargo_home / "config.toml").unlink()
        passthrough_runner = _write_executable(
            self.tmp / "passthrough-runner.sh",
            '#!/bin/sh\nexec "$@"\n',
        )
        res_cli = subprocess.run(
            [
                sys.executable,
                str(LOCAL_CARGO),
                "test",
                "--offline",
                "--lib",
                "--config",
                f'target.{host_target}.runner="{mandatory_runner}"',
            ],
            env={**env, host_var: str(passthrough_runner)},
            cwd=str(proj),
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(res_cli.returncode, 42, res_cli.stdout + res_cli.stderr)
        self.assertIn("mandatory-runner-used", res_cli.stderr)

        for invalid in ("", "   "):
            with self.subTest(empty_runner=invalid):
                res = subprocess.run(
                    [sys.executable, str(LOCAL_CARGO), "test", "--offline", "--lib"],
                    env={**env, host_var: invalid},
                    cwd=proj,
                    capture_output=True,
                    text=True,
                    timeout=60,
                )
                self.assertEqual(res.returncode, 101, res.stdout + res.stderr)
                self.assertIn("runner", res.stderr)

    def test_p1_3_real_cargo_relative_runner_anchored_to_caller_cwd_in_workspace_member(self):
        """P1-3: workspace 根的相对路径 ./runner 在 -p member --lib 下锚定调用目录执行并原样恢复环境变量。"""
        mod = _load_local_cargo()
        host_target = mod._default_host_cargo_target()
        host_var = mod._cargo_runner_env_var(host_target)
        self.assertIsNotNone(host_target)
        self.assertIsNotNone(host_var)

        ws = self.tmp / "p1-3 ws with space"
        member = ws / "member"
        (member / "src").mkdir(parents=True)
        (ws / "Cargo.toml").write_text(
            '[workspace]\nmembers = ["member"]\nresolver = "2"\n',
            encoding="utf-8",
        )
        (member / "Cargo.toml").write_text(
            '[package]\nname = "member"\nversion = "0.1.0"\nedition = "2021"\n',
            encoding="utf-8",
        )
        test_ran_marker = self.tmp / "p1-3-test-ran"
        (member / "src" / "lib.rs").write_text(
            f"""#[test]
fn member_unit_test() {{
    let runner_env = std::env::var({json.dumps(host_var)}).unwrap_or_default();
    assert_eq!(runner_env, "./runner --marker-arg");
    assert!(std::env::var("AREAL_BUILD_LOCK_RELEASE_FILE").is_err());
    assert!(std::env::var("AREAL_BUILD_LOCK_CARGO_PID").is_err());
    std::fs::write({json.dumps(str(test_ran_marker))}, runner_env).unwrap();
}}
""",
            encoding="utf-8",
        )

        runner_log = self.tmp / "p1-3-runner.log"
        # 根 runner：检查收到的参数与原始环境变量，记录标记后 exec 测试二进制。
        _write_executable(
            ws / "runner",
            f"""#!/bin/sh
set -eu
flag="$1"
shift
printf 'from-root-runner flag=%s env=%s\\n' "$flag" "${{{host_var}:-}}" >> {str(runner_log)!r}
exec "$@"
""",
        )
        # 诱饵 member/runner：若错误按 member cwd 解析会静默退出 0 跳过单测。
        _write_executable(
            member / "runner",
            f"""#!/bin/sh
printf 'from-member-runner\\n' >> {str(runner_log)!r}
exit 0
""",
        )

        cargo_home = self.tmp / "p1-3-cargo-home"
        cargo_home.mkdir()
        env = self._real_cargo_env(cargo_home, **{host_var: "./runner --marker-arg"})
        res = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "test", "--offline", "-p", "member", "--lib"],
            env=env,
            cwd=str(ws),
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertTrue(test_ran_marker.exists(), "member unit test must actually execute")
        self.assertEqual(test_ran_marker.read_text(encoding="utf-8"), "./runner --marker-arg")
        log_text = runner_log.read_text(encoding="utf-8")
        self.assertIn("from-root-runner flag=--marker-arg env=./runner --marker-arg", log_text)
        self.assertNotIn("from-member-runner", log_text)

    def test_p1_4_real_cargo_nested_build_rs_never_releases_outer_slot(self):
        """P1-4: build.rs 经 local-cargo.py 或直接经 $CARGO 跑嵌套 cargo test 均不得提前释放外层编译槽。"""
        ws = self.tmp / "p1-4-nested-build"
        tool = ws / "tool"
        (ws / "src").mkdir(parents=True)
        (tool / "src").mkdir(parents=True)

        (tool / "Cargo.toml").write_text(
            '[package]\nname = "tool"\nversion = "0.1.0"\nedition = "2021"\n',
            encoding="utf-8",
        )
        (tool / "src" / "lib.rs").write_text(
            "#[test]\nfn inner_ok() { assert_eq!(1 + 1, 2); }\n",
            encoding="utf-8",
        )

        probe_out = self.tmp / "p1-4-build-rs-status.json"
        outer_test_status = self.tmp / "p1-4-outer-test-status.json"
        (ws / "Cargo.toml").write_text(
            '[package]\nname = "outer"\nversion = "0.1.0"\nedition = "2021"\n',
            encoding="utf-8",
        )
        (ws / "build.rs").write_text(
            f"""use std::process::Command;
use std::thread;
use std::time::Duration;

fn main() {{
    println!("cargo:rerun-if-env-changed=P1_4_MODE");
    let mode = std::env::var("P1_4_MODE").unwrap();
    println!("cargo:rerun-if-env-changed=P1_4_RUNNER");
    let runner = std::env::var("P1_4_RUNNER").unwrap();
    let mut inner = if mode == "reentrant" {{
        let mut cmd = Command::new({json.dumps(sys.executable)});
        cmd.arg({json.dumps(str(LOCAL_CARGO))});
        cmd
    }} else {{
        Command::new(std::env::var("CARGO").expect("CARGO env"))
    }};
    if runner != "none" {{
        inner.current_dir("tool");
    }}
    let status = inner.args([
        "test", "--offline", "--lib",
        "--manifest-path", {json.dumps(str(tool / "Cargo.toml"))},
        "--target-dir", &format!("{{}}/target-{{mode}}", {json.dumps(str(tool))}),
    ]).status().expect("spawn inner cargo");
    let expected = if runner == "none" {{ 0 }} else {{ 42 }};
    assert_eq!(status.code(), Some(expected), "inner cargo mode={{mode}} runner={{runner}}");
    thread::sleep(Duration::from_millis(200));
    let out = Command::new({json.dumps(sys.executable)})
        .args([{json.dumps(str(LOCAL_CARGO))}, "--status", "--json"])
        .output()
        .expect("run status");
    assert!(out.status.success());
    std::fs::write({json.dumps(str(probe_out))}, &out.stdout).unwrap();
}}
""",
            encoding="utf-8",
        )
        (ws / "src" / "lib.rs").write_text(
            f"""#[test]
fn outer_test_observes_slot_released() {{
    std::thread::sleep(std::time::Duration::from_millis(200));
    let out = std::process::Command::new({json.dumps(sys.executable)})
        .args([{json.dumps(str(LOCAL_CARGO))}, "--status", "--json"])
        .output()
        .expect("run status");
    assert!(out.status.success());
    std::fs::write({json.dumps(str(outer_test_status))}, &out.stdout).unwrap();
}}
""",
            encoding="utf-8",
        )

        cargo_home = self.tmp / "p1-4-cargo-home"
        cargo_home.mkdir()

        mod = _load_local_cargo()
        host = mod._default_host_cargo_target()
        host_var = mod._cargo_runner_env_var(host)
        runner_log = self.tmp / "nested-runners.log"
        _write_executable(ws / "runner", f'#!/bin/sh\necho root >> "{runner_log}"\nexec "$@"\n')
        _write_executable(tool / "runner", f'#!/bin/sh\necho tool >> "{runner_log}"\nexit 42\n')
        tool_cfg = tool / ".cargo" / "config.toml"
        tool_cfg.parent.mkdir()
        for mode in ("reentrant", "direct"):
            for runner in ("none", "relative", "config"):
                with self.subTest(mode=mode, runner=runner):
                    probe_out.unlink(missing_ok=True)
                    outer_test_status.unlink(missing_ok=True)
                    runner_log.unlink(missing_ok=True)
                    tool_cfg.unlink(missing_ok=True)
                    env = self._real_cargo_env(cargo_home, P1_4_MODE=mode, P1_4_RUNNER=runner)
                    if runner == "relative":
                        env[host_var] = "./runner"
                    elif runner == "config":
                        tool_cfg.write_text(
                            f'[target.{host}]\nrunner = "{tool / "runner"}"\n', encoding="utf-8"
                        )
                    res = subprocess.run(
                        [sys.executable, str(LOCAL_CARGO), "test", "--offline", "--lib"],
                        env=env,
                        cwd=str(ws),
                        capture_output=True,
                        text=True,
                        timeout=90,
                        check=False,
                    )
                    self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                    build_status = json.loads(probe_out.read_text(encoding="utf-8"))
                    self.assertEqual(
                        build_status["active_count"],
                        1,
                        f"outer compile slot was prematurely released inside build.rs ({mode})",
                    )
                    # 外层测试二进制真正启动后，编译槽仍应正常提前释放。
                    test_status = json.loads(outer_test_status.read_text(encoding="utf-8"))
                    self.assertEqual(
                        test_status["active_count"],
                        0,
                        f"outer compile slot did not release for outer test binary ({mode})",
                    )
                    if runner != "none":
                        self.assertEqual(
                            runner_log.read_text(encoding="utf-8").splitlines(),
                            ["tool", "root"] if runner == "relative" else ["tool"],
                        )

    def test_p1_5_real_cargo_mixed_doctest_holds_slot_while_explicit_lib_releases(self):
        """P1-5: 默认混合 cargo test / -p probe / --doc 在 rustdoc --test 编译期间保持持槽；显式 --lib 正常提前放槽。"""
        proj = self.tmp / "p1-5-doctest-probe"
        (proj / "src").mkdir(parents=True)
        (proj / "Cargo.toml").write_text(
            '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n',
            encoding="utf-8",
        )
        unit_status_file = self.tmp / "p1-5-unit-status.json"
        (proj / "src" / "lib.rs").write_text(
            f"""/// Adds two integers.
///
/// ```
/// assert_eq!(probe::add(1, 2), 3);
/// ```
pub fn add(a: i32, b: i32) -> i32 {{
    a + b
}}

#[test]
fn unit_passes() {{
    assert_eq!(add(2, 3), 5);
    std::thread::sleep(std::time::Duration::from_millis(200));
    let out = std::process::Command::new({json.dumps(sys.executable)})
        .args([{json.dumps(str(LOCAL_CARGO))}, "--status", "--json"])
        .output()
        .expect("run status");
    assert!(out.status.success());
    std::fs::write({json.dumps(str(unit_status_file))}, &out.stdout).unwrap();
}}
""",
            encoding="utf-8",
        )

        rustdoc_status_file = self.tmp / "p1-5-rustdoc-status.json"
        rustdoc_probe = _write_executable(
            self.tmp / "probe-rustdoc.py",
            f"""#!{sys.executable}
import os, pathlib, shutil, subprocess, sys, time
if "--test" in sys.argv[1:]:
    time.sleep(0.2)
    out = subprocess.check_output([{sys.executable!r}, {str(LOCAL_CARGO)!r}, "--status", "--json"])
    pathlib.Path({str(rustdoc_status_file)!r}).write_bytes(out)
real_rustdoc = shutil.which("rustdoc")
assert real_rustdoc, "rustdoc not found on PATH"
os.execv(real_rustdoc, [real_rustdoc, *sys.argv[1:]])
""",
        )

        cargo_home = self.tmp / "p1-5-cargo-home"
        cargo_home.mkdir()
        env = self._real_cargo_env(cargo_home, RUSTDOC=str(rustdoc_probe))

        for cargo_args in (
            ["test", "--offline"],
            ["test", "--offline", "-p", "probe"],
            ["test", "--offline", "-p", "probe", "--doc"],
        ):
            with self.subTest(cargo_args=cargo_args):
                rustdoc_status_file.unlink(missing_ok=True)
                res = subprocess.run(
                    [sys.executable, str(LOCAL_CARGO), *cargo_args],
                    env=env,
                    cwd=str(proj),
                    capture_output=True,
                    text=True,
                    timeout=90,
                    check=False,
                )
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertTrue(
                    rustdoc_status_file.exists(), f"rustdoc --test did not run for {cargo_args}"
                )
                status = json.loads(rustdoc_status_file.read_text(encoding="utf-8"))
                self.assertEqual(
                    status["active_count"],
                    1,
                    f"rustdoc --test compiled unlocked for {cargo_args}",
                )

        # 显式 --lib 不会触发 doctest，单测执行时编译槽已提前释放。
        rustdoc_status_file.unlink(missing_ok=True)
        unit_status_file.unlink(missing_ok=True)
        res_lib = subprocess.run(
            [sys.executable, str(LOCAL_CARGO), "test", "--offline", "-p", "probe", "--lib"],
            env=env,
            cwd=str(proj),
            capture_output=True,
            text=True,
            timeout=90,
            check=False,
        )
        self.assertEqual(res_lib.returncode, 0, res_lib.stdout + res_lib.stderr)
        self.assertFalse(rustdoc_status_file.exists(), "--lib must not run rustdoc --test")
        lib_status = json.loads(unit_status_file.read_text(encoding="utf-8"))
        self.assertEqual(lib_status["active_count"], 0)


if __name__ == "__main__":
    unittest.main()
