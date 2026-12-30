"""本地 NSH 预合并批量/二分验收脚本单元测试。"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/nsh-premerge-check.py"
SPEC = importlib.util.spec_from_file_location("nsh_premerge_check", SCRIPT)
premerge = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = premerge
SPEC.loader.exec_module(premerge)


class NshPremergeCheckTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="areal-nsh-premerge-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve() / "repo"
        self.root.mkdir()
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "commit.gpgsign", "false")
        (self.root / "features").mkdir()
        (self.root / "features/base.txt").write_text("base\n")
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.base_sha = self.git("rev-parse", "HEAD").strip()

    def git(self, *args: str, cwd: Path | None = None) -> str:
        return subprocess.check_output(
            ["git", *args],
            cwd=cwd or self.root,
            stderr=subprocess.STDOUT,
            text=True,
        )

    def make_branch_commit(self, name: str, files: dict[str, str]) -> str:
        self.git("checkout", "-q", "-b", name, self.base_sha)
        for rel, content in files.items():
            target = self.root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content)
        self.git("add", ".")
        self.git("commit", "-qm", f"commit {name}")
        sha = self.git("rev-parse", "HEAD").strip()
        self.git("checkout", "-q", "main")
        return sha

    def run_cli(self, *args: str) -> tuple[int, dict[str, object]]:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), "--repo", str(self.root), "--base", "main", *args],
            capture_output=True,
            text=True,
            check=False,
        )
        payload = json.loads(proc.stdout)
        return proc.returncode, payload

    def active_worktrees(self) -> list[str]:
        out = self.git("worktree", "list", "--porcelain")
        return [
            line.removeprefix("worktree ").strip()
            for line in out.splitlines()
            if line.startswith("worktree ")
        ]

    def test_single_ref_pass_and_fail_and_cleanup(self):
        good = self.make_branch_commit("pr-good", {"features/good.txt": "ok\n"})
        bad = self.make_branch_commit("pr-bad", {"features/bad.txt": "BROKEN\n"})
        cmd = f"{shlex.quote(sys.executable)} -c " + shlex.quote(
            "from pathlib import Path; import sys; "
            "sys.exit(1 if any('BROKEN' in p.read_text() for p in Path('features').glob('*.txt')) else 0)"
        )

        rc, payload = self.run_cli("--refs", good, "--cmd", cmd)
        self.assertEqual(rc, 0)
        self.assertEqual(payload["status"], "pass")
        self.assertEqual(payload["mergedRefs"], [good])
        self.assertEqual(payload["cleanRefs"], [good])
        self.assertEqual(payload["culprits"], [])
        self.assertEqual(len(payload["trials"]), 1)
        self.assertEqual(self.active_worktrees(), [str(self.root)])

        rc, payload = self.run_cli("--refs", bad, "--cmd", cmd)
        self.assertEqual(rc, 1)
        self.assertEqual(payload["status"], "fail")
        self.assertEqual(payload["mergedRefs"], [])
        self.assertEqual(payload["cleanRefs"], [])
        self.assertEqual(payload["culprits"], [bad])
        self.assertEqual(self.active_worktrees(), [str(self.root)])

    def test_three_ref_batch_passes_in_single_trial(self):
        r1 = self.make_branch_commit("pr-1", {"features/a.txt": "a\n"})
        r2 = self.make_branch_commit("pr-2", {"features/b.txt": "b\n"})
        r3 = self.make_branch_commit("pr-3", {"features/c.txt": "c\n"})
        cmd = f"{shlex.quote(sys.executable)} -c " + shlex.quote(
            "from pathlib import Path; import sys; "
            "names = {p.name for p in Path('features').glob('*.txt')}; "
            "sys.exit(0 if {'a.txt', 'b.txt', 'c.txt'} <= names else 1)"
        )

        rc, payload = self.run_cli("--refs", r1, r2, r3, "--cmd", cmd)
        self.assertEqual(rc, 0)
        self.assertEqual(payload["status"], "pass")
        self.assertEqual(payload["mergedRefs"], [r1, r2, r3])
        self.assertEqual(payload["culprits"], [])
        self.assertEqual(len(payload["trials"]), 1)
        self.assertEqual(self.active_worktrees(), [str(self.root)])

    def test_three_ref_single_culprit_bisect_at_every_position(self):
        cmd = f"{shlex.quote(sys.executable)} -c " + shlex.quote(
            "from pathlib import Path; import sys; "
            "sys.exit(1 if (Path('features/bad.txt')).exists() else 0)"
        )
        good_a = self.make_branch_commit("good-a", {"features/a.txt": "a\n"})
        good_b = self.make_branch_commit("good-b", {"features/b.txt": "b\n"})
        bad = self.make_branch_commit("bad-one", {"features/bad.txt": "boom\n"})

        for refs, expected_clean in (
            ([bad, good_a, good_b], [good_a, good_b]),
            ([good_a, bad, good_b], [good_a, good_b]),
            ([good_a, good_b, bad], [good_a, good_b]),
        ):
            with self.subTest(refs=refs):
                rc, payload = self.run_cli("--refs", *refs, "--cmd", cmd)
                self.assertEqual(rc, 1)
                self.assertEqual(payload["status"], "fail")
                self.assertEqual(payload["culprits"], [bad])
                self.assertEqual(payload["cleanRefs"], expected_clean)
                self.assertEqual(payload["collisions"], [])
                self.assertEqual(self.active_worktrees(), [str(self.root)])

    def test_three_ref_pairwise_semantic_collision_633_x_634(self):
        # 模拟 #633 与 #634 各自单独通过、任意一方与无冲突提交也通过，仅两者同时合入触发语义碰撞。
        pr633 = self.make_branch_commit("pr-633", {"features/pr633.txt": "uses old symbol\n"})
        pr634 = self.make_branch_commit("pr-634", {"features/pr634.txt": "renames symbol\n"})
        pr_clean = self.make_branch_commit("pr-clean", {"features/clean.txt": "independent\n"})
        cmd = f"{shlex.quote(sys.executable)} -c " + shlex.quote(
            "from pathlib import Path; import sys; "
            "f = Path('features'); "
            "sys.exit(1 if (f / 'pr633.txt').exists() and (f / 'pr634.txt').exists() else 0)"
        )

        for refs, expected_pair, expected_clean, expected_culprit in (
            ([pr633, pr634, pr_clean], [pr633, pr634], [pr633, pr_clean], [pr634]),
            ([pr633, pr_clean, pr634], [pr633, pr634], [pr633, pr_clean], [pr634]),
            ([pr_clean, pr633, pr634], [pr633, pr634], [pr_clean, pr633], [pr634]),
        ):
            with self.subTest(refs=refs):
                rc, payload = self.run_cli("--refs", *refs, "--cmd", cmd)
                self.assertEqual(rc, 1)
                self.assertEqual(payload["status"], "fail")
                self.assertEqual(payload["collisions"], [expected_pair])
                self.assertEqual(payload["cleanRefs"], expected_clean)
                self.assertEqual(payload["culprits"], expected_culprit)
                self.assertEqual(self.active_worktrees(), [str(self.root)])

    def test_pr_number_resolution_and_worktree_cleanup_on_timeout(self):
        bare = Path(self.temp.name).resolve() / "remote.git"
        self.git("init", "--bare", "-q", str(bare))
        self.git("remote", "add", "origin", str(bare))
        pr_sha = self.make_branch_commit("pr-branch", {"features/pr.txt": "from-pr\n"})
        self.git("push", "-q", "origin", f"{pr_sha}:refs/pull/633/head")

        ok_cmd = f"{shlex.quote(sys.executable)} -c " + shlex.quote(
            "from pathlib import Path; import sys; sys.exit(0 if Path('features/pr.txt').exists() else 1)"
        )
        rc, payload = self.run_cli("--pr", "633", "--cmd", ok_cmd)
        self.assertEqual(rc, 0)
        self.assertEqual(payload["status"], "pass")
        self.assertEqual(payload["mergedRefs"], ["pr#633"])
        self.assertEqual(self.active_worktrees(), [str(self.root)])

        # 超时后临时 worktree 仍须彻底清理。
        slow_cmd = f"{shlex.quote(sys.executable)} -c " + shlex.quote("import time; time.sleep(5)")
        rc, payload = self.run_cli("--refs", pr_sha, "--cmd", slow_cmd, "--timeout", "0.2")
        self.assertEqual(rc, 1)
        self.assertEqual(payload["status"], "fail")
        self.assertEqual(payload["trials"][0]["reason"], "timeout")
        self.assertEqual(self.active_worktrees(), [str(self.root)])


if __name__ == "__main__":
    unittest.main()
