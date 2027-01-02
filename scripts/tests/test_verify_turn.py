#!/usr/bin/env python3
"""Unit and temp-git-repo integration tests for scripts/verify-turn.py and NSH --files fast path."""

from __future__ import annotations

import importlib.util
import json
import os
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
        ["git", "-c", "core.fsmonitor=false", "-c", "maintenance.auto=0", *args],
        cwd=repo,
        env={**os.environ, "GIT_TRACE2_EVENT": "0"},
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
    _git(repo, "config", "core.fsmonitor", "false")
    _git(repo, "config", "gc.auto", "0")
    _git(repo, "config", "maintenance.auto", "false")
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

    def test_deletion_only_rust_change_still_plans_crate_cargo_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            _write(repo, "core/app-server/Cargo.toml", '[package]\nname = "areal-app-server"\n')
            _write(repo, "core/app-server/src/lib.rs", "pub mod auth;\n")
            _write(repo, "core/app-server/src/auth.rs", "pub fn ok() -> bool { true }\n")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "add app-server crate")
            base_sha = _git(repo, "rev-parse", "HEAD")

            # Delete auth.rs while lib.rs still references it.
            (repo / "core/app-server/src/auth.rs").unlink()

            changed = vt.collect_changed_files(repo, base_sha)
            self.assertEqual(changed, ["core/app-server/src/auth.rs"])

            planned = vt.plan_commands(
                repo, changed, base_ref=base_sha, base_sha=base_sha, dry_run=False
            )
            by_id = {item["id"]: item for item in planned}
            self.assertNotIn("rust-fmt", by_id)
            self.assertIn("rust-check", by_id)
            self.assertEqual(
                by_id["rust-check"]["cmd"],
                [
                    sys.executable,
                    "scripts/local-cargo.py",
                    "check",
                    "-p",
                    "areal-app-server",
                    "--tests",
                ],
            )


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

    def test_explicit_files_fail_closed_on_missing_and_outside_root_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            base_sha = _git(repo, "rev-parse", "HEAD")
            _write(repo, "docs/ok.md", "ok\n")

            for bad_target in (
                "clients/nsh/features/chat/DoesNotExist.tsx",
                "../outside.tsx",
                "docs/../../outside.tsx",
                "/etc/passwd",
            ):
                proc = subprocess.run(
                    [
                        sys.executable,
                        str(SCRIPT_PATH),
                        "--root",
                        str(repo),
                        "--base",
                        base_sha,
                        "--files",
                        bad_target,
                        "--json",
                        "-",
                    ],
                    text=True,
                    capture_output=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 2, f"{bad_target}: {proc.stderr}")
                self.assertIn("[verify-turn] ERROR:", proc.stderr)
                self.assertNotIn("Traceback", proc.stderr)

    def test_binary_base_test_blob_emits_valid_json_receipt_with_failed_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\xff\xfe\xfd"
            fixture = repo / "clients/client-ts/src/fixture.test.ts"
            fixture.parent.mkdir(parents=True, exist_ok=True)
            fixture.write_bytes(png_bytes)
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "commit binary test blob")
            base_sha = _git(repo, "rev-parse", "HEAD")

            # Edit the binary test file in working tree so guard inspects base blob.
            fixture.write_text('test("ok", () => assert.ok(1));\n', encoding="utf-8")

            receipt_path = repo / "out" / "binary-receipt.json"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "--root",
                    str(repo),
                    "--base",
                    base_sha,
                    "--dry-run",
                    "--json",
                    str(receipt_path),
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 1, proc.stderr)
            self.assertNotIn("UnicodeDecodeError", proc.stderr)
            self.assertTrue(receipt_path.is_file())
            receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            guard = receipt["assertion_deletion_guard"]
            self.assertFalse(guard["passed"])
            self.assertEqual(
                guard["unreadable_test_files"], ["clients/client-ts/src/fixture.test.ts"]
            )
            self.assertTrue(any("unreadable base test blob" in v for v in guard["violations"]))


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

    def test_staged_rename_out_of_test_discovery_fails_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            _write(
                repo,
                "src/a.test.ts",
                'import test from "node:test";\ntest("a", () => assert.ok(1));\n',
            )
            _write(
                repo,
                "src/keep.test.ts",
                'import test from "node:test";\ntest("k", () => assert.ok(1));\n',
            )
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "base tests")
            base_sha = _git(repo, "rev-parse", "HEAD")

            # Rename within test discovery remains valid.
            _git(repo, "mv", "src/keep.test.ts", "src/kept.test.ts")
            ok = vt.run_assertion_deletion_guard(repo, base_sha)
            self.assertTrue(ok["passed"], ok)

            # Staged R100 rename out of test discovery must fail guard.
            _git(repo, "mv", "src/a.test.ts", "src/a.ts")
            res = vt.run_assertion_deletion_guard(repo, base_sha)
            self.assertFalse(res["passed"])
            self.assertEqual(res["renamed_out_of_discovery"], ["src/a.test.ts -> src/a.ts"])
            self.assertTrue(
                any("renamed out of test discovery" in v for v in res["violations"]),
                res["violations"],
            )

            waived = vt.run_assertion_deletion_guard(repo, base_sha, allow_test_pruning=True)
            self.assertTrue(waived["passed"])
            self.assertEqual(waived["violations"], res["violations"])

    def test_multiline_skip_and_adjacent_skip_swaps_are_caught(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            _write(
                repo,
                "clients/client-ts/src/swap.test.ts",
                (
                    'import test from "node:test";\n'
                    'import assert from "node:assert/strict";\n'
                    'test.skip("A", () => { assert.equal(1, 1); });\n'
                    'test("B", () => { assert.equal(2, 2); });\n'
                    'test("C", () => { assert.equal(3, 3); });\n'
                ),
            )
            _write(
                repo,
                "core/demo/tests/swap_test.rs",
                (
                    "#[test]\n#[ignore]\nfn test_a() { assert_eq!(1, 1); }\n"
                    "#[test]\nfn test_b() { assert_eq!(2, 2); }\n"
                ),
            )
            _write(
                repo,
                "scripts/tests/test_swap.py",
                (
                    "import unittest\n"
                    "class Swap(unittest.TestCase):\n"
                    '    @unittest.skip("old")\n'
                    "    def test_a(self):\n"
                    "        self.assertEqual(1, 1)\n"
                    "    def test_b(self):\n"
                    "        self.assertEqual(2, 2)\n"
                ),
            )
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "base skip swap fixtures")
            base_sha = _git(repo, "rev-parse", "HEAD")

            # 1) Multi-line `{ skip:\n true }` + adjacent swap A <-> B in TS.
            _write(
                repo,
                "clients/client-ts/src/swap.test.ts",
                (
                    'import test from "node:test";\n'
                    'import assert from "node:assert/strict";\n'
                    'test("A", () => { assert.equal(1, 1); });\n'
                    'test.skip("B", () => { assert.equal(2, 2); });\n'
                    'test("C", { skip:\n true }, () => { assert.equal(3, 3); });\n'
                ),
            )
            # 2) Adjacent skip swap in Rust.
            _write(
                repo,
                "core/demo/tests/swap_test.rs",
                (
                    "#[test]\nfn test_a() { assert_eq!(1, 1); }\n"
                    "#[test]\n#[ignore]\nfn test_b() { assert_eq!(2, 2); }\n"
                ),
            )
            # 3) Adjacent skip swap in Python.
            _write(
                repo,
                "scripts/tests/test_swap.py",
                (
                    "import unittest\n"
                    "class Swap(unittest.TestCase):\n"
                    "    def test_a(self):\n"
                    "        self.assertEqual(1, 1)\n"
                    '    @unittest.skip("new")\n'
                    "    def test_b(self):\n"
                    "        self.assertEqual(2, 2)\n"
                ),
            )

            res = vt.run_assertion_deletion_guard(repo, base_sha)
            self.assertFalse(res["passed"])
            self.assertEqual(len(res["ts_skipped_added"]), 2, res["ts_skipped_added"])
            self.assertTrue(any('"B"' in item for item in res["ts_skipped_added"]))
            self.assertTrue(any('"C"' in item for item in res["ts_skipped_added"]))
            self.assertEqual(len(res["rust_ignored_added"]), 1, res["rust_ignored_added"])
            self.assertEqual(len(res["py_skipped_added"]), 1, res["py_skipped_added"])

    def test_cross_suite_same_title_skip_swap_is_caught(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            _write(
                repo,
                "clients/client-ts/src/suites.test.ts",
                (
                    'import { describe, test } from "node:test";\n'
                    'import assert from "node:assert/strict";\n'
                    'describe("A", () => {\n'
                    '  test.skip("works", () => {\n'
                    "    assert.equal(1, 1);\n"
                    "  });\n"
                    "});\n"
                    'describe("B", () => {\n'
                    '  test("works", () => {\n'
                    "    assert.equal(2, 2);\n"
                    "  });\n"
                    "});\n"
                ),
            )
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "base cross-suite tests")
            base_sha = _git(repo, "rev-parse", "HEAD")

            # Move `test.skip("works")` from describe("A") to describe("B") with identical title.
            _write(
                repo,
                "clients/client-ts/src/suites.test.ts",
                (
                    'import { describe, test } from "node:test";\n'
                    'import assert from "node:assert/strict";\n'
                    'describe("A", () => {\n'
                    '  test("works", () => {\n'
                    "    assert.equal(1, 1);\n"
                    "  });\n"
                    "});\n"
                    'describe("B", () => {\n'
                    '  test.skip("works", () => {\n'
                    "    assert.equal(2, 2);\n"
                    "  });\n"
                    "});\n"
                ),
            )

            res = vt.run_assertion_deletion_guard(repo, base_sha)
            self.assertFalse(res["passed"])
            self.assertEqual(len(res["ts_skipped_added"]), 1, res["ts_skipped_added"])
            self.assertIn('"works"', res["ts_skipped_added"][0])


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

    def test_base_fail_head_pass_isolates_head_from_untracked_junk_and_relative_outputs(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            _write(repo, "bug.py", "def fixed():\n    return False\n")
            _git(repo, "add", "bug.py")
            _git(repo, "commit", "-m", "buggy base")
            base_sha = _git(repo, "rev-parse", "HEAD")

            # Leave an untracked flag file in caller's checkout with base == HEAD.
            _write(repo, "fixed.flag", "spoof\n")

            spoof_proc = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "--root",
                    str(repo),
                    "--base",
                    base_sha,
                    "--base-fail-head-pass",
                    "test -f fixed.flag",
                    "--json",
                    "-",
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(spoof_proc.returncode, 1)
            spoof_receipt = json.loads(spoof_proc.stdout)
            self.assertFalse(spoof_receipt["base_fail_head_pass"]["reproduced_base_failure"])
            self.assertFalse(spoof_receipt["base_fail_head_pass"]["passed"])

            # Now make a real tracked working-tree fix (uncommitted), keep untracked fixed.flag,
            # and verify:
            #  (a) `test -f fixed.flag` STILL fails in isolated HEAD worktree,
            #  (b) a command writing a relative output file proves the tracked fix without
            #      leaking the relative output into caller's checkout.
            _write(repo, "bug.py", "def fixed():\n    return True\n")

            flag_still_fails = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "--root",
                    str(repo),
                    "--base",
                    base_sha,
                    "--base-fail-head-pass",
                    "test -f fixed.flag",
                    "--json",
                    "-",
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(flag_still_fails.returncode, 1)
            flag_receipt = json.loads(flag_still_fails.stdout)
            self.assertFalse(flag_receipt["base_fail_head_pass"]["passed"])
            self.assertNotEqual(flag_receipt["base_fail_head_pass"]["head_exit_code"], 0)

            rel_out_cmd = (
                f'{sys.executable} -c "from pathlib import Path; '
                "Path('leaked_side_effect.txt').write_text('x', encoding='utf-8'); "
                'import bug; assert bug.fixed()"'
            )
            isolated_ok = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "--root",
                    str(repo),
                    "--base",
                    base_sha,
                    "--base-fail-head-pass",
                    rel_out_cmd,
                    "--json",
                    "-",
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(isolated_ok.returncode, 0, isolated_ok.stderr)
            isolated_receipt = json.loads(isolated_ok.stdout)
            self.assertTrue(isolated_receipt["base_fail_head_pass"]["passed"])
            self.assertFalse((repo / "leaked_side_effect.txt").exists())

            wt_list = _git(repo, "worktree", "list", "--porcelain")
            self.assertEqual(wt_list.count("worktree "), 1, wt_list)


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
                "features/capped/A.tsx",
                "<View style={{ gap: 4 }} />;\n",
            )
            _write(
                cwd,
                "features/capped/B.tsx",
                "<View style={{ gap: 4 }} />;\n",
            )
            _write(
                cwd,
                "clients/nsh/features/bad/BadColor.tsx",
                '<View class="bg-surface" />;\n',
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
                            "capped": {"styles": 1, "layoutNumbers": 10, "overlaps": 0},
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

            # 6. Scoped feature totals include unchanged files in the affected feature bucket
            #    (unchanged A=1 + changed B=1 > ceiling 1 fails).
            capped = run_style("--files", "features/capped/B.tsx")
            self.assertNotEqual(capped.returncode, 0)
            self.assertIn('feature "capped" styles increased: 2 > 1', capped.stderr)

            # 7. Repo-prefixed `clients/nsh/...` resolves unambiguously and never prefers a nested decoy.
            prefixed_bad = run_style("--files", "clients/nsh/features/bad/BadColor.tsx")
            self.assertEqual(prefixed_bad.returncode, 1)
            self.assertIn("no-raw-color-literal", prefixed_bad.stderr)

            # 8. Nonexistent and outside-root paths fail closed (nonzero exit).
            missing = run_style("--files", "features/clean/DoesNotExist.tsx")
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn("does not exist", missing.stderr)

            outside = run_style("--files", "../outside.tsx")
            self.assertNotEqual(outside.returncode, 0)
            self.assertIn("escapes root", outside.stderr)

            # 9. Parent-directory symlink escaping NSH root fails closed.
            with tempfile.TemporaryDirectory() as outside_tmp:
                outside_dir = Path(outside_tmp)
                _write(outside_dir, "Escaped.tsx", '<View class="bg-surface" />;\n')
                (cwd / "features/escaped-link").symlink_to(outside_dir, target_is_directory=True)
                symlink_escape = run_style("--files", "features/escaped-link/Escaped.tsx")
                self.assertNotEqual(symlink_escape.returncode, 0)
                self.assertIn("escapes root via symlink", symlink_escape.stderr)

    def test_nsh_token_files_plan_and_enforce_sync_nsh_tokens_red_to_green(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            for rel in (
                "scripts/sync-nsh-tokens.mjs",
                "packages/ui-tokens/tokens.json",
                "packages/ui-tokens/scripts/nsh-export.mts",
                "packages/ui-tokens/src/theme.ts",
                "packages/ui-tokens/src/generated/theme-defaults.ts",
                "packages/ui-tokens/src/generated/palette.ts",
                "clients/nsh/nsh.json",
                "clients/nsh/theme.json",
                "clients/nsh/ui-kit/tokens.ts",
                "clients/nsh/ui-kit/desktopTokens.ts",
            ):
                src = ROOT / rel
                dst = repo / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes(src.read_bytes())

            for token_path in (
                "clients/nsh/theme.json",
                "clients/nsh/ui-kit/tokens.ts",
                "clients/nsh/ui-kit/desktopTokens.ts",
                "clients/nsh/nsh.json",
                "scripts/sync-nsh-tokens.mjs",
                "clients/gui/scripts/sync-nsh-tokens.mjs",
                "packages/ui-tokens/tokens.json",
            ):
                with self.subTest(token_path=token_path):
                    planned = vt.plan_commands(
                        repo, [token_path], base_ref="main", base_sha="0" * 40, dry_run=False
                    )
                    by_id = {item["id"]: item for item in planned}
                    self.assertIn("nsh-token-sync", by_id)
                    self.assertEqual(
                        by_id["nsh-token-sync"]["cmd"],
                        ["node", "scripts/sync-nsh-tokens.mjs", "--check"],
                    )
                    self.assertNotIn("rust-check", by_id)

            unrelated = vt.plan_commands(
                repo, ["clients/nsh/README.md"], base_ref="main", base_sha="0" * 40, dry_run=False
            )
            self.assertNotIn("nsh-token-sync", {item["id"] for item in unrelated})

            # Red-to-green proof without packages/ui-tokens/dist/:
            # 1. Direct edit to clients/nsh/theme.json (PR #753 escape) fails immediately.
            theme_file = repo / "clients/nsh/theme.json"
            original_theme = theme_file.read_text(encoding="utf-8")
            drifted_theme = json.loads(original_theme)
            drifted_theme["cssVars"]["theme"]["rogue-escape-var"] = "1"
            theme_file.write_text(json.dumps(drifted_theme, indent=2) + "\n", encoding="utf-8")

            token_sync_cmd = next(
                item
                for item in vt.plan_commands(
                    repo,
                    ["clients/nsh/theme.json"],
                    base_ref="main",
                    base_sha="0" * 40,
                    dry_run=False,
                )
                if item["id"] == "nsh-token-sync"
            )
            red = vt.execute_commands(repo, [token_sync_cmd], dry_run=False)[0]
            self.assertNotEqual(red["exit_code"], 0)
            self.assertIn("Regenerate theme.json", "\n".join(red["stderr_tail"]))

            # 2. Restoring clients/nsh/theme.json turns the guard green.
            theme_file.write_text(original_theme, encoding="utf-8")
            green = vt.execute_commands(repo, [token_sync_cmd], dry_run=False)[0]
            self.assertEqual(green["exit_code"], 0, green["stderr_tail"])

    def test_host_unknown_outcome_files_plan_and_enforce_red_to_green_with_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_repo(Path(tmp))
            for scope_dir in (
                "clients/gui/renderer/src",
                "clients/gui/packages/runtime-client",
                "clients/gui/packages/client/src",
                "core/host/src/gateway",
                "core/app-server/src",
            ):
                (repo / scope_dir).mkdir(parents=True, exist_ok=True)

            guard_dst = repo / "clients/gui/scripts/unknown-outcome-sources.test.mjs"
            guard_dst.parent.mkdir(parents=True, exist_ok=True)
            guard_dst.write_bytes(
                (ROOT / "clients/gui/scripts/unknown-outcome-sources.test.mjs").read_bytes()
            )
            (repo / "clients/gui/scripts/unknown-outcome-baseline.json").write_text(
                "{}\n", encoding="utf-8"
            )

            for trigger_path in (
                "core/host/src/gateway/session.rs",
                "core/app-server/src/lib.rs",
                "clients/gui/scripts/unknown-outcome-sources.test.mjs",
                "clients/gui/scripts/unknown-outcome-baseline.json",
            ):
                with self.subTest(trigger_path=trigger_path):
                    planned = vt.plan_commands(
                        repo, [trigger_path], base_ref="main", base_sha="0" * 40, dry_run=False
                    )
                    ids = [item["id"] for item in planned]
                    self.assertEqual(ids.count("host-unknown-outcome-sources"), 1)
                    by_id = {item["id"]: item for item in planned}
                    self.assertEqual(
                        by_id["host-unknown-outcome-sources"]["cmd"],
                        ["node", "clients/gui/scripts/unknown-outcome-sources.test.mjs"],
                    )

            # Multiple matching files plan the guard once without duplicates.
            multi = vt.plan_commands(
                repo,
                [
                    "core/host/src/gateway/session.rs",
                    "clients/gui/scripts/unknown-outcome-sources.test.mjs",
                ],
                base_ref="main",
                base_sha="0" * 40,
                dry_run=False,
            )
            self.assertEqual(
                [item["id"] for item in multi].count("host-unknown-outcome-sources"), 1
            )

            for unrelated in (
                "core/engine/src/lib.rs",
                "core/host/Cargo.toml",
                "docs/development/testing.md",
                "clients/nsh/README.md",
            ):
                with self.subTest(unrelated=unrelated):
                    planned = vt.plan_commands(
                        repo, [unrelated], base_ref="main", base_sha="0" * 40, dry_run=False
                    )
                    self.assertNotIn(
                        "host-unknown-outcome-sources", {item["id"] for item in planned}
                    )

            # Red-to-green proof (<1s, zero Cargo builds):
            # 1. Unbaselined `submissionUnknown` in core/host/src/gateway/session.rs fails fast.
            session_file = _write(
                repo,
                "core/host/src/gateway/session.rs",
                'pub fn send_outcome() -> &\'static str {\n    "submissionUnknown"\n}\n',
            )
            guard_cmd = next(
                item
                for item in vt.plan_commands(
                    repo,
                    ["core/host/src/gateway/session.rs"],
                    base_ref="main",
                    base_sha="0" * 40,
                    dry_run=False,
                )
                if item["id"] == "host-unknown-outcome-sources"
            )
            red = vt.execute_commands(repo, [guard_cmd], dry_run=False)[0]
            self.assertNotEqual(red["exit_code"], 0)
            self.assertLess(red["duration_ms"], 5000)
            red_output = "\n".join([*red["stdout_tail"], *red["stderr_tail"]])
            self.assertIn("core/host/src/gateway/session.rs: 0 -> 1", red_output)

            # 2. Replacing with an explicit error code turns the guard green and appears in receipt.
            session_file.write_text(
                'pub fn send_outcome() -> &\'static str {\n    "explicit_error"\n}\n',
                encoding="utf-8",
            )
            green = vt.execute_commands(repo, [guard_cmd], dry_run=False)[0]
            self.assertEqual(green["exit_code"], 0, green["stderr_tail"])
            self.assertLess(green["duration_ms"], 5000)

            receipt_path = repo / "target/ci/verify-turn/test-receipt.json"
            rc = vt.main(
                [
                    "--root",
                    str(repo),
                    "--base",
                    "main",
                    "--files",
                    "core/host/src/gateway/session.rs",
                    "--dry-run",
                    "--json",
                    str(receipt_path),
                ]
            )
            self.assertEqual(rc, 0)
            receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            self.assertEqual(receipt["exit_code"], 0)
            self.assertIn(
                "host-unknown-outcome-sources",
                [entry["id"] for entry in receipt["commands_run"]],
            )


if __name__ == "__main__":
    unittest.main()
