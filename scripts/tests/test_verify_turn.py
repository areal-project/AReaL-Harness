#!/usr/bin/env python3
"""Unit and temp-git-repo integration tests for scripts/verify-turn.py and NSH --files fast path."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / "scripts/verify-turn.py"


def _load_verify_turn():
    spec = importlib.util.spec_from_file_location("verify_turn", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


vt = _load_verify_turn()


def _git(repo: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", *args],
        cwd=repo,
        text=True,
        capture_output=True,
        check=True,
    )
    return proc.stdout.strip()


def _init_temp_repo(tmp_dir: Path) -> Path:
    repo = tmp_dir / "repo"
    repo.mkdir()
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "test@example.com")
    _git(repo, "config", "user.name", "Verify Turn Test")
    (repo / "README.md").write_text("# temp repo\n", encoding="utf-8")
    _git(repo, "add", "README.md")
    _git(repo, "commit", "-m", "init")
    return repo


def _write(repo: Path, rel: str, content: str) -> Path:
    target = repo / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return target


class RoutingTests(unittest.TestCase):
    def test_diff_scoped_routing_covers_all_surfaces_and_respects_dry_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            _write(repo, "clients/client-ts/src/foo.ts", "export const x = 1;\n")
            _write(repo, "clients/nsh/features/chat/Foo.tsx", "export const Foo = () => null;\n")
            _write(repo, "clients/gui/renderer/src/App.tsx", "export const App = () => null;\n")
            _write(repo, "scripts/demo-tool.py", "def run():\n    return 1\n")
            _write(repo, "scripts/tests/test_demo_tool.py", "import unittest\n")
            _write(repo, "core/sample/Cargo.toml", '[package]\nname = "areal-sample"\n')
            _write(repo, "core/sample/src/lib.rs", "pub fn ok() -> bool { true }\n")

            changed = [
                "clients/client-ts/src/foo.ts",
                "clients/nsh/features/chat/Foo.tsx",
                "clients/gui/renderer/src/App.tsx",
                "scripts/demo-tool.py",
                "core/sample/src/lib.rs",
            ]
            planned = vt.plan_commands(
                repo, changed, base_ref="main", base_sha="0" * 40, dry_run=False
            )
            by_id = {item["id"]: item for item in planned}

            self.assertIn("public-hygiene", by_id)
            self.assertEqual(
                by_id["client-ts-unit"]["cmd"],
                ["node", "--test", "clients/client-ts/src/**/*.test.ts"],
            )
            self.assertEqual(
                by_id["nsh-typecheck"]["cmd"],
                ["npm", "--prefix", "clients/nsh", "run", "typecheck"],
            )
            self.assertEqual(
                by_id["nsh-style"]["cmd"],
                [
                    "node",
                    "clients/nsh/verification/style.mjs",
                    "--files",
                    "clients/nsh/features/chat/Foo.tsx",
                ],
            )
            self.assertEqual(
                by_id["nsh-ui-copy"]["cmd"],
                [
                    "node",
                    "clients/nsh/scripts/check-ui-copy.mjs",
                    "--files",
                    "clients/nsh/features/chat/Foo.tsx",
                ],
            )
            self.assertEqual(
                by_id["gui-check"]["cmd"],
                ["node", "clients/gui/scripts/check.mjs"],
            )
            self.assertEqual(by_id["gui-check"]["env"], {"AREAL_CHECK_BASE": "0" * 40})
            self.assertIn("scripts-ruff-check", by_id)
            self.assertIn("scripts-ruff-format", by_id)
            self.assertEqual(
                by_id["scripts-unittest"]["cmd"],
                [sys.executable, "-m", "unittest", "scripts.tests.test_demo_tool"],
            )
            self.assertEqual(
                by_id["rust-fmt"]["cmd"],
                ["rustfmt", "--edition", "2024", "--check", "core/sample/src/lib.rs"],
            )
            self.assertEqual(
                by_id["rust-check"]["cmd"],
                [
                    sys.executable,
                    "scripts/local-cargo.py",
                    "check",
                    "-p",
                    "areal-sample",
                    "--tests",
                ],
            )

            dry_planned = vt.plan_commands(
                repo, changed, base_ref="main", base_sha="0" * 40, dry_run=True
            )
            dry_ids = {item["id"] for item in dry_planned}
            self.assertIn("rust-fmt", dry_ids)
            self.assertNotIn("rust-check", dry_ids)


class ReceiptAndCliTests(unittest.TestCase):
    def test_atomic_json_receipt_file_and_stdout_dash(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            base_sha = _git(repo, "rev-parse", "HEAD")
            _write(repo, "docs/note.md", "hello clean doc\n")

            receipt_path = repo / "out" / "receipt.json"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "--root",
                    str(repo),
                    "--base",
                    base_sha,
                    "--json",
                    str(receipt_path),
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertTrue(receipt_path.is_file())
            # Atomic replace leaves no leftover temp files.
            leftovers = list(receipt_path.parent.glob("*.tmp"))
            self.assertEqual(leftovers, [])

            receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            self.assertEqual(receipt["schemaVersion"], 1)
            self.assertEqual(receipt["base_sha"], base_sha)
            self.assertEqual(receipt["head_sha"], base_sha)
            self.assertTrue(receipt["dirty"])
            self.assertEqual(receipt["changed_files"], ["docs/note.md"])
            self.assertEqual(receipt["exit_code"], 0)
            self.assertIsInstance(receipt["elapsed_ms"], int)
            self.assertGreaterEqual(receipt["elapsed_ms"], 0)
            self.assertTrue(receipt["assertion_deletion_guard"]["passed"])
            self.assertFalse(receipt["base_fail_head_pass"]["enabled"])
            self.assertEqual([c["id"] for c in receipt["commands_run"]], ["public-hygiene"])
            self.assertEqual(receipt["commands_run"][0]["exit_code"], 0)

            # `--json -` writes pure JSON to stdout with no stray banners.
            dash_proc = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "--root",
                    str(repo),
                    "--base",
                    base_sha,
                    "--json",
                    "-",
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(dash_proc.returncode, 0, dash_proc.stderr)
            dash_receipt = json.loads(dash_proc.stdout)
            self.assertEqual(dash_receipt["schemaVersion"], 1)
            self.assertEqual(dash_receipt["exit_code"], 0)


class AssertionDeletionGuardTests(unittest.TestCase):
    def test_rust_positive_and_negative_controls(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            _write(
                repo,
                "core/demo/tests/demo_test.rs",
                (
                    "#[test]\n"
                    "fn existing_ok() {\n"
                    "    assert_eq!(1, 1);\n"
                    "    assert!(true);\n"
                    "}\n"
                    "#[test]\n"
                    "#[ignore]\n"
                    "fn already_ignored() {\n"
                    "    assert_eq!(2, 2);\n"
                    "}\n"
                ),
            )
            _write(
                repo,
                "core/demo/src/lib.rs",
                (
                    "pub fn add(a: i32, b: i32) -> i32 { a + b }\n"
                    "#[cfg(test)]\n"
                    "mod tests {\n"
                    "    #[test]\n"
                    "    fn inline_ok() { assert_eq!(super::add(1, 2), 3); }\n"
                    "}\n"
                ),
            )
            _write(
                repo, "core/demo/tests/remove_me_test.rs", "#[test]\nfn x() { assert!(true); }\n"
            )
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "base rust tests")
            base_sha = _git(repo, "rev-parse", "HEAD")

            # Negative control: comments, string literals, untouched pre-existing ignore, net +1 assert.
            _write(
                repo,
                "core/demo/tests/demo_test.rs",
                (
                    "// #[ignore] comment mention must not trigger\n"
                    "#[test]\n"
                    "fn existing_ok() {\n"
                    '    let s = "#[ignore]";\n'
                    "    assert_eq!(1, 1);\n"
                    "    assert!(true);\n"
                    "    assert!(!s.is_empty());\n"
                    "}\n"
                    "#[test]\n"
                    "#[ignore]\n"
                    "fn already_ignored() {\n"
                    "    assert_eq!(2, 2);\n"
                    "}\n"
                ),
            )
            neg = vt.run_assertion_deletion_guard(repo, base_sha)
            self.assertTrue(neg["passed"], neg)
            self.assertEqual(neg["rust_ignored_added"], [])
            self.assertEqual(neg["deleted_test_files"], [])
            self.assertEqual(neg["assertions_net_delta_by_file"]["core/demo/tests/demo_test.rs"], 1)

            # Positive control: add #[ignore] in test + inline src, drop assertion, delete test file.
            _write(
                repo,
                "core/demo/tests/demo_test.rs",
                (
                    "#[test]\n"
                    "#[ignore]\n"
                    "fn existing_ok() {\n"
                    "    assert_eq!(1, 1);\n"
                    "}\n"
                    "#[test]\n"
                    "#[ignore]\n"
                    "fn already_ignored() {\n"
                    "    assert_eq!(2, 2);\n"
                    "}\n"
                ),
            )
            _write(
                repo,
                "core/demo/src/lib.rs",
                (
                    "pub fn add(a: i32, b: i32) -> i32 { a + b }\n"
                    "#[cfg(test)]\n"
                    "mod tests {\n"
                    "    #[test]\n"
                    '    #[ignore = "slow"]\n'
                    "    fn inline_ok() { assert_eq!(super::add(1, 2), 3); }\n"
                    "}\n"
                ),
            )
            (repo / "core/demo/tests/remove_me_test.rs").unlink()

            pos = vt.run_assertion_deletion_guard(repo, base_sha)
            self.assertFalse(pos["passed"])
            self.assertEqual(len(pos["rust_ignored_added"]), 2, pos["rust_ignored_added"])
            self.assertEqual(pos["deleted_test_files"], ["core/demo/tests/remove_me_test.rs"])
            self.assertEqual(
                pos["assertions_net_delta_by_file"]["core/demo/tests/demo_test.rs"], -1
            )
            self.assertGreaterEqual(len(pos["violations"]), 4)

            # --allow-test-pruning waives failure while keeping honest violation telemetry.
            waived = vt.run_assertion_deletion_guard(repo, base_sha, allow_test_pruning=True)
            self.assertTrue(waived["passed"])
            self.assertTrue(waived["allow_test_pruning"])
            self.assertEqual(waived["violations"], pos["violations"])

    def test_ts_js_positive_and_negative_controls(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            _write(
                repo,
                "clients/client-ts/src/demo.test.ts",
                (
                    'import test from "node:test";\n'
                    'import assert from "node:assert/strict";\n'
                    'test("works", () => {\n'
                    "  assert.equal(1 + 1, 2);\n"
                    "  expect(true).toBe(true);\n"
                    "});\n"
                ),
            )
            _write(repo, "clients/client-ts/src/gone.test.ts", 'test("a", () => assert.ok(1));\n')
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "base ts tests")
            base_sha = _git(repo, "rev-parse", "HEAD")

            # Negative control: comment / string / regex mention + extra assertion.
            _write(
                repo,
                "clients/client-ts/src/demo.test.ts",
                (
                    "// test.skip('comment') { skip: true }\n"
                    'import test from "node:test";\n'
                    'import assert from "node:assert/strict";\n'
                    'test("works", () => {\n'
                    '  const note = "it.skip(foo) describe.skip(bar)";\n'
                    "  assert.match(note, /don't/);\n"
                    "  assert.equal(1 + 1, 2);\n"
                    "  expect(true).toBe(true);\n"
                    "});\n"
                ),
            )
            neg = vt.run_assertion_deletion_guard(repo, base_sha)
            self.assertTrue(neg["passed"], neg)
            self.assertEqual(neg["ts_skipped_added"], [])
            self.assertEqual(
                neg["assertions_net_delta_by_file"]["clients/client-ts/src/demo.test.ts"], 1
            )

            # Positive control: test.skip, it.skip, describe.skip, { skip: true }, reduced asserts, deleted file.
            _write(
                repo,
                "clients/client-ts/src/demo.test.ts",
                (
                    'import test from "node:test";\n'
                    'import assert from "node:assert/strict";\n'
                    'test.skip("skipped1", () => {\n'
                    "  assert.equal(1 + 1, 2);\n"
                    "});\n"
                    'it.skip("skipped2", () => {});\n'
                    'describe.skip("skipped3", () => {});\n'
                    'test("skipped4", { skip: true }, () => {});\n'
                ),
            )
            (repo / "clients/client-ts/src/gone.test.ts").unlink()

            pos = vt.run_assertion_deletion_guard(repo, base_sha)
            self.assertFalse(pos["passed"])
            self.assertEqual(len(pos["ts_skipped_added"]), 4, pos["ts_skipped_added"])
            self.assertEqual(pos["deleted_test_files"], ["clients/client-ts/src/gone.test.ts"])
            self.assertEqual(
                pos["assertions_net_delta_by_file"]["clients/client-ts/src/demo.test.ts"], -1
            )

    def test_python_positive_and_negative_controls(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            _write(
                repo,
                "scripts/tests/test_sample.py",
                (
                    "import unittest\n"
                    "class Demo(unittest.TestCase):\n"
                    "    def test_ok(self):\n"
                    "        self.assertEqual(1, 1)\n"
                    "        assert 2 == 2\n"
                ),
            )
            _write(repo, "scripts/tests/test_deleted.py", "def test_x():\n    assert True\n")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "base py tests")
            base_sha = _git(repo, "rev-parse", "HEAD")

            # Negative control: decorator text inside strings/comments + net +1 assert.
            _write(
                repo,
                "scripts/tests/test_sample.py",
                (
                    "# @unittest.skip('comment')\n"
                    "import unittest\n"
                    'FIXTURE = """\n@unittest.skip("in string")\n@pytest.mark.skip\n"""\n'
                    "class Demo(unittest.TestCase):\n"
                    "    def test_ok(self):\n"
                    "        self.assertEqual(1, 1)\n"
                    "        self.assertIn('skip', FIXTURE)\n"
                    "        assert 2 == 2\n"
                ),
            )
            neg = vt.run_assertion_deletion_guard(repo, base_sha)
            self.assertTrue(neg["passed"], neg)
            self.assertEqual(neg["py_skipped_added"], [])
            self.assertEqual(neg["assertions_net_delta_by_file"]["scripts/tests/test_sample.py"], 1)

            # Positive control: @unittest.skip, @pytest.mark.skip, reduced assertions, deleted test.
            _write(
                repo,
                "scripts/tests/test_sample.py",
                (
                    "import unittest\n"
                    "import pytest\n"
                    "class Demo(unittest.TestCase):\n"
                    '    @unittest.skip("later")\n'
                    "    def test_ok(self):\n"
                    "        self.assertEqual(1, 1)\n"
                    "    @pytest.mark.skip\n"
                    "    def test_other(self):\n"
                    "        pass\n"
                ),
            )
            (repo / "scripts/tests/test_deleted.py").unlink()

            pos = vt.run_assertion_deletion_guard(repo, base_sha)
            self.assertFalse(pos["passed"])
            self.assertEqual(len(pos["py_skipped_added"]), 2, pos["py_skipped_added"])
            self.assertEqual(pos["deleted_test_files"], ["scripts/tests/test_deleted.py"])
            self.assertEqual(
                pos["assertions_net_delta_by_file"]["scripts/tests/test_sample.py"], -1
            )


class BaseFailHeadPassTests(unittest.TestCase):
    def test_base_fail_head_pass_proves_fix_and_cleans_worktree(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            _write(repo, "bug.py", "def fixed():\n    return False\n")
            _git(repo, "add", "bug.py")
            _git(repo, "commit", "-m", "buggy base")
            base_sha = _git(repo, "rev-parse", "HEAD")

            _write(repo, "bug.py", "def fixed():\n    return True\n")
            _git(repo, "add", "bug.py")
            _git(repo, "commit", "-m", "fix bug")

            cmd = f"{sys.executable} -c \"import bug; assert bug.fixed(), 'bug reproduced'\""
            proc = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "--root",
                    str(repo),
                    "--base",
                    base_sha,
                    "--base-fail-head-pass",
                    cmd,
                    "--json",
                    "-",
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            receipt = json.loads(proc.stdout)
            bfhp = receipt["base_fail_head_pass"]
            self.assertTrue(bfhp["enabled"])
            self.assertTrue(bfhp["reproduced_base_failure"])
            self.assertTrue(bfhp["passed"])
            self.assertNotEqual(bfhp["base_exit_code"], 0)
            self.assertEqual(bfhp["head_exit_code"], 0)
            self.assertTrue(any("bug reproduced" in line for line in bfhp["base_stderr_tail"]))

            # Verify temporary detached worktree was cleaned up.
            wt_list = _git(repo, "worktree", "list", "--porcelain")
            self.assertEqual(wt_list.count("worktree "), 1, wt_list)

            # Negative control: command that passes on base must fail --base-fail-head-pass.
            always_pass = f"{sys.executable} -c \"print('ok')\""
            fail_proc = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "--root",
                    str(repo),
                    "--base",
                    base_sha,
                    "--base-fail-head-pass",
                    always_pass,
                    "--json",
                    "-",
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(fail_proc.returncode, 1)
            fail_receipt = json.loads(fail_proc.stdout)
            self.assertFalse(fail_receipt["base_fail_head_pass"]["reproduced_base_failure"])
            self.assertFalse(fail_receipt["base_fail_head_pass"]["passed"])
            wt_list_after = _git(repo, "worktree", "list", "--porcelain")
            self.assertEqual(wt_list_after.count("worktree "), 1, wt_list_after)


class NshStyleScopedFastPathTests(unittest.TestCase):
    def test_nsh_style_files_fast_path_lints_only_target_files_and_guards_budgets(self) -> None:
        style_script = ROOT / "clients/nsh/verification/style.mjs"
        plugin_src = ROOT / "clients/nsh/oxlint-plugin-nsh/index.mjs"
        oxlint_cfg = ROOT / "clients/nsh/oxlint.nsh-style.json"
        if not (ROOT / "clients/nsh/node_modules").is_dir():
            self.skipTest("clients/nsh/node_modules not installed")

        with tempfile.TemporaryDirectory() as tmp:
            cwd = Path(tmp)
            (cwd / "oxlint-plugin-nsh").mkdir()
            shutil.copy2(plugin_src, cwd / "oxlint-plugin-nsh/index.mjs")
            shutil.copy2(oxlint_cfg, cwd / "oxlint.nsh-style.json")

            _write(
                cwd,
                "features/clean/Clean.tsx",
                '<View class="bg-surface" />;\n',
            )
            _write(
                cwd,
                "features/bad/BadColor.tsx",
                'export const bad = "#ff0000";\n',
            )
            _write(
                cwd,
                "features/unlisted/NewStyle.tsx",
                "<View style={{ gap: 4 }} />;\n",
            )
            _write(
                cwd,
                "tests/Ignored.test.tsx",
                'export const ignored = "#ff0000";\n',
            )
            budget_path = cwd / "style-budget.json"
            budget_path.write_text(
                json.dumps(
                    {
                        "styles": 10,
                        "layoutNumbers": 10,
                        "overlaps": 10,
                        "features": {
                            "clean": {"styles": 2, "layoutNumbers": 2, "overlaps": 0},
                            "bad": {"styles": 0, "layoutNumbers": 0, "overlaps": 0},
                        },
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )

            def run_style(*extra: str) -> subprocess.CompletedProcess[str]:
                return subprocess.run(
                    [
                        "node",
                        str(style_script),
                        "--root",
                        str(cwd),
                        "--budget",
                        str(budget_path),
                        *extra,
                    ],
                    text=True,
                    capture_output=True,
                    check=False,
                )

            # 1. Clean scoped file passes without scanning BadColor.tsx and without lower-budget WARN.
            ok = run_style("--files", "features/clean/Clean.tsx", "tests/Ignored.test.tsx")
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertIn("NSH style (diff-scoped): 1 files, 0 errors", ok.stdout)
            self.assertNotIn("WARN: Lower verification/style-budget.json", ok.stderr)

            # 2. BadColor.tsx fails oxlint in --files mode.
            bad = run_style("--files", "features/bad/BadColor.tsx")
            self.assertEqual(bad.returncode, 1)
            self.assertIn("no-raw-color-literal", bad.stderr)

            # 3. Unlisted feature adding inline style fails scoped budget check.
            over_budget = run_style("--files", "features/unlisted/NewStyle.tsx")
            self.assertNotEqual(over_budget.returncode, 0)
            self.assertIn('feature "unlisted" styles increased: 1 > 0', over_budget.stderr)

            # 4. Excluded test-only --files scans 0 files and exits 0.
            empty = run_style("--files", "tests/Ignored.test.tsx")
            self.assertEqual(empty.returncode, 0, empty.stderr)
            self.assertIn("NSH style (diff-scoped): 0 files, 0 errors", empty.stdout)

            # 5. Combining --files with --write-ratchet fails cleanly.
            combo = run_style("--files", "features/clean/Clean.tsx", "--write-ratchet")
            self.assertNotEqual(combo.returncode, 0)
            self.assertIn("Cannot combine --files", combo.stderr)


if __name__ == "__main__":
    unittest.main()
