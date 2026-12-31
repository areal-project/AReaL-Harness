"""macos-async-sweep.py unit tests covering precheck, disposable worktree cleanup, and O(log N) auto-bisect."""

from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
SWEEP_SCRIPT = ROOT / "scripts/macos-async-sweep.py"


def _load_sweep_module():
    spec = importlib.util.spec_from_file_location("areal_macos_async_sweep", SWEEP_SCRIPT)
    if spec is None or spec.loader is None:
        raise RuntimeError("failed to load scripts/macos-async-sweep.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class MacOSAsyncSweepTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="areal-macos-sweep-test-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = self.tmp / "repo"
        self.repo.mkdir()
        self.state_file = self.tmp / "cache/state.json"
        self.worktree_parent = self.tmp / "worktrees"
        self._init_repo()

    def _isolated_env(self) -> dict[str, str]:
        return {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull}

    def _git(self, *args: str) -> str:
        res = subprocess.run(
            ["git", *args],
            cwd=self.repo,
            env=self._isolated_env(),
            capture_output=True,
            text=True,
            check=True,
        )
        return res.stdout.strip()

    def _init_repo(self) -> None:
        self._git("init", "-b", "main")
        self._git("config", "user.name", "Sweep Bot")
        self._git("config", "user.email", "sweep@example.com")

    def _commit_file(self, filename: str, content: str, message: str) -> str:
        target = self.repo / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        self._git("add", filename)
        self._git("commit", "-m", message)
        return self._git("rev-parse", "HEAD")

    def _set_origin_main(self, sha: str) -> None:
        self._git("update-ref", "refs/remotes/origin/main", sha)

    def _worktree_count(self) -> int:
        out = self._git("worktree", "list", "--porcelain")
        return sum(1 for line in out.splitlines() if line.startswith("worktree "))

    def _run_cli(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SWEEP_SCRIPT), *args],
            env=self._isolated_env(),
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )

    def test_precheck_ready_up_to_date_and_high_load_fast_exit(self):
        mod = _load_sweep_module()
        c0 = self._commit_file("status.txt", "ok\n", "c0: initial green")
        self._set_origin_main(c0)

        # 1) No prior state + load within budget -> READY (exit 0) and fast (<0.5s).
        started = time.monotonic()
        res = self._run_cli(
            "--precheck",
            "--repo-root",
            str(self.repo),
            "--target-ref",
            "origin/main",
            "--state-file",
            str(self.state_file),
            "--max-load",
            "9999.0",
        )
        elapsed = time.monotonic() - started
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertLess(elapsed, 0.5)
        payload = json.loads(res.stdout)
        self.assertEqual(payload["status"], "READY")
        self.assertEqual(payload["target_sha"], c0)
        self.assertIsNone(payload["last_green_sha"])

        # 2) High load -> DEFERRED_HIGH_LOAD (non-zero).
        code_high, data_high = mod.run_precheck(
            repo_root=self.repo,
            target_ref="origin/main",
            state_path=self.state_file,
            max_load=18.0,
            load_1m=24.5,
        )
        self.assertEqual(code_high, mod.EXIT_DEFERRED_HIGH_LOAD)
        self.assertEqual(data_high["status"], "DEFERRED_HIGH_LOAD")
        self.assertEqual(data_high["load_1m"], 24.5)

        # Also exercise CLI path with negative --max-load so load_1m > max_load deterministically.
        res_high = self._run_cli(
            "--precheck",
            "--repo-root",
            str(self.repo),
            "--target-ref",
            "origin/main",
            "--state-file",
            str(self.state_file),
            "--max-load",
            "-1.0",
        )
        self.assertEqual(res_high.returncode, mod.EXIT_DEFERRED_HIGH_LOAD)
        self.assertEqual(json.loads(res_high.stdout)["status"], "DEFERRED_HIGH_LOAD")

        # 3) Matching last_green_sha -> UP_TO_DATE (non-zero).
        mod.save_state_atomic(self.state_file, {"version": 1, "last_green_sha": c0})
        res_same = self._run_cli(
            "--precheck",
            "--repo-root",
            str(self.repo),
            "--target-ref",
            "origin/main",
            "--state-file",
            str(self.state_file),
            "--max-load",
            "9999.0",
        )
        self.assertEqual(res_same.returncode, mod.EXIT_UP_TO_DATE)
        self.assertEqual(json.loads(res_same.stdout)["status"], "UP_TO_DATE")

    def test_run_pass_updates_state_atomically_and_cleans_worktree(self):
        c0 = self._commit_file("health.txt", "green\n", "c0: healthy commit")
        self._set_origin_main(c0)

        res = self._run_cli(
            "--run",
            "--repo-root",
            str(self.repo),
            "--target-ref",
            "origin/main",
            "--state-file",
            str(self.state_file),
            "--worktree-parent",
            str(self.worktree_parent),
            "--probe-cmd",
            'grep -q "^green$" health.txt',
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "PASS")
        self.assertEqual(data["target_sha"], c0)
        self.assertEqual(data["last_green_sha"], c0)
        self.assertEqual(data["steps"], 0)
        self.assertEqual(len(data["tested_commits"]), 1)

        saved = json.loads(self.state_file.read_text(encoding="utf-8"))
        self.assertEqual(saved["last_green_sha"], c0)
        self.assertEqual(self._worktree_count(), 1)
        self.assertEqual(list(self.worktree_parent.iterdir()), [])

    def test_run_fail_auto_bisects_exact_culprit_in_log_n_steps_and_cleans_worktree(self):
        # Commit 0 is the prior green baseline; commits 1..16 advance main, with #6 breaking the probe.
        commits: list[str] = []
        c0 = self._commit_file("health.txt", "green\n", "c0: baseline green")
        commits.append(c0)
        for idx in range(1, 17):
            is_bad = idx >= 6
            content = f"broken-{idx}\n" if is_bad else f"green-{idx}\n"
            sha = self._commit_file(
                "health.txt",
                content,
                f"c{idx}: {'introduce darwin regression' if idx == 6 else 'regular change'}",
            )
            commits.append(sha)

        target_sha = commits[16]
        expected_culprit = commits[6]
        self._set_origin_main(target_sha)

        mod = _load_sweep_module()
        mod.save_state_atomic(self.state_file, {"version": 1, "last_green_sha": c0})

        probe = (
            'if grep -q "^green" health.txt; then exit 0; '
            'else echo "probe-boom: $(cat health.txt)" >&2; exit 1; fi'
        )
        res = self._run_cli(
            "--run",
            "--repo-root",
            str(self.repo),
            "--target-ref",
            "origin/main",
            "--state-file",
            str(self.state_file),
            "--worktree-parent",
            str(self.worktree_parent),
            "--max-bisect-steps",
            "7",
            "--probe-cmd",
            probe,
        )
        self.assertEqual(res.returncode, 1, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "FAIL_BISECTED")
        self.assertTrue(data["bisect_complete"])
        self.assertEqual(data["culprit_sha"], expected_culprit)
        self.assertEqual(data["culprit_subject"], "c6: introduce darwin regression")
        self.assertEqual(data["culprit_author"], "Sweep Bot <sweep@example.com>")
        self.assertIn("probe-boom: broken-6", data["stderr_snippet"])
        self.assertEqual(data["range_commit_count"], 16)
        self.assertLessEqual(data["steps"], 4)
        self.assertEqual(len(data["tested_commits"]), 1 + data["steps"])

        # State must NOT advance on failure, and disposable worktree must be removed.
        saved = json.loads(self.state_file.read_text(encoding="utf-8"))
        self.assertEqual(saved["last_green_sha"], c0)
        self.assertEqual(self._worktree_count(), 1)
        self.assertEqual(list(self.worktree_parent.iterdir()), [])

    def test_run_fail_respects_max_bisect_steps_bound(self):
        c0 = self._commit_file("health.txt", "green-0\n", "c0: baseline")
        commits = [c0]
        for idx in range(1, 17):
            content = f"broken-{idx}\n" if idx >= 5 else f"green-{idx}\n"
            commits.append(self._commit_file("health.txt", content, f"c{idx}: change {idx}"))
        self._set_origin_main(commits[-1])
        mod = _load_sweep_module()
        mod.save_state_atomic(self.state_file, {"version": 1, "last_green_sha": c0})

        res = self._run_cli(
            "--run",
            "--repo-root",
            str(self.repo),
            "--target-ref",
            "origin/main",
            "--state-file",
            str(self.state_file),
            "--worktree-parent",
            str(self.worktree_parent),
            "--max-bisect-steps",
            "2",
            "--probe-cmd",
            'grep -q "^green" health.txt',
        )
        self.assertEqual(res.returncode, 1, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "FAIL_BISECTED")
        self.assertEqual(data["steps"], 2)
        self.assertFalse(data["bisect_complete"])
        self.assertEqual(len(data["candidate_range"]), 2)
        self.assertEqual(self._worktree_count(), 1)
        self.assertEqual(list(self.worktree_parent.iterdir()), [])

    def test_run_fail_single_commit_and_no_baseline_and_timeout_cleanup(self):
        c0 = self._commit_file("health.txt", "green\n", "c0: baseline")
        c1 = self._commit_file("health.txt", "broken\n", "c1: single bad commit")
        self._set_origin_main(c1)

        # 1) No baseline in state -> FAIL_NO_BASELINE.
        res_no_base = self._run_cli(
            "--run",
            "--repo-root",
            str(self.repo),
            "--target-ref",
            "origin/main",
            "--state-file",
            str(self.state_file),
            "--worktree-parent",
            str(self.worktree_parent),
            "--probe-cmd",
            'grep -q "^green$" health.txt',
        )
        self.assertEqual(res_no_base.returncode, 1, res_no_base.stderr)
        self.assertEqual(json.loads(res_no_base.stdout)["status"], "FAIL_NO_BASELINE")
        self.assertEqual(self._worktree_count(), 1)

        # 2) Single commit after baseline -> pinpoints immediately with 0 extra bisect steps.
        mod = _load_sweep_module()
        mod.save_state_atomic(self.state_file, {"version": 1, "last_green_sha": c0})
        res_single = self._run_cli(
            "--run",
            "--repo-root",
            str(self.repo),
            "--target-ref",
            "origin/main",
            "--state-file",
            str(self.state_file),
            "--worktree-parent",
            str(self.worktree_parent),
            "--probe-cmd",
            'grep -q "^green$" health.txt',
        )
        self.assertEqual(res_single.returncode, 1, res_single.stderr)
        single_data = json.loads(res_single.stdout)
        self.assertEqual(single_data["status"], "FAIL_BISECTED")
        self.assertTrue(single_data["bisect_complete"])
        self.assertEqual(single_data["steps"], 0)
        self.assertEqual(single_data["culprit_sha"], c1)
        self.assertEqual(self._worktree_count(), 1)

        # 3) Probe timeout -> reports timed out and still removes disposable worktree.
        res_timeout = self._run_cli(
            "--run",
            "--repo-root",
            str(self.repo),
            "--target-ref",
            "origin/main",
            "--state-file",
            str(self.state_file),
            "--worktree-parent",
            str(self.worktree_parent),
            "--probe-timeout-secs",
            "0.2",
            "--probe-cmd",
            "sleep 5",
        )
        self.assertEqual(res_timeout.returncode, 1, res_timeout.stderr)
        timeout_data = json.loads(res_timeout.stdout)
        self.assertIn("timed out", timeout_data["stderr_snippet"])
        self.assertEqual(self._worktree_count(), 1)
        self.assertEqual(list(self.worktree_parent.iterdir()), [])

    def _cleanup_pid(self, pid: int) -> None:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    def _cleanup_pidfile(self, pidfile: Path) -> None:
        try:
            raw = pidfile.read_text(encoding="utf-8").strip()
        except OSError:
            return
        if raw.isdigit():
            self._cleanup_pid(int(raw))

    def test_run_probe_timeout_kills_descendant_process_group_and_cleans_worktree(self):
        c0 = self._commit_file("health.txt", "green\n", "c0: baseline")
        self._set_origin_main(c0)

        pidfile = self.tmp / "timeout-descendant.pid"
        self.addCleanup(self._cleanup_pidfile, pidfile)

        probe_cmd = f"sleep 30 & echo $! > {shlex.quote(str(pidfile))}; wait"
        res = self._run_cli(
            "--run",
            "--repo-root",
            str(self.repo),
            "--target-ref",
            "origin/main",
            "--state-file",
            str(self.state_file),
            "--worktree-parent",
            str(self.worktree_parent),
            "--probe-timeout-secs",
            "0.2",
            "--probe-cmd",
            probe_cmd,
        )
        self.assertEqual(res.returncode, 1, res.stderr)
        payload = json.loads(res.stdout)
        self.assertIn("timed out", payload["stderr_snippet"])
        self.assertTrue(payload["probes"][0]["timed_out"])

        self.assertTrue(pidfile.exists(), "expected probe to record background child PID")
        child_pid = int(pidfile.read_text(encoding="utf-8").strip())
        with self.assertRaises(ProcessLookupError):
            os.kill(child_pid, 0)

        self.assertEqual(self._worktree_count(), 1)
        self.assertEqual(list(self.worktree_parent.iterdir()), [])

    def test_run_probe_timeout_escalates_to_sigkill_on_sigterm_ignoring_descendant(self):
        c0 = self._commit_file("health.txt", "green\n", "c0: baseline")
        self._set_origin_main(c0)

        pidfile = self.tmp / "sigkill-descendant.pid"
        self.addCleanup(self._cleanup_pidfile, pidfile)

        probe_cmd = f'trap "" TERM; sleep 30 & echo $! > {shlex.quote(str(pidfile))}; wait'
        res = self._run_cli(
            "--run",
            "--repo-root",
            str(self.repo),
            "--target-ref",
            "origin/main",
            "--state-file",
            str(self.state_file),
            "--worktree-parent",
            str(self.worktree_parent),
            "--probe-timeout-secs",
            "0.2",
            "--probe-cmd",
            probe_cmd,
        )
        self.assertEqual(res.returncode, 1, res.stderr)
        payload = json.loads(res.stdout)
        self.assertTrue(payload["probes"][0]["timed_out"])

        self.assertTrue(pidfile.exists(), "expected probe to record background child PID")
        child_pid = int(pidfile.read_text(encoding="utf-8").strip())
        with self.assertRaises(ProcessLookupError):
            os.kill(child_pid, 0)

        self.assertEqual(self._worktree_count(), 1)
        self.assertEqual(list(self.worktree_parent.iterdir()), [])

    def test_run_sigterm_kills_descendants_cleans_worktree_and_exits_143(self):
        c0 = self._commit_file("health.txt", "green\n", "c0: baseline")
        self._set_origin_main(c0)

        pidfile = self.tmp / "sigterm-descendant.pid"
        self.addCleanup(self._cleanup_pidfile, pidfile)

        probe_cmd = f"sleep 30 & echo $! > {shlex.quote(str(pidfile))}; wait"
        proc = subprocess.Popen(
            [
                sys.executable,
                str(SWEEP_SCRIPT),
                "--run",
                "--repo-root",
                str(self.repo),
                "--target-ref",
                "origin/main",
                "--state-file",
                str(self.state_file),
                "--worktree-parent",
                str(self.worktree_parent),
                "--probe-timeout-secs",
                "30",
                "--probe-cmd",
                probe_cmd,
            ],
            env=self._isolated_env(),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        def _cleanup_proc() -> None:
            if proc.poll() is None:
                proc.kill()
                proc.wait()

        self.addCleanup(_cleanup_proc)

        deadline = time.monotonic() + 5.0
        child_pid: int | None = None
        while time.monotonic() < deadline:
            if pidfile.exists():
                raw = pidfile.read_text(encoding="utf-8")
                if raw.endswith("\n") and raw.strip().isdigit():
                    child_pid = int(raw.strip())
                    break
            time.sleep(0.02)

        self.assertIsNotNone(child_pid, "probe did not write child PID before SIGTERM")
        assert child_pid is not None
        self.addCleanup(self._cleanup_pid, child_pid)
        os.kill(child_pid, 0)
        self.assertTrue(list(self.worktree_parent.iterdir()))

        proc.send_signal(signal.SIGTERM)
        _, stderr = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 128 + signal.SIGTERM, stderr)

        with self.assertRaises(ProcessLookupError):
            os.kill(child_pid, 0)

        self.assertEqual(self._worktree_count(), 1)
        self.assertEqual(list(self.worktree_parent.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
