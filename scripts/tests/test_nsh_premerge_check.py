"""本地 NSH 预合并批量/二分验收脚本单元测试。"""

from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import stat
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

    def run_cli(
        self, *args: str, env_override: dict[str, str | None] | None = None
    ) -> tuple[int, dict[str, object]]:
        env = dict(os.environ)
        if env_override:
            for key, value in env_override.items():
                if value is None:
                    env.pop(key, None)
                else:
                    env[key] = value
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), "--repo", str(self.root), "--base", "main", *args],
            env=env,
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

    def test_inherited_git_env_vars_never_mutate_caller_worktree(self):
        candidate = self.make_branch_commit(
            "pr-env-isolation",
            {"features/base.txt": "candidate-version\n", "features/new.txt": "added\n"},
        )
        # 在调用方工作区留下未提交的已跟踪修改与未跟踪文件。
        (self.root / "features/base.txt").write_text("caller-dirty-edit\n")
        untracked = self.root / "caller-untracked.txt"
        untracked.write_text("do-not-delete\n")

        cmd = f"{shlex.quote(sys.executable)} -c " + shlex.quote(
            "import os, sys; from pathlib import Path; "
            "leaked = [k for k in ('GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_ALTERNATE_OBJECT_DIRECTORIES','GIT_COMMON_DIR','GIT_PREFIX') if k in os.environ]; "
            "assert not leaked, f'leaked git env: {leaked}'; "
            "assert Path('features/new.txt').exists(); "
            "sys.exit(0)"
        )
        rc, payload = self.run_cli(
            "--refs",
            candidate,
            "--cmd",
            cmd,
            env_override={
                "GIT_DIR": str(self.root / ".git"),
                "GIT_WORK_TREE": str(self.root),
                "GIT_INDEX_FILE": str(self.root / ".git/index"),
                "GIT_COMMON_DIR": str(self.root / ".git"),
                "GIT_PREFIX": "features/",
            },
        )
        self.assertEqual(rc, 0)
        self.assertEqual(payload["status"], "pass")
        self.assertEqual(self.git("symbolic-ref", "--short", "HEAD").strip(), "main")
        self.assertEqual(self.git("rev-parse", "HEAD").strip(), self.base_sha)
        self.assertEqual((self.root / "features/base.txt").read_text(), "caller-dirty-edit\n")
        self.assertTrue(untracked.exists())
        self.assertEqual(untracked.read_text(), "do-not-delete\n")
        self.assertFalse((self.root / "features/new.txt").exists())
        self.assertEqual(self.active_worktrees(), [str(self.root)])

    def _make_isolated_bin_dir(self, *, include_nsh: bool) -> Path:
        bin_dir = Path(self.temp.name).resolve() / f"bin-nsh-{int(include_nsh)}"
        bin_dir.mkdir(exist_ok=True)
        for tool in ("bash", "git", "node", "npm", "python3", "sh", "env", "mktemp", "rm", "uname"):
            found = shutil.which(tool)
            if found:
                link = bin_dir / tool
                if not link.exists():
                    link.symlink_to(found)
        if include_nsh:
            fake_nsh = bin_dir / "nsh"
            fake_nsh.write_text("#!/bin/sh\necho 'nsh 0.12.0'\n")
            fake_nsh.chmod(fake_nsh.stat().st_mode | stat.S_IXUSR)
        return bin_dir

    def _make_fake_node_path(self) -> Path:
        node_modules = Path(self.temp.name).resolve() / "fake-node-modules"
        ts_dir = node_modules / "typescript"
        ts_dir.mkdir(parents=True, exist_ok=True)
        (ts_dir / "package.json").write_text('{"name":"typescript","main":"index.js"}\n')
        (ts_dir / "index.js").write_text("module.exports = {};\n")
        ox_dir = node_modules / "oxlint"
        (ox_dir / "bin").mkdir(parents=True, exist_ok=True)
        (ox_dir / "package.json").write_text('{"name":"oxlint"}\n')
        (ox_dir / "bin/oxlint").write_text("#!/usr/bin/env node\n")
        return node_modules

    def test_default_command_missing_nsh_and_missing_node_path_report_infra_error(self):
        # 复刻 smoke.sh --skip-visual 在缺 nsh 时静默退出 0、缺 NODE_PATH 时报缺 TypeScript 的行为。
        smoke_script = (
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            'node -e \'require("typescript")\' >/dev/null 2>&1 || { echo "NSH lint needs TypeScript" >&2; exit 1; }\n'
            "if ! command -v nsh >/dev/null 2>&1; then\n"
            '  echo "[nsh-smoke] nsh CLI not installed; manifest check passed, skipping nsh check/test"\n'
            "  exit 0\n"
            "fi\n"
            'echo "[nsh-smoke] running nsh test (headless/unit only; visual matrices skipped)"\n'
            'echo "[nsh-smoke] passed"\n'
        )
        candidate = self.make_branch_commit(
            "pr-nsh-smoke",
            {"clients/nsh/scripts/smoke.sh": smoke_script},
        )
        self.git("checkout", "-q", "main")
        (self.root / "clients/nsh/scripts").mkdir(parents=True, exist_ok=True)
        (self.root / "clients/nsh/scripts/smoke.sh").write_text(smoke_script)
        self.git("add", "clients/nsh/scripts/smoke.sh")
        self.git("commit", "-qm", "add stub smoke.sh")
        self.base_sha = self.git("rev-parse", "HEAD").strip()

        fake_node_path = self._make_fake_node_path()

        # 1. 缺 nsh 二进制时，默认命令不得静默返回 pass，必须报非零 infra_error 且不归咎候选。
        bin_no_nsh = self._make_isolated_bin_dir(include_nsh=False)
        rc, payload = self.run_cli(
            "--refs",
            candidate,
            env_override={"PATH": str(bin_no_nsh), "NODE_PATH": str(fake_node_path)},
        )
        self.assertNotEqual(rc, 0)
        self.assertEqual(payload["status"], "infra_error")
        self.assertEqual(payload["culprits"], [])
        self.assertEqual(payload["mergedRefs"], [])
        self.assertEqual(payload["cleanRefs"], [])

        # 2. 有 nsh 但缺 NODE_PATH / TypeScript 时，不得把环境缺失错判为 HEAD/候选 culprit。
        bin_with_nsh = self._make_isolated_bin_dir(include_nsh=True)
        rc, payload = self.run_cli(
            "--refs",
            self.base_sha,
            env_override={"PATH": str(bin_with_nsh), "NODE_PATH": None},
        )
        self.assertNotEqual(rc, 0)
        self.assertEqual(payload["status"], "infra_error")
        self.assertEqual(payload["culprits"], [])
        self.assertEqual(payload["mergedRefs"], [])

        # 3. 工具链齐全且真正打印无头 nsh test 标记时才允许通过。
        rc, payload = self.run_cli(
            "--refs",
            candidate,
            env_override={"PATH": str(bin_with_nsh), "NODE_PATH": str(fake_node_path)},
        )
        self.assertEqual(rc, 0)
        self.assertEqual(payload["status"], "pass")
        self.assertEqual(payload["mergedRefs"], [candidate])

        # 4. 即便工具链齐全，若 smoke.sh 退出 0 却未实际执行 headless nsh test，也必须报 infra_error。
        silent_skip = self.make_branch_commit(
            "pr-silent-skip",
            {
                "clients/nsh/scripts/smoke.sh": "#!/usr/bin/env bash\necho '[nsh-smoke] manifest capabilities OK'\nexit 0\n"
            },
        )
        rc, payload = self.run_cli(
            "--refs",
            silent_skip,
            env_override={"PATH": str(bin_with_nsh), "NODE_PATH": str(fake_node_path)},
        )
        self.assertNotEqual(rc, 0)
        self.assertEqual(payload["status"], "infra_error")
        self.assertEqual(payload["culprits"], [])


if __name__ == "__main__":
    unittest.main()
