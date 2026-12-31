"""Unit and live temp-git-repo tests for scripts/mq-bisect-helper.py."""

from __future__ import annotations

import importlib.util
import json
import math
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/mq-bisect-helper.py"
SPEC = importlib.util.spec_from_file_location("mq_bisect_helper", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
helper = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = helper
SPEC.loader.exec_module(helper)


class MqClassifyTests(unittest.TestCase):
    def test_classify_solo_core_paths(self):
        solo_samples = [
            ("core/host/src/lib.rs", "touches-core"),
            ("runtime/python/runner.py", "touches-runtime"),
            ("schemas/areal-host-protocol-v1.json", "touches-schemas"),
            (".github/workflows/ci.yml", "touches-github-workflows"),
            (".githooks/pre-push", "touches-githooks"),
            ("scripts/macos-signing-paths.mjs", "touches-packaging-or-signing"),
            ("scripts/package-nsh-local.mjs", "touches-packaging-or-signing"),
            ("scripts/assemble-nsh-release.mjs", "touches-packaging-or-signing"),
            ("clients/nsh/scripts/sign-release.sh", "touches-packaging-or-signing"),
            ("app/Release.entitlements", "touches-packaging-or-signing"),
            ("Cargo.lock", "touches-shared-toolchain"),
            ("unknown-top-level/custom.bin", "unclassified-path-fail-closed"),
            ("../escape/file.txt", "unsafe-or-traversal-path-fail-closed"),
        ]
        for path, expected_reason in solo_samples:
            with self.subTest(path=path):
                res = helper.classify_paths([path])
                self.assertEqual(res["policy"], "solo-core")
                self.assertEqual(res["recommendedBatchSize"], 1)
                self.assertEqual(res["maxBatchSize"], 1)
                self.assertEqual(res["soloCoreMatches"][0]["reason"], expected_reason)

    def test_classify_batch_fast_paths(self):
        fast_files = [
            "clients/nsh/features/bookmarks/Panel.tsx",
            "clients/nsh/src/components/Header.tsx",
            "clients/gui/packages/workbench/src/Tab.tsx",
            "packages/ui-tokens/tokens.json",
            "tests/e2e/smoke.test.ts",
            "scripts/tests/test_mq_bisect_helper.py",
            "docs/design/architecture.md",
            "README.md",
        ]
        res = helper.classify_paths(fast_files)
        self.assertEqual(res["policy"], "batch-fast")
        self.assertEqual(res["recommendedBatchSize"], 3)
        self.assertEqual(res["maxBatchSize"], 3)
        self.assertEqual(res["soloCoreMatches"], [])
        self.assertEqual(len(res["batchFastMatches"]), len(fast_files))

    def test_classify_mixed_pr_escalates_to_solo_core(self):
        res = helper.classify_paths(
            [
                "clients/nsh/features/settings/SettingsView.tsx",
                "docs/development/testing.md",
                "core/host/src/main.rs",
            ]
        )
        self.assertEqual(res["policy"], "solo-core")
        self.assertEqual(res["recommendedBatchSize"], 1)
        self.assertEqual(len(res["soloCoreMatches"]), 1)
        self.assertEqual(res["soloCoreMatches"][0]["path"], "core/host/src/main.rs")

    def test_classify_empty_paths_is_batch_fast(self):
        res = helper.classify_paths([])
        self.assertEqual(res["policy"], "batch-fast")
        self.assertEqual(res["recommendedBatchSize"], 3)


class MqGitRepoFixtureBase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(
            prefix="areal-mq-bisect-test-", ignore_cleanup_errors=True
        )
        self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name).resolve() / "repo"
        self.repo.mkdir()
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "gc.auto", "0")

    def git(self, *args: str) -> str:
        proc = helper._git(self.repo, *args, check=True)
        return proc.stdout.strip()

    def write_and_commit(self, rel_path: str, content: str, message: str) -> str:
        target = self.repo / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        self.git("add", rel_path)
        self.git("commit", "-q", "-m", message)
        return self.git("rev-parse", "HEAD")


class MqClassifyGitTests(MqGitRepoFixtureBase):
    def test_classify_git_diff_and_rename_out_of_core_still_solo_core(self):
        self.write_and_commit("core/engine.rs", "pub fn ok() {}\n", "base")
        base_sha = self.git("rev-parse", "HEAD")

        # Pure UI/docs branch -> batch-fast.
        self.git("checkout", "-q", "-b", "feat-ui")
        self.write_and_commit(
            "clients/nsh/features/demo/View.tsx", "export const View = () => null;\n", "ui"
        )
        self.write_and_commit("docs/demo.md", "# Demo\n", "docs")
        proc_fast = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "classify",
                "--repo",
                str(self.repo),
                "--base",
                base_sha,
                "--head",
                "feat-ui",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_fast.returncode, 0, msg=proc_fast.stderr)
        fast_doc = json.loads(proc_fast.stdout)
        self.assertEqual(fast_doc["policy"], "batch-fast")
        self.assertEqual(fast_doc["recommendedBatchSize"], 3)

        # Rename file OUT of core/ into docs/ -> MUST still be solo-core!
        self.git("checkout", "-q", "-b", "feat-rename", base_sha)
        (self.repo / "docs").mkdir(parents=True, exist_ok=True)
        self.git("mv", "core/engine.rs", "docs/engine.md")
        self.git("commit", "-q", "-m", "move core file out to docs")
        proc_solo = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "classify",
                "--repo",
                str(self.repo),
                "--base",
                base_sha,
                "--head",
                "feat-rename",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_solo.returncode, 0, msg=proc_solo.stderr)
        solo_doc = json.loads(proc_solo.stdout)
        self.assertEqual(solo_doc["policy"], "solo-core")
        self.assertEqual(solo_doc["recommendedBatchSize"], 1)
        self.assertTrue(any(m["path"] == "core/engine.rs" for m in solo_doc["soloCoreMatches"]))


class MqBisectTests(MqGitRepoFixtureBase):
    def _build_chain(self, total: int, fail_from_index: int | None) -> tuple[str, list[str]]:
        """Create base commit + `total` sequential commits; commits >= fail_from_index write status=FAIL."""
        base_sha = self.write_and_commit("status.txt", "OK\n", "base commit")
        shas: list[str] = []
        for idx in range(total):
            pr_num = 700 + idx
            if fail_from_index is not None and idx >= fail_from_index:
                body = f"FAIL at index {idx} PR #{pr_num}\n"
            else:
                body = f"OK at index {idx} PR #{pr_num}\n"
            sha = self.write_and_commit("status.txt", body, f"feat: step {idx} (#{pr_num})")
            shas.append(sha)
        return base_sha, shas

    def _list_worktree_paths(self) -> list[Path]:
        out = self.git("worktree", "list", "--porcelain")
        return [
            Path(line[len("worktree ") :]).resolve()
            for line in out.splitlines()
            if line.startswith("worktree ")
        ]

    def _worktree_count(self) -> int:
        return len(self._list_worktree_paths())

    def test_bisect_3_commit_batch_all_culprit_positions_and_flaky_pass(self):
        verify_cmd = 'grep -q "^OK" status.txt || { echo "DETECTED_FAILURE: $(cat status.txt)" >&2; exit 1; }'
        for culprit_pos in (0, 1, 2, None):
            with self.subTest(culprit_pos=culprit_pos):
                branch = f"batch-{culprit_pos}"
                self.git("checkout", "-q", "--orphan", branch)
                self.git("rm", "-rf", "--quiet", "--ignore-unmatch", ".")
                _, shas = self._build_chain(3, culprit_pos)
                targets = [(sha, 700 + i) for i, sha in enumerate(shas)]

                res = helper.bisect_batch(self.repo, targets, verify_cmd)
                self.assertLessEqual(res["steps_run"], 2)  # ceil(log2(3)) = 2
                self.assertEqual(self._worktree_count(), 1)
                if culprit_pos is None:
                    self.assertEqual(res["status"], "no_failure_reproduced")
                    self.assertIsNone(res["culprit_sha"])
                    self.assertEqual(res["healthy_commits"], shas)
                    self.assertEqual(res["logs_excerpt"], "")
                else:
                    self.assertEqual(res["status"], "culprit_found")
                    self.assertEqual(res["culprit_sha"], shas[culprit_pos])
                    self.assertEqual(res["culprit_index"], culprit_pos)
                    self.assertEqual(res["culprit_pr"], 700 + culprit_pos)
                    self.assertEqual(res["healthy_commits"], shas[:culprit_pos])
                    self.assertEqual(res["subsequent_commits"], shas[culprit_pos + 1 :])
                    self.assertIn(f"FAIL at index {culprit_pos}", res["logs_excerpt"])

    def test_bisect_16_commit_batch_strict_o_log_n_steps(self):
        base_sha, shas = self._build_chain(16, fail_from_index=11)
        verify_cmd = 'grep -q "^OK" status.txt || { cat status.txt >&2; exit 1; }'
        targets = helper.resolve_bisect_targets(
            self.repo,
            commit_range=f"{base_sha}..{shas[-1]}",
        )
        self.assertEqual(len(targets), 16)
        res = helper.bisect_batch(self.repo, targets, verify_cmd)
        max_binary_steps = math.floor(math.log2(16)) + 1
        self.assertLessEqual(res["steps_run"], max_binary_steps)
        self.assertEqual(res["status"], "culprit_found")
        self.assertEqual(res["culprit_sha"], shas[11])
        self.assertEqual(res["healthy_commits"], shas[:11])
        self.assertEqual(res["subsequent_commits"], shas[12:])
        self.assertEqual(self._worktree_count(), 1)

    def test_bisect_cli_with_range_prs_standalone_prs_and_dirty_main_preserved(self):
        base_sha, shas = self._build_chain(4, fail_from_index=2)
        # Leave an uncommitted dirty file in the caller's main worktree to prove bisect never touches it.
        dirty_file = self.repo / "uncommitted-notes.txt"
        dirty_file.write_text("do-not-touch\n", encoding="utf-8")
        head_before = self.git("rev-parse", "HEAD")

        verify_cmd = 'grep -q "^OK" status.txt || { echo "BROKEN $(cat status.txt)" >&2; exit 1; }'

        # 1. CLI via --range + --prs + --json-out
        json_out = Path(self.temp.name) / "bisect-result.json"
        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "bisect",
                "--repo",
                str(self.repo),
                "--range",
                f"{base_sha}..{shas[-1]}",
                "--prs",
                "700,701,702,703",
                "--verify-cmd",
                verify_cmd,
                "--json-out",
                str(json_out),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr + proc.stdout)
        doc = json.loads(json_out.read_text(encoding="utf-8"))
        self.assertEqual(doc["culprit_sha"], shas[2])
        self.assertEqual(doc["culprit_pr"], 702)
        self.assertEqual(doc["healthy_commits"], shas[:2])
        self.assertEqual(doc["healthy_prs"], [700, 701])
        self.assertEqual(doc["subsequent_prs"], [703])
        self.assertIn("BROKEN FAIL at index 2", doc["logs_excerpt"])
        self.assertEqual(self.git("rev-parse", "HEAD"), head_before)
        self.assertEqual(dirty_file.read_text(encoding="utf-8"), "do-not-touch\n")
        self.assertEqual(self._worktree_count(), 1)

        # 2. CLI via standalone --prs resolved from commit subjects `(#700)`..`(#703)`
        proc_prs = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "bisect",
                "--repo",
                str(self.repo),
                "--prs",
                "700,701,702,703",
                "--verify-cmd",
                verify_cmd,
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_prs.returncode, 0, msg=proc_prs.stderr + proc_prs.stdout)
        prs_doc = json.loads(proc_prs.stdout)
        self.assertEqual(prs_doc["culprit_sha"], shas[2])
        self.assertEqual(prs_doc["culprit_pr"], 702)
        self.assertEqual(self._worktree_count(), 1)

    def test_bisect_verify_base_already_failed_exits_1(self):
        base_sha = self.write_and_commit("status.txt", "FAIL on base\n", "broken base")
        c1 = self.write_and_commit("status.txt", "FAIL on c1\n", "pr 1")
        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "bisect",
                "--repo",
                str(self.repo),
                "--commits",
                c1,
                "--verify-base",
                base_sha,
                "--verify-cmd",
                'grep -q "^OK" status.txt',
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 1, msg=proc.stderr + proc.stdout)
        doc = json.loads(proc.stdout)
        self.assertEqual(doc["status"], "base_already_failed")
        self.assertIsNone(doc["culprit_sha"])
        self.assertEqual(self._worktree_count(), 1)

    def test_bisect_timeout_counts_as_failure_and_cleans_worktree(self):
        _, shas = self._build_chain(2, fail_from_index=1)
        # Sleep only on FAIL commit to trigger timeout quickly.
        verify_cmd = 'grep -q "^OK" status.txt || sleep 5'
        res = helper.bisect_batch(
            self.repo,
            [(sha, None) for sha in shas],
            verify_cmd,
            timeout_sec=0.15,
        )
        self.assertEqual(res["status"], "culprit_found")
        self.assertEqual(res["culprit_sha"], shas[1])
        self.assertIn("timeout", res["logs_excerpt"])
        self.assertEqual(self._worktree_count(), 1)

    @staticmethod
    def _is_pid_alive(pid: int) -> bool:
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True

    def test_bisect_signal_cleans_worktree_tempdir_and_child_process_group(self):
        _, shas = self._build_chain(2, fail_from_index=1)
        tracked_pids: list[int] = []
        tracked_worktrees: list[Path] = []
        tracked_tmp_dirs: list[Path] = []

        def _cleanup_leaks() -> None:
            for pid in tracked_pids:
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
            for wt in tracked_worktrees:
                helper._git(self.repo, "worktree", "remove", "--force", str(wt), check=False)
            for tmp_dir in tracked_tmp_dirs:
                shutil.rmtree(tmp_dir, ignore_errors=True)
            helper._git(self.repo, "worktree", "prune", check=False)

        self.addCleanup(_cleanup_leaks)

        for sig in (signal.SIGTERM, signal.SIGINT):
            with self.subTest(signal=sig.name):
                pid_file = Path(self.temp.name) / f"verify-pids-{sig.name}.txt"
                verify_cmd = (
                    "sleep 30 & child=$!; "
                    f'printf "%s\\n%s\\n" "$$" "$child" > "{pid_file}.tmp" '
                    f'&& mv "{pid_file}.tmp" "{pid_file}"; '
                    'wait "$child"'
                )
                proc = subprocess.Popen(
                    [
                        sys.executable,
                        str(SCRIPT),
                        "bisect",
                        "--repo",
                        str(self.repo),
                        "--commits",
                        ",".join(shas),
                        "--verify-cmd",
                        verify_cmd,
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                try:
                    detached_wt: Path | None = None
                    deadline = time.monotonic() + 10.0
                    while time.monotonic() < deadline:
                        self.assertIsNone(
                            proc.poll(),
                            msg=f"bisect exited prematurely before {sig.name}",
                        )
                        extra_wts = [p for p in self._list_worktree_paths() if p != self.repo]
                        if extra_wts and pid_file.is_file():
                            detached_wt = extra_wts[0]
                            break
                        time.sleep(0.05)

                    self.assertIsNotNone(
                        detached_wt,
                        msg="timed out waiting for detached worktree and child sleep process",
                    )
                    assert detached_wt is not None
                    detached_tmp_root = detached_wt.parent
                    tracked_worktrees.append(detached_wt)
                    tracked_tmp_dirs.append(detached_tmp_root)

                    pids = [
                        int(line.strip())
                        for line in pid_file.read_text(encoding="utf-8").splitlines()
                        if line.strip()
                    ]
                    self.assertEqual(len(pids), 2)
                    shell_pid, sleep_pid = pids
                    tracked_pids.extend(pids)
                    self.assertTrue(
                        self._is_pid_alive(sleep_pid),
                        msg=f"expected child sleep PID {sleep_pid} to be alive before {sig.name}",
                    )

                    proc.send_signal(sig)
                    stdout, stderr = proc.communicate(timeout=10.0)
                except BaseException:
                    proc.kill()
                    proc.wait(timeout=5.0)
                    raise

                self.assertEqual(
                    proc.returncode,
                    128 + int(sig),
                    msg=f"unexpected rc={proc.returncode} for {sig.name}; stdout={stdout!r} stderr={stderr!r}",
                )
                self.assertEqual(
                    self._list_worktree_paths(),
                    [self.repo],
                    msg="detached worktree leaked in git worktree list --porcelain",
                )
                self.assertFalse(
                    detached_wt.exists(),
                    msg=f"detached worktree directory leaked: {detached_wt}",
                )
                self.assertFalse(
                    detached_tmp_root.exists(),
                    msg=f"temporary worktree parent directory leaked: {detached_tmp_root}",
                )
                self.assertFalse(
                    self._is_pid_alive(sleep_pid),
                    msg=f"child sleep process {sleep_pid} leaked after {sig.name}",
                )
                self.assertFalse(
                    self._is_pid_alive(shell_pid),
                    msg=f"verify shell process {shell_pid} leaked after {sig.name}",
                )

    def test_bisect_restores_previous_signal_handlers(self):
        _, shas = self._build_chain(2, fail_from_index=1)
        prev_term = signal.getsignal(signal.SIGTERM)
        prev_int = signal.getsignal(signal.SIGINT)

        def sentinel_term(_signum, _frame):
            return None

        def sentinel_int(_signum, _frame):
            return None

        signal.signal(signal.SIGTERM, sentinel_term)
        signal.signal(signal.SIGINT, sentinel_int)
        try:
            res = helper.bisect_batch(
                self.repo,
                [(sha, None) for sha in shas],
                'grep -q "^OK" status.txt',
            )
            self.assertEqual(res["status"], "culprit_found")
            self.assertIs(signal.getsignal(signal.SIGTERM), sentinel_term)
            self.assertIs(signal.getsignal(signal.SIGINT), sentinel_int)

            with self.assertRaises(helper.BisectCancelledError) as ctx:
                helper.bisect_batch(
                    self.repo,
                    [(sha, None) for sha in shas],
                    f"kill -TERM {os.getpid()}; sleep 30",
                )
            self.assertEqual(ctx.exception.signum, signal.SIGTERM)
            self.assertEqual(self._list_worktree_paths(), [self.repo])
            self.assertIs(signal.getsignal(signal.SIGTERM), sentinel_term)
            self.assertIs(signal.getsignal(signal.SIGINT), sentinel_int)
        finally:
            signal.signal(signal.SIGTERM, prev_term)
            signal.signal(signal.SIGINT, prev_int)


if __name__ == "__main__":
    unittest.main()
