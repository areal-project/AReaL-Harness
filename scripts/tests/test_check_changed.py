"""在独立仓库验证共享选检、完整失败收集和输入漂移。"""

from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("check_changed", ROOT / "scripts/check-changed.py")
checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checks)


class ChangedChecks(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"GITHUB_EVENT_PATH": ""}))
        self.directory = tempfile.TemporaryDirectory(prefix="areal-changed-check-")
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "AREAL_CI_CACHE_DIR": str(self.root / "target/isolated"),
                    "AREAL_CI_REPORT_HOOK": "",
                },
            )
        )
        self.git("init", "-q")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        (self.root / ".gitignore").write_text("target/\n__pycache__/\n")
        (self.root / "Makefile").write_text(
            "check-refs check-transitional check-rust-size check-public-hygiene:\n\t@true\n"
        )
        for name in ("source.rs", "delete.rs", "rename old.rs", "stage.rs", "mixed.rs"):
            (self.root / name).write_text("base\n")
        self.gui = self.root / "clients/gui"
        (self.gui / "scripts").mkdir(parents=True)
        self.manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        (self.gui / "scripts/test-manifest.json").write_text(json.dumps(self.manifest))
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD").strip()
        self.serial = 0

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, text=True)

    def plan(self, paths):
        return checks.ci_scope.build_plan(
            paths,
            {
                "baseRevision": self.base,
                "sourceRevision": self.base,
                "headRevision": self.base,
                "inputHash": checks.input_key(self.root, self.base),
            },
            self.manifest,
        )

    def item(self, name, dependencies=(), requires=()):
        return {
            "id": name,
            "command": [name],
            "group": "early",
            "dependsOn": list(dependencies),
            "requires": list(requires),
            "platforms": ["darwin", "linux"],
        }

    def execute(self, items, runner=None, key=None):
        plan = self.plan([])
        plan["items"] = items
        if key is not None:
            plan["source"]["inputHash"] = key
        self.serial += 1
        return checks.preflight.run_plan(
            plan,
            self.root,
            items,
            self.root / "target/ci" / str(self.serial),
            runner=runner or (lambda *a, **k: subprocess.CompletedProcess(a, 0)),
            capability_probe=lambda *args: set(),
        )

    def test_clean_push_receipt_reuses_only_complete_current_success(self):
        self.enterContext(patch.dict(os.environ, {"CI": "1", "GITHUB_ACTIONS": ""}))
        self.enterContext(patch.object(checks, "ROOT", self.root))
        self.enterContext(patch.object(checks, "ShadowReceipts", return_value=None))
        for name in checks.PUSH_SCRIPTS:
            path = self.root / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_text("fixture")
        self.git("add", ".")
        self.git("commit", "-qm", "scripts")
        self.git("commit", "--allow-empty", "-qm", "head")
        args = ["--phase", "push", "--base", self.base]
        tree = self.git("rev-parse", "HEAD^{tree}").strip()
        receipt = self.root / ".git/areal-verified-push" / (tree + ".json")
        passed = {"status": "passed", "overallStatus": "pending-full", "results": []}

        def execute(plan, root, selected, *a, **kw):
            self.assertTrue(selected)
            passed["results"] = [{"id": item["id"], "status": "passed"} for item in selected]
            return passed

        with (
            patch.object(checks.preflight, "run_plan", side_effect=execute) as runner,
            redirect_stdout(io.StringIO()) as log,
        ):
            self.assertEqual(checks.main([*args, "--plan"]), 0)
            self.assertFalse(receipt.exists())
            self.assertEqual(checks.main(args), 0)
            original = json.loads(receipt.read_text())
            self.assertEqual(original["tree_sha"], tree)
            self.assertEqual(original["head_sha"], self.git("rev-parse", "HEAD").strip())
            self.assertEqual(original["merge_base_sha"], self.base)
            self.assertEqual(original["passed_checks"], sorted(r["id"] for r in passed["results"]))
            self.assertEqual(checks.main(args), 0)
            self.assertIn("receipt hit", log.getvalue())
            self.assertEqual(
                checks.verified_push(self.root, original["head_sha"], self.base),
                (receipt.resolve(), self.base, len(original["passed_checks"])),
            )
            self.assertIsNone(checks.verified_push(self.root, original["head_sha"], "HEAD^"))
            for flag in ("CI", "GITHUB_ACTIONS"):
                with patch.dict(os.environ, {flag: "true"}):
                    self.assertIsNone(
                        checks.verified_push(self.root, original["head_sha"], self.base)
                    )
            runner.assert_called_once()
            runner.reset_mock()
            for change in [
                {"tree_sha": "0" * 40},
                {"head_sha": "0" * 40},
                {"merge_base_sha": "0" * 40},
                {"script_fingerprint": "old"},
                {"passed_checks": original["passed_checks"][1:]},
                {"passed_checks": "invalid"},
                {"created_at": 0},
                {"created_at": 10**12},
                {"created_at": None},
                None,
            ]:
                with self.subTest(change=change):
                    receipt.write_text("{" if change is None else json.dumps(original | change))
                    self.assertEqual(checks.main(args), 0)
                    runner.assert_called_once()
                    runner.reset_mock()
            (self.root / "untracked").touch()
            self.assertEqual(checks.main(args), 0)
            runner.assert_called_once()
            (self.root / "untracked").unlink()
            runner.reset_mock()
            (self.root / "scripts/ci-scope.py").write_text("edited")
            self.assertEqual(checks.main(args), 0)
            runner.assert_called_once()
            self.git("add", ".")
            self.git("commit", "-qm", "mutated")
            runner.reset_mock()
            self.assertEqual(checks.main(args), 0)
            runner.assert_called_once()
            self.assertNotEqual(self.git("rev-parse", "HEAD^{tree}").strip(), tree)

    def test_push_and_review_contracts_cover_gui_and_cache_inputs(self):
        for path in (
            "clients/gui/scripts/package-users.cjs",
            "clients/gui/scripts/test-manifest.json",
            "clients/gui/packages/workbench/assets/new.json",
            "core/trajectory/src/lib.rs",
            "core/host/src/schedule_store/schema.sql",
            "scripts/package.py",
        ):
            plan = self.plan([path])
            checks.add_push_tests(ROOT, plan)
            for phase in ("contracts", "push"):
                with self.subTest(path=path, phase=phase):
                    names = {i["id"] for i in checks.select_checks(plan, phase, {})}
                    self.assertTrue(
                        {
                            "core-cache-contracts",
                            "gui-types",
                            "gui-design-contracts",
                            "gui-health",
                            "portable:desktop",
                            "portable:ui",
                        }
                        <= names
                    )
                    self.assertEqual(
                        "gui-manifest-fast" in names, path.startswith("clients/gui/scripts/")
                    )
        self.assertNotIn("core-cache-contracts", self.push(["docs/guide.md"]))

    def test_shadow_existing_read_only_cache_and_late_write_failure(self):
        self.enterContext(patch.dict(os.environ, {"CI": "", "GITHUB_ACTIONS": ""}))
        cache = Path(os.environ["AREAL_CI_CACHE_DIR"])
        cache.mkdir(parents=True)
        item = self.item("format")
        plan = self.plan([])
        cache.chmod(0o555)
        try:
            if os.access(cache, os.W_OK):
                self.enterContext(
                    patch.object(tempfile, "NamedTemporaryFile", side_effect=PermissionError)
                )
            shadow = checks.ShadowReceipts(self.root, plan, [item])
            prediction = shadow.predict(item)
            self.assertEqual(prediction[0].parent, self.root / "target/ci/shadow-receipts")
            result = {"status": "passed", "completedAt": "now", "elapsedMs": 1}
            shadow.record(prediction, result)
            self.assertTrue(shadow.predict(item)[2])
            with patch.object(Path, "read_text", side_effect=PermissionError):
                self.assertFalse(shadow.predict(item)[2])
            with patch.object(os, "replace", side_effect=PermissionError):
                shadow.record(prediction, result)
            self.assertEqual(shadow.summary["evaluated"], 2)
        finally:
            cache.chmod(0o755)

    def test_shadow_receipts_always_execute_and_observe_false_skips(self):
        for package in ("app", "middle", "leaf"):
            crate = self.root / package
            (crate / "src").mkdir(parents=True)
            (crate / "src/lib.rs").write_text("")
            (crate / "Cargo.toml").write_text(f'[package]\nname="{package}"\nversion="0.1.0"\n')
        for package, child in [("app", "middle"), ("middle", "leaf")]:
            with (self.root / package / "Cargo.toml").open("a") as manifest:
                manifest.write(f'[dependencies]\n{child}={{path="../{child}"}}\n')
        (self.root / "Cargo.toml").write_text(
            '[workspace]\nmembers=["app", "middle", "leaf"]\nresolver="2"\n'
        )
        subprocess.run(["cargo", "generate-lockfile", "--offline"], cwd=self.root, check=True)
        items = [self.item("push-test:app"), self.item("gui-check")]
        items[1]["group"] = "gui-portable"
        calls = []

        def run(fail=False, **env):
            def runner(command, **kwargs):
                calls.append(command)
                return subprocess.CompletedProcess(
                    command, int(fail and command == ["push-test:app"])
                )

            plan = self.plan([])
            plan["items"] = items
            self.serial += 1
            output = self.root / "target/ci" / str(self.serial)
            with (
                patch.dict(os.environ, {"CI": "", "GITHUB_ACTIONS": "", **env}),
                redirect_stdout(io.StringIO()),
            ):
                observer = checks.ShadowReceipts(self.root, plan, items)
                self.assertIn("leaf/", observer.packages["app"])
                checks.preflight.run_plan(
                    plan, self.root, items, output, runner=runner, shadow=observer
                )
            self.assertEqual(len(calls), 2 * self.serial)
            return json.loads((output / "report.json").read_text())

        self.assertEqual(run()["shadowSummary"]["wouldSkipCount"], 0)
        second = run()
        self.assertEqual(second["shadowSummary"]["evaluated"], 2)
        self.assertEqual(second["shadowSummary"]["wouldSkipCount"], 2)
        self.assertEqual(
            second["shadowSummary"]["potentialSavedMs"],
            sum(r["elapsedMs"] for r in second["results"]),
        )
        receipt = second["results"][0]["shadowReceipt"]
        self.assertTrue(receipt["wouldSkip"])
        self.assertFalse(receipt["falseSkip"])
        failed = run(fail=True)
        self.assertEqual(failed["status"], "failed")
        self.assertTrue(failed["results"][0]["shadowReceipt"]["falseSkip"])
        self.assertEqual(failed["shadowSummary"]["falseSkipCount"], 1)
        self.assertFalse(run()["results"][0]["shadowReceipt"]["wouldSkip"])
        for name in ("leaf/src/lib.rs", "Cargo.lock", "clients/gui/pnpm-lock.yaml"):
            with (self.root / name).open("a") as stream:
                stream.write("# drift\n")
            result = run()["results"][int(name.endswith("yaml"))]
            self.assertFalse(result["shadowReceipt"]["wouldSkip"], name)
        receipts = self.root / "target/isolated/shadow-receipts"
        for flag in ("CI", "GITHUB_ACTIONS"):
            before = {file: file.read_bytes() for file in receipts.iterdir()}
            run(fail=True, **{flag: "true"})
            self.assertEqual(before, {file: file.read_bytes() for file in receipts.iterdir()})

    def test_shadow_scopes_follow_crate_dependencies_and_gui_comparison_base(self):
        self.enterContext(patch.dict(os.environ, {"CI": "", "GITHUB_ACTIONS": ""}))
        for crate in ("host", "engine", "protocol", "app-server"):
            directory = self.root / "core" / crate
            (directory / "src").mkdir(parents=True)
            (directory / "src/lib.rs").write_text("")
            deps = (
                ""
                if crate == "protocol"
                else '[dependencies]\nareal-protocol={path="../protocol"}\n'
            )
            (directory / "Cargo.toml").write_text(
                f'[package]\nname="areal-{crate}"\nversion="0.1.0"\n{deps}'
            )
        (self.root / "Cargo.toml").write_text('[workspace]\nmembers=["core/*"]\nresolver="2"\n')
        subprocess.run(["cargo", "generate-lockfile", "--offline"], cwd=self.root, check=True)
        plan = self.plan(["core/host/src/lib.rs"])
        host, engine = "push-test:areal-host", "push-test:areal-engine"
        selected = [
            i
            for i in plan["items"]
            if i["id"]
            in {
                "gui-check",
                "portable:ui",
                "rust-lint",
                "schema",
                "gui-health",
                "desktop-ipc-freeze",
                "gui-design-contracts",
            }
        ]
        self.assertEqual(len(selected), 7)
        selected.extend([self.item(host), self.item(engine)])

        def misses():
            observer = checks.ShadowReceipts(self.root, plan, selected)
            missing = set()
            for item in selected:
                prediction = observer.predict(item)
                result = {"status": "passed", "completedAt": "now", "elapsedMs": 1}
                observer.record(prediction, result)
                if not result["shadowReceipt"]["wouldSkip"]:
                    missing.add(item["id"])
            return missing

        self.assertEqual(len(misses()), len(selected))
        gui = {
            "gui-check",
            "portable:ui",
            "gui-health",
            "desktop-ipc-freeze",
            "gui-design-contracts",
        }
        rust = {host, engine, "rust-lint", "schema"}
        for path, expected in [
            ("core/host/src/lib.rs", {host, "rust-lint", "gui-health"}),
            ("core/app-server/src/server.rs", {"rust-lint", "gui-health"}),
            ("sdks/other.ts", set()),
            ("clients/gui/renderer/src/View.tsx", gui),
            ("core/protocol/src/lib.rs", rust),
            ("Cargo.lock", rust),
            (".config/nextest.toml", {host, engine}),
            ("schemas/example.json", gui | rust),
            ("clients/gui/packages/workbench/assets/skill.txt", gui | rust),
            (
                "clients/gui/scripts/fixtures/history-compat/111111111111111111111111/state/11111111-1111-4111-8111-111111111111.json",
                gui | rust,
            ),
            ("tests/fixtures/mcp-server.py", rust),
            ("scripts/install.py", rust),
        ]:
            file = self.root / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text("# changed\n" + (file.read_text() if file.exists() else ""))
            self.assertEqual(misses(), expected, path)
        self.git("commit", "-qm", "other", "--allow-empty")
        plan["comparisonBase"] = self.git("rev-parse", "HEAD").strip()
        self.assertEqual(misses(), gui - {"portable:ui"})

    def test_shadow_tracks_disk_and_index_inputs_independently(self):
        plan = self.plan(["core/host/src/lib.rs"])
        items = {item["id"]: item for item in plan["items"]}

        def digest(name):
            item = items[name]
            return checks.ShadowReceipts(self.root, plan, [item]).input_digest(item)

        (self.root / "guide.md").write_text("[source](delete.rs)")
        self.git("add", "guide.md")
        before = digest("docs")
        target = self.root / "delete.rs"
        target.write_text("content is not parsed")
        self.assertEqual(before, digest("docs"))
        target.unlink()
        self.assertNotEqual(before, digest("docs"))

        before = digest("workbench-core-boundary")
        (self.root / "services/workbench").mkdir(parents=True)
        self.assertNotEqual(before, digest("workbench-core-boundary"))

        module = "clients/gui/app/src/new.cjs"
        (self.root / module).parent.mkdir(parents=True)
        (self.root / module).write_text("module.exports = {}")
        before = digest("gui-health")
        self.git("add", module)
        self.assertNotEqual(before, digest("gui-health"))

        before = digest("gate-delta")
        (self.root / "stage.rs").write_text("staged")
        self.git("add", "stage.rs")
        (self.root / "stage.rs").write_text("base\n")
        self.assertNotEqual(before, digest("gate-delta"))

    def test_sibling_check_inputs_cover_transitive_reads(self):
        for name, paths in {
            "format": [
                ".prettierignore",
                ".editorconfig",
                ".prettierrc.cjs",
                "prettier.config.js",
                "rustfmt.toml",
                ".rustfmt.toml",
                "scripts/.ruff.toml",
                "examples/package.json",
                ".gitignore",
            ],
            "gui-manifest-fast": [
                "scripts/ci-gate.py",
                "scripts/dependency-audit.py",
                "scripts/check-docs.py",
                "scripts/ci-preflight.py",
                ".github/workflows/gui.yml",
                "Makefile",
            ],
            "workbench-core-boundary": ["services/workbench/package.json"],
            "architecture-boundary": [
                ".cargo/config.toml",
                "rust-toolchain.toml",
                "clients/cli/src/main.rs",
            ],
            "rust-lint": [
                ".clippy.toml",
                "tests/support/proxy.rs",
                "schemas/host.json",
                "clients/gui/packages/workbench/assets/skill.txt",
                "tests/fixtures/proxy/cert.pem",
            ],
            "gate-delta": ["scripts/check-journeys.py"],
        }.items():
            for path in paths:
                with self.subTest(name=name, path=path):
                    self.assertTrue(checks.check_input(name, path, None))

    def test_cross_worktree_receipts_bind_comparison_commit_and_head_equality(self):
        self.enterContext(patch.dict(os.environ, {"CI": "", "GITHUB_ACTIONS": ""}))
        linked = Path(self.enterContext(tempfile.TemporaryDirectory())) / "linked"
        self.git("worktree", "add", "-q", "--detach", str(linked), self.base)
        self.git("commit", "-qm", "second", "--allow-empty")
        second = self.git("rev-parse", "HEAD").strip()
        self.git("commit", "-qm", "third", "--allow-empty")
        head = self.git("rev-parse", "HEAD").strip()
        plan = self.plan(["core/host/src/lib.rs"])
        selected = [
            i for i in plan["items"] if i.get("requiresComparisonBase") or i["id"] == "format"
        ]
        names = {item["id"] for item in selected}
        self.assertTrue({"gate-delta", "gui-health", "gui-check", "desktop-ipc-freeze"} <= names)

        def observe(root, revision, base, record=False):
            plan["source"].update(headRevision=revision, sourceRevision=revision)
            plan["comparisonBase"] = base
            shadow = checks.ShadowReceipts(root, plan, selected)
            hits = set()
            for item in selected:
                prediction = shadow.predict(item)
                if prediction[2]:
                    hits.add(item["id"])
                if record:
                    shadow.record(
                        prediction, {"status": "passed", "completedAt": "now", "elapsedMs": 1}
                    )
            return hits

        self.assertEqual(observe(self.root, head, self.base, record=True), set())
        self.assertEqual(observe(linked, self.base, self.base), {"format"})
        self.assertEqual(observe(self.root, head, second), {"format"})
        self.assertEqual(observe(self.root, head, "HEAD~2"), names)

    def test_cli_runtime_and_static_shadow_inputs(self):
        packages = {
            "areal-cli": {"clients/cli/", "core/host/", "core/server/"},
            "areal-runtime": {"runtime/daemon/", "runtime/protocol/"},
            "areal-runtime-fs": {"runtime/fs-helper/"},
            "areal-runtime-exec-native": {"runtime/exec-native/"},
        }
        for name in ("push-test:areal-cli", "push-build:cli-runtime"):
            with patch.object(sys, "platform", "linux"):
                crates = checks.crate_inputs(name, packages)
            for directory in set().union(*packages.values()):
                self.assertTrue(checks.check_input(name, directory + "src/lib.rs", crates))
            self.assertFalse(checks.check_input(name, "clients/gui/app/src/test.ts", crates))
            self.assertTrue(checks.check_input(name, "Cargo.lock", crates))
            self.assertTrue(checks.check_input(name, "rust-toolchain.toml", crates))
            for path in (
                "schemas/core.json",
                "tests/fixtures/mcp-server.py",
                "tests/support/proxy.rs",
                "clients/gui/packages/workbench/client/index.ts",
                "scripts/install.py",
                "scripts/core-cache.py",
                "clients/client-core/src/lib.rs",
                "core/config/Cargo.toml",
            ):
                with self.subTest(name=name, path=path):
                    self.assertTrue(checks.check_input(name, path, crates))
        for name, path in {
            "workflow": ".github/workflows/ci.yml",
            "docs": "docs/development/testing.md",
            "architecture-boundary": "schemas/architecture-manifest.json",
            "journey-registry": "clients/gui/scripts/journey-manifest.json",
            "gate-delta": "clients/gui/bundle-budget.json",
            "host-protocol": "core/protocol/src/lib.rs",
            "gui-manifest-fast": "scripts/tests/test_ci_contracts.py",
        }.items():
            self.assertTrue(checks.check_input(name, path, None), name)
            self.assertEqual(
                checks.check_input(name, "scripts/unrelated.py", None),
                name in {"gui-manifest-fast", "gate-delta"},
                name,
            )

    def test_terminal_report_hook_is_local_and_best_effort(self):
        hook = self.root / "target/hook with spaces"
        hook.parent.mkdir()
        hook.write_text('#!/bin/sh\nprintf "%s" "$1" > "$0.out"\nexit 7\n')
        hook.chmod(0o755)
        output = Path(str(hook) + ".out")
        with (
            patch.object(checks, "ROOT", self.root),
            patch.dict(
                os.environ, {"AREAL_CI_REPORT_HOOK": str(hook), "CI": "", "GITHUB_ACTIONS": ""}
            ),
            redirect_stdout(io.StringIO()),
        ):

            def run():
                self.assertEqual(checks.main(["--base", self.base, "--phase", "push"]), 0)

            run()
            path = Path(output.read_text())
            self.assertEqual(path.name, "report.json")
            report = json.loads(path.read_text())
            self.assertEqual(report["status"], "passed")
            self.assertEqual(report["selectedRequired"], ["push-guardrails"])
            output.unlink()
            for flag in ("CI", "GITHUB_ACTIONS"):
                with patch.dict(os.environ, {flag: "true"}):
                    run()
                    self.assertFalse(output.exists())
            hook.unlink()
            run()

    def test_smoke_starts_only_after_matching_build_identity(self):
        for code in (0, 1):
            with self.subTest(doctor_exit=code):
                calls = []
                item = self.item("source-gui-smoke")
                item["group"] = "smoke"

                def runner(command, **kwargs):
                    calls.append(command)
                    if "doctor" in command:
                        Path(command[-1]).write_text(json.dumps({"passed": code == 0}))
                        return subprocess.CompletedProcess(command, code)
                    return subprocess.CompletedProcess(command, 0)

                with patch.object(
                    checks.preflight,
                    "environment",
                    return_value={"AREAL_CORE_BIN": "/fixture/areal"},
                ):
                    report = self.execute([item], runner=runner)
                self.assertIn("doctor", calls[0])
                self.assertEqual(len(calls), 2 if code == 0 else 1)
                self.assertEqual(
                    report["results"][0]["status"], "passed" if code == 0 else "failed"
                )
                self.assertTrue(Path(report["results"][0]["startupReport"]).is_file())

    def test_merge_base_diff_keeps_every_worktree_state_and_both_rename_paths(self):
        (self.root / "source.rs").write_text("committed\n")
        self.git("add", "source.rs")
        self.git("commit", "-qm", "branch")
        (self.root / "stage.rs").write_text("staged\n")
        (self.root / "mixed.rs").write_text("staged\n")
        self.git("add", "stage.rs", "mixed.rs")
        (self.root / "mixed.rs").write_text("unstaged\n")
        (self.root / "delete.rs").unlink()
        self.git("mv", "rename old.rs", "rename new.rs")
        (self.root / "未跟踪\nfile.rs").write_text("new\n")
        self.assertEqual(
            checks.changed_paths(self.root, self.base),
            sorted(
                [
                    "source.rs",
                    "stage.rs",
                    "mixed.rs",
                    "delete.rs",
                    "rename old.rs",
                    "rename new.rs",
                    "未跟踪\nfile.rs",
                ]
            ),
        )

    def test_shared_and_unknown_code_keep_behavior_budget_native_and_every_smoke(self):
        for path in (
            "schemas/areal-core-v1.json",
            "core/protocol/src/lib.rs",
            "Cargo.lock",
            "Makefile",
            "unmapped/new-driver.ts",
        ):
            with self.subTest(path=path):
                names = {item["id"] for item in self.plan([path])["items"]}
                self.assertTrue(
                    {
                        "rust-lint",
                        "rust-tests:engine-1",
                        "rust-tests:engine-2",
                        "rust-tests:engine-3",
                        "rust-tests:engine-4",
                        "rust-tests:host-1",
                        "rust-tests:host-2",
                        "rust-tests:runtime",
                        "portable:bundle",
                        "native-replay",
                        "legacy-native-access",
                        "relay-contracts",
                    }
                    <= names
                )
                self.assertTrue(
                    {entry["script"] for entry in self.manifest if entry.get("ciSmoke")}
                    <= {name.removeprefix("smoke:") for name in names if name.startswith("smoke:")}
                )
        self.assertEqual(
            self.plan(["unmapped/new-driver.ts"])["fallbackPaths"], ["unmapped/new-driver.ts"]
        )

    def test_design_markdown_selects_health_without_expensive_gui_lanes(self):
        for path in ("design/README.md", "clients/gui/design-system/automation.md"):
            names = {item["id"] for item in self.plan([path])["items"]}
            self.assertIn("gui-health", names)
            self.assertFalse(
                any(name.startswith(("smoke:", "portable:", "macos:")) for name in names)
            )
            self.assertNotIn("relay-contracts", names)
        self.assertNotIn(
            "gui-health", {item["id"] for item in self.plan(["docs/guide.md"])["items"]}
        )

    def test_interrupted_selection_preserves_local_obligations_not_unselected_or_remote(self):
        plan = self.plan([])
        plan["items"] = [self.item(name) for name in ("done", "unfinished", "unselected", "remote")]
        plan["items"][-1]["platforms"] = ["darwin"]
        report = {
            "kind": "verification-report",
            "identity": {"headRevision": self.base},
            "platform": "linux",
            "status": "running",
            "startedAt": "2026-01-01T00:00:00Z",
            "selectedRequired": ["done", "unfinished", "remote"],
            "pendingRequired": ["unselected"],
            "remoteRequired": ["remote"],
            "results": [{"id": "done", "status": "passed"}],
        }
        path = self.root / "target/ci/preflight/interrupted/report.json"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(report))
        self.assertEqual(
            checks.failure_checks(plan, self.root, platform="linux"), {"unfinished": [str(path)]}
        )
        self.assertEqual(checks.failure_checks(plan, self.root, platform="darwin"), {})
        report["status"] = "passed"
        path.write_text(json.dumps(report))
        self.assertEqual(checks.failure_checks(plan, self.root, platform="linux"), {})
        report["status"] = "running"
        report["results"].append({"id": "unfinished", "status": "passed"})
        path.write_text(json.dumps(report))
        self.assertEqual(checks.failure_checks(plan, self.root, platform="linux"), {})

    def test_real_interruption_persists_selection_before_first_command(self):
        plan = self.plan([])
        plan["items"] = [self.item("first"), self.item("remaining"), self.item("unselected")]
        output = self.root / "target/ci/preflight/interrupted"

        def interrupt(*args, **kwargs):
            raise KeyboardInterrupt()

        with self.assertRaises(KeyboardInterrupt):
            checks.preflight.run_plan(
                plan,
                self.root,
                plan["items"][:2],
                output,
                runner=interrupt,
                platform="linux",
            )
        saved = json.loads((output / "report.json").read_text())
        self.assertEqual(saved["selectedRequired"], ["first", "remaining"])
        self.assertEqual(saved["status"], "running")
        self.assertEqual(
            set(checks.failure_checks(plan, self.root, platform="linux")), {"first", "remaining"}
        )

    def test_legacy_interrupted_report_requires_matching_saved_plan(self):
        plan = self.plan([])
        plan["items"] = [self.item("remaining"), self.item("unselected")]
        report = {
            "identity": {"planHash": plan["planHash"], **plan["source"]},
            "platform": "linux",
            "status": "running",
            "pendingRequired": ["unselected"],
            "results": [],
            "remoteRequired": [],
        }
        path = self.root / "report.json"
        self.assertEqual(checks.unfinished_checks(report, path, plan, "linux"), [])
        (self.root / "plan.json").write_text(json.dumps(plan))
        self.assertEqual(checks.unfinished_checks(report, path, plan, "linux"), ["remaining"])
        report["identity"]["baseRevision"] = "other"
        with self.assertRaisesRegex(ValueError, "identity differs"):
            checks.unfinished_checks(report, path, plan, "linux")

    def test_child_failure_is_not_misreported_as_missing_coverage(self):
        for mode in ("failure", "missing", "duplicate", "identity"):
            with self.subTest(mode=mode):
                item = self.item("children")
                item["expectedTests"] = {sys.platform: ["a", "b"]}

                def runner(command, cwd, env):
                    if "AREAL_PORTABLE_TEST_REPORT" not in env:
                        return subprocess.CompletedProcess(command, 0)
                    output = Path(env["AREAL_PORTABLE_TEST_REPORT"])
                    plan = json.loads((output.parent.parent / "plan.json").read_text())
                    detail = {
                        "planHash": plan["planHash"],
                        "itemId": item["id"],
                        "sourceRevision": plan["source"]["sourceRevision"],
                        "ciRunId": os.environ.get("GITHUB_RUN_ID"),
                        "ciAttempt": os.environ.get("GITHUB_RUN_ATTEMPT"),
                        "status": "failed",
                        "passed": False,
                        "results": [
                            {"script": "a", "status": "passed", "passed": True},
                            {"script": "b", "status": "failed", "passed": False},
                        ],
                    }
                    if mode == "missing":
                        detail["results"].pop()
                    elif mode == "duplicate":
                        detail["results"][1]["script"] = "a"
                    elif mode == "identity":
                        detail["sourceRevision"] = "stale"
                    output.write_text(json.dumps(detail))
                    return subprocess.CompletedProcess(command, 1)

                report = self.execute(
                    [item, self.item("consumer", ("children",)), self.item("independent")],
                    runner=runner,
                )
                result = report["results"][0]
                if mode == "failure":
                    self.assertEqual(result["reason"], "runner child tests failed")
                    self.assertEqual(result["failedScripts"], ["b"])
                elif mode == "identity":
                    self.assertIn("identity differs", result["reason"])
                else:
                    self.assertIn("required test set", result["reason"])
                self.assertEqual(report["results"][1]["status"], "blocked")
                self.assertEqual(report["results"][2]["status"], "passed")

    def test_staged_change_cancelled_in_worktree_remains_selected(self):
        original = checks.input_key(self.root, self.base)
        (self.root / "source.rs").write_text("staged-only\n")
        self.git("add", "source.rs")
        (self.root / "source.rs").write_text("base\n")
        self.assertEqual(checks.changed_paths(self.root, self.base), ["source.rs"])
        self.assertNotEqual(checks.input_key(self.root, self.base), original)
        self.assertTrue(self.plan(["source.rs"])["items"])

    def change_index_only(self):
        content = (self.root / "source.rs").read_bytes()
        blob = (
            subprocess.check_output(
                ["git", "hash-object", "-w", "--stdin"], cwd=self.root, input=b"index-only\n"
            )
            .decode()
            .strip()
        )
        self.git("update-index", "--cacheinfo", f"100644,{blob},source.rs")
        self.assertEqual((self.root / "source.rs").read_bytes(), content)

    def test_index_only_drift_marks_every_required_item_invalidated_without_execution(self):
        key = checks.input_key(self.root, self.base)
        self.change_index_only()
        result = self.execute(
            [self.item("a"), self.item("b")],
            key=key,
            runner=lambda *a, **k: self.fail("invalid inputs cannot execute"),
        )
        self.assertEqual(result["status"], "invalidated")
        self.assertEqual(
            [item["status"] for item in result["results"]], ["invalidated", "invalidated"]
        )

    def test_docs_do_not_require_gui_but_gui_requires_production_budget_and_interactions(self):
        docs = self.plan(["docs/features.md"])
        self.assertFalse(
            any(item["group"] in checks.ci_scope.WORKFLOW_GROUPS["gui"] for item in docs["items"])
        )
        self.assertIn("docs", {item["id"] for item in docs["items"]})
        gui = self.plan(["clients/gui/renderer/src/Composer.tsx"])
        self.assertTrue(
            {"portable:bundle", "gui-types", "smoke:test:composer"}
            <= {item["id"] for item in gui["items"]}
        )
        self.assertIn(
            "scripts", {item["id"] for item in self.plan(["scripts/ci-scope.py"])["items"]}
        )

    def test_relay_service_alone_cannot_skip_pinned_transport_and_authorization(self):
        self.assertTrue(checks.ci_scope.applicable("gui", ["services/remote-relay/src/server.mjs"]))
        plan = self.plan(["services/remote-relay/src/server.mjs"])
        relay = next(item for item in plan["items"] if item["id"] == "relay-contracts")
        self.assertIn("node-24.22.1", relay["requires"])
        self.assertEqual(relay["command"][-1], "test:remote-relay")

    def test_relay_scripts_stay_out_of_portable_with_shared_node(self):
        plan = self.plan(["clients/gui/renderer/src/Composer.tsx"])
        items = {item["id"]: item for item in plan["items"]}
        for scripts in items["gui-portable"]["expectedTests"].values():
            self.assertIn("test:ci-budget-counterexample", scripts)
            self.assertNotIn("test:relay-service", scripts)
            self.assertNotIn("test:remote-relay", scripts)
        for name in ("test:relay-service", "test:remote-relay"):
            entry = next(entry for entry in self.manifest if entry["script"] == name)
            self.assertEqual(set(entry["requires"]), {"gui-build", "openssl", "node-24.22.1"})

    def test_plan_resolves_base_without_executing_and_records_full_pending_scope(self):
        (self.root / "docs").mkdir()
        (self.root / "docs/new.md").write_text("Documentation fixture\n")
        output = io.StringIO()
        with (
            patch.object(checks, "ROOT", self.root),
            patch.object(checks.preflight, "run_plan", side_effect=AssertionError("plan only")),
            redirect_stdout(output),
        ):
            self.assertEqual(checks.main(["--base", self.base, "--plan"]), 0)
        value = json.loads(output.getvalue())
        self.assertEqual(value["plan"]["source"]["baseRevision"], self.base)
        self.assertEqual(value["plan"]["source"]["headRevision"], self.base)
        self.assertEqual(value["plan"]["paths"], ["docs/new.md"])
        self.assertEqual(
            value["plan"]["source"]["inputHash"], checks.input_key(self.root, self.base)
        )

    def test_empty_selection_is_explicit_and_still_rechecks_inputs(self):
        self.assertEqual(self.execute([])["results"], [])
        key = checks.input_key(self.root, self.base)
        (self.root / "source.rs").write_text("after planning\n")
        self.assertEqual(self.execute([], key=key)["status"], "invalidated")

    def test_empty_plan_index_only_drift_cannot_report_green(self):
        key = checks.input_key(self.root, self.base)
        self.change_index_only()
        self.assertEqual(self.execute([], key=key)["status"], "invalidated")

    def test_native_capability_omission_blocks_instead_of_selecting_a_smaller_green_set(self):
        calls = []
        result = self.execute(
            [self.item("native-in-wrong-lane", requires=("native-runtime",))],
            runner=lambda *a, **k: calls.append(a),
        )
        self.assertEqual(calls, [])
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["results"][0]["status"], "blocked")
        self.assertEqual(result["results"][0]["missingRequirements"], ["native-runtime"])

    def test_independent_failures_are_collected_and_only_real_dependencies_block(self):
        calls = []

        def runner(command, **kwargs):
            calls.append(command[0])
            return subprocess.CompletedProcess(command, 7 if command == ["a"] else 0)

        report = self.execute([self.item("a"), self.item("b"), self.item("c", ("a",))], runner)
        self.assertEqual(calls, ["a", "b"])
        self.assertEqual(
            [item["status"] for item in report["results"]], ["failed", "passed", "blocked"]
        )
        saved = json.loads((self.root / "target/ci/1/report.json").read_text())
        self.assertEqual(saved["results"][0]["exitCode"], 7)

    def history_report(self, name, revision, status, timestamp, platform="darwin"):
        path = self.root / "target/ci/failures" / name / "report.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps(
                {
                    "kind": "verification-report",
                    "identity": {"headRevision": revision},
                    "platform": platform,
                    "startedAt": timestamp,
                    "results": [
                        {"id": "smoke:test:composer", "status": status, "completedAt": timestamp}
                    ],
                }
            )
        )
        return path

    def test_failure_selection_uses_current_branch_and_latest_result_per_platform(self):
        self.history_report("merged", self.base, "failed", "2026-01-01T01:00:00Z")
        (self.root / "source.rs").write_text("branch\n")
        self.git("commit", "-am", "branch")
        head = self.git("rev-parse", "HEAD").strip()
        plan = self.plan(["clients/gui/renderer/src/Composer.tsx"])
        plan["source"]["headRevision"] = head
        self.assertEqual(checks.failure_checks(plan, self.root), {})
        failed = self.history_report("failed", head, "failed", "2026-01-01T02:00:00Z")
        self.assertEqual(
            checks.failure_checks(plan, self.root), {"smoke:test:composer": [str(failed)]}
        )
        self.history_report("other-platform-pass", head, "passed", "2026-01-01T03:00:00Z", "linux")
        self.assertIn("smoke:test:composer", checks.failure_checks(plan, self.root))
        self.history_report("passed", head, "passed", "2026-01-01T04:00:00Z")
        self.assertEqual(checks.failure_checks(plan, self.root), {})
        invalidated = self.history_report("invalidated", head, "passed", "2026-01-01T04:30:00Z")
        value = json.loads(invalidated.read_text())
        value["status"] = "invalidated"
        invalidated.write_text(json.dumps(value))
        self.assertEqual(
            checks.failure_checks(plan, self.root), {"smoke:test:composer": [str(invalidated)]}
        )
        foreign = self.history_report("foreign", "f" * 40, "failed", "2026-01-01T05:00:00Z")
        self.assertEqual(
            checks.failure_checks(plan, self.root), {"smoke:test:composer": [str(invalidated)]}
        )
        with self.assertRaisesRegex(ValueError, "outside the current branch"):
            checks.failure_checks(plan, self.root, [foreign])
        (self.root / "source.rs").write_text("next revision\n")
        self.git("commit", "-am", "next revision")
        next_head = self.git("rev-parse", "HEAD").strip()
        plan["source"]["headRevision"] = next_head
        current = self.history_report(
            "current-failure", next_head, "failed", "2026-01-01T06:00:00Z"
        )
        self.history_report("late-ancestor-pass", head, "passed", "2026-01-01T07:00:00Z")
        self.assertEqual(
            checks.failure_checks(plan, self.root), {"smoke:test:composer": [str(current)]}
        )

    def test_fast_selection_adds_failed_smoke_and_build_dependencies_without_full_suite(self):
        plan = self.plan(["clients/gui/renderer/src/Composer.tsx"])
        selected = checks.select_checks(
            plan, "commit", {"smoke:test:composer": ["failure/report.json"]}
        )
        names = {item["id"] for item in selected}
        self.assertTrue(
            {
                "gui-types",
                "portable:bundle",
                "smoke:test:composer",
                "gui-core-build",
                "portable:renderer",
                "portable:desktop",
            }
            <= names
        )
        self.assertNotIn("macos:renderer", names)
        self.assertNotIn("smoke:test:model-selection-core", names)
        self.assertNotIn("core-contracts", names)
        for item in selected:
            self.assertTrue(set(item["dependsOn"]) <= names)
        self.assertTrue(
            {"smoke:test:model-selection-core", "smoke:test:model-selection-defaults"}
            <= {item["id"] for item in plan["items"]}
        )
        self.assertEqual(checks.select_checks(plan, "full", {}), plan["items"])

    def test_gate_delta_uses_comparison_base_on_commit_and_push(self):
        for path in (
            "src/tests.rs",
            "clients/gui/bundle-budget.json",
            "clients/gui/scripts/reading-stream-p0.test.mjs",
        ):
            plan = checks.ci_scope.build_plan(
                [path],
                {"baseRevision": "not-the-comparison"},
                self.manifest,
                comparison_base=self.base,
            )
            for phase in ("commit", "push"):
                by_id = {item["id"]: item for item in checks.select_checks(plan, phase, {})}
                gate = by_id["gate-delta"]
                self.assertEqual(gate["group"], "early")
                self.assertTrue(gate["requiresComparisonBase"])
                self.assertEqual(
                    gate["command"], ["python3", "scripts/check-gate-delta.py", "--base", self.base]
                )
        self.assertNotIn("gate-delta", [i["id"] for i in self.plan(["docs/new.md"])["items"]])
        plan = checks.ci_scope.build_plan(
            ["src/tests.rs"], {"baseRevision": self.base}, self.manifest, comparison_base=None
        )
        gate = next(i for i in plan["items"] if i["id"] == "gate-delta")
        self.assertTrue(gate["requiresComparisonBase"])
        self.assertNotIn(self.base, gate["command"])

    def test_push_checks_real_manifest_only_for_inventory_or_classification_changes(self):
        for path in (
            "clients/gui/package.json",
            "clients/gui/scripts/support/manifest-requirements.mts",
            "scripts/ci-scope.py",
            "scripts/tests/test_ci_contracts.py",
            "scripts/tests/test_architecture_journeys.py",
        ):
            with self.subTest(path=path):
                selected = checks.select_checks(self.plan([path]), "push", {})
                commands = {item["id"]: item["command"] for item in selected}
                self.assertEqual(commands["gui-manifest-fast"], ["make", "gui-manifest-fast"])
                self.assertIn("manifest", commands)

    def test_push_propagates_manifest_failure(self):
        with (self.root / "Makefile").open("a") as stream:
            stream.write("gui-manifest-fast:\n\t@exit 7\n")
        module = self.root / "scripts/tests/test_core_cache.py"
        module.parent.mkdir(parents=True)
        module.write_text(
            "import unittest\nclass Cache(unittest.TestCase):\n    def test_fixture(self): pass\n"
        )
        plan = self.plan(["clients/gui/scripts/test-manifest.json"])
        item = next(i for i in plan["items"] if i["id"] == "gui-manifest-fast")
        plan["items"] = [dict(item, requires=[])]
        with (
            patch.object(checks, "ROOT", self.root),
            patch.object(checks.ci_scope, "repository_plan", return_value=plan),
            redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(checks.main(["--base", self.base, "--phase", "push"]), 1)
        report = json.loads(
            next((self.root / "target/ci/changed").glob("*/report.json")).read_text()
        )
        self.assertEqual(report["progress"]["failed"], ["gui-manifest-fast"])
        self.assertIn("core-cache-contracts", report["progress"]["passed"])

    def test_push_selects_bundle_budget_for_gui_renderer_diffs_only(self):
        gui_cases = (
            ["clients/gui/renderer/src/Sidebar.tsx"],
            ["clients/gui/packages/ui-web/src/components/button/button.tsx"],
            ["clients/gui/bundle-budget.json"],
            ["clients/gui/scripts/bundle-budget.mjs"],
            ["clients/gui/scripts/bundle-analysis.mjs"],
            ["clients/gui/pnpm-lock.yaml"],
            ["schemas/provider-config/index.ts"],
            ["design/tokens/tokens.json"],
            ["clients/gui/renderer/src/Composer.tsx", "core/host/src/lib.rs"],
            [
                "clients/gui/packages/browser-data/acceptance/PLAN.md",
                "clients/gui/renderer/src/Sidebar.tsx",
            ],
        )
        for paths in gui_cases:
            with self.subTest(gui_paths=paths):
                selected = self.push(paths)
                self.assertEqual(
                    selected["portable:bundle"]["command"],
                    ["node", "clients/gui/scripts/bundle-budget.mjs", "--check"],
                )
                self.assertTrue(
                    {"portable:desktop", "portable:ui", "portable:renderer", "portable:bundle"}
                    <= selected.keys()
                )
                ids = list(selected)
                self.assertLess(ids.index("portable:renderer"), ids.index("portable:bundle"))

        non_gui_cases = (
            ["core/engine/src/lib.rs"],
            ["core/host/src/server.rs"],
            ["clients/cli/src/main.rs"],
            ["docs/features.md"],
            ["scripts/check-changed.py"],
            ["services/remote-relay/src/server.mjs"],
            ["core/engine/tests/http_model.rs"],
            ["core/host/tests/fixture.rs"],
            ["clients/cli/tests/host_lifecycle.rs"],
            ["clients/gui/packages/browser-data/acceptance/PLAN.md"],
            ["packages/browser-automation/README.md"],
            ["clients/nsh/features/side/sideController.ts"],
            ["clients/nsh/ext/areal-nsh-native/src/auth.rs"],
        )
        for paths in non_gui_cases:
            with self.subTest(non_gui_paths=paths):
                selected = self.push(paths)
                self.assertFalse({"portable:bundle", "portable:renderer"} & selected.keys())

        renamed = self.plan(["scripts/other.py"])
        renamed["safetyPaths"] = ["scripts/other.py", "clients/gui/renderer/src/Removed.tsx"]
        renamed_ids = {i["id"] for i in checks.select_checks(renamed, "push", {})}
        self.assertIn("portable:bundle", renamed_ids)
        self.assertTrue({"portable:bundle", "portable:renderer"} <= checks.GUI_CHECKS)
        for name in ("portable:bundle", "portable:renderer"):
            self.assertTrue(checks.check_input(name, "clients/gui/renderer/src/App.tsx", None))
            self.assertFalse(checks.check_input(name, "core/host/src/lib.rs", None))

    def test_push_catches_over_budget_renderer_and_gates_receipt_reuse(self):
        self.enterContext(patch.dict(os.environ, {"CI": "", "GITHUB_ACTIONS": ""}))
        (self.root / ".gitignore").write_text("target/\n__pycache__/\nclients/gui/renderer/dist/\n")
        for name in checks.PUSH_SCRIPTS:
            if name != "Makefile":
                path = self.root / name
                path.parent.mkdir(exist_ok=True, parents=True)
                path.write_text("fixture\n")
        (self.gui / "scripts/bundle-budget.mjs").write_text(
            (ROOT / "clients/gui/scripts/bundle-budget.mjs").read_text()
        )
        self.git("add", ".")
        self.git("commit", "-qm", "push fixture base")
        base = self.git("rev-parse", "HEAD").strip()

        src = self.gui / "renderer/src/Sidebar.tsx"
        src.parent.mkdir(parents=True, exist_ok=True)
        src.write_text("export const Sidebar = () => null;\n")
        budget_file = self.gui / "bundle-budget.json"

        def write_budget(cap):
            payload = {
                "schemaVersion": 1,
                "totalJsBytes": cap,
                "entries": {"index.html": cap},
                "lazyChunks": {},
                "forbiddenInitialModules": [],
            }
            budget_file.write_text(json.dumps(payload) + "\n")

        write_budget(10)
        self.git("add", "clients/gui/renderer/src/Sidebar.tsx", "clients/gui/bundle-budget.json")
        self.git("commit", "-qm", "over-budget renderer change")
        head = self.git("rev-parse", "HEAD").strip()
        dist = self.gui / "renderer/dist"
        (dist / "assets").mkdir(parents=True, exist_ok=True)
        js = b'console.log("over-budget-payload");\n'
        (dist / "assets/index.js").write_bytes(js)
        (dist / "index.html").write_text('<script type="module" src="/assets/index.js"></script>\n')
        sha = hashlib.sha256(js).hexdigest()
        analysis = {
            "schemaVersion": 1,
            "chunks": {
                "assets/index.js": {"name": "index", "sha256": sha, "imports": [], "modules": []}
            },
        }
        (dist / "bundle-analysis.json").write_text(json.dumps(analysis) + "\n")

        def run_push(rev):
            source = {
                "baseRevision": base,
                "sourceRevision": rev,
                "headRevision": rev,
                "inputHash": checks.input_key(self.root, base),
            }
            plan = checks.ci_scope.build_plan(
                ["clients/gui/renderer/src/Sidebar.tsx"], source, self.manifest, root=self.root
            )
            by_id = {item["id"]: item for item in plan["items"]}
            noop = [sys.executable, "-c", "pass"]
            plan["items"] = [
                dict(by_id["portable:renderer"], command=noop, dependsOn=[], requires=[]),
                dict(by_id["portable:bundle"], requires=[]),
            ]
            with (
                patch.object(checks, "ROOT", self.root),
                patch.object(checks.ci_scope, "repository_plan", return_value=plan),
                redirect_stdout(io.StringIO()),
            ):
                code = checks.main(["--base", base, "--phase", "push"])
            latest = sorted((self.root / "target/ci/changed").glob("*/report.json"))[-1]
            return code, json.loads(latest.read_text())

        code, report = run_push(head)
        self.assertEqual(code, 1)
        self.assertEqual(report["progress"]["failed"], ["portable:bundle"])
        self.assertIn("portable:renderer", report["progress"]["passed"])
        tree = self.git("rev-parse", "HEAD^{tree}").strip()
        self.assertFalse((self.root / ".git/areal-verified-push" / (tree + ".json")).exists())

        write_budget(1000)
        self.git("add", "clients/gui/bundle-budget.json")
        self.git("commit", "-qm", "within-budget renderer change")
        head = self.git("rev-parse", "HEAD").strip()
        code, passed_report = run_push(head)
        self.assertEqual(code, 0)
        self.assertIn("portable:bundle", passed_report["progress"]["passed"])

        src_ref = {"baseRevision": base, "sourceRevision": head, "headRevision": head}
        full_plan = checks.ci_scope.build_plan(
            ["clients/gui/bundle-budget.json", "clients/gui/renderer/src/Sidebar.tsx"],
            src_ref,
            self.manifest,
            root=self.root,
        )
        checks.prepare_push(self.root, full_plan)
        required = {item["id"] for item in checks.select_checks(full_plan, "push", {})}
        self.assertIn("portable:bundle", required)
        identity = checks.push_identity(self.root, full_plan)
        receipt = checks.receipt_path(self.root, identity["tree_sha"])
        checks.save_push_receipt(receipt, identity, base, required)
        self.assertEqual(
            checks.verified_push(self.root, head, base), (receipt.resolve(), base, len(required))
        )
        checks.save_push_receipt(receipt, identity, base, required - {"portable:bundle"})
        self.assertIsNone(checks.verified_push(self.root, head, base))

    def push(self, paths):
        plan = self.plan(paths)
        with patch.object(checks, "rust_input_changed", return_value=True):
            checks.add_push_tests(ROOT, plan)
        self.assertEqual(plan["planHash"], checks.ci_scope.canonical_plan_hash(plan))
        selected = checks.select_checks(plan, "push", {})
        names = {item["id"] for item in selected}
        for item in selected:
            self.assertTrue(set(item["dependsOn"]) <= names)
        return {item["id"]: item for item in selected}

    def test_push_crate_local_integration_tests(self):
        for path, package in (
            ("core/engine/tests/http_model.rs", "areal-engine"),
            ("core/engine/tests/fixtures/provider-replay/text-before-error.json", "areal-engine"),
            ("core/host/tests/fixture.rs", "areal-host"),
            ("clients/cli/tests/host_lifecycle.rs", "areal-cli"),
            ("clients/tui/tests/helpers/state.rs", "areal-tui"),
            ("core/config/tests/config.rs", "areal-config"),
        ):
            with self.subTest(path=path):
                selected = self.push([path])
                self.assertEqual(
                    {n for n in selected if n.startswith("push-test:")}, {f"push-test:{package}"}
                )
                self.assertTrue(
                    {"rust-lint", "format", "architecture-boundary", "workflow"} <= selected.keys()
                )
                if path.endswith(".rs"):
                    self.assertIn("gate-delta", selected)
                self.assertFalse(set(selected) & (checks.GUI_CHECKS | {"schema", "host-protocol"}))
                self.assertFalse(any("build:desktop" in i["command"] for i in selected.values()))
                self.assertEqual("push-build:cli-runtime" in selected, package == "areal-cli")

    def test_push_only_unambiguous_integration_targets(self):
        for path, package, target in (
            ("core/engine/tests/capacity.rs", "areal-engine", "capacity"),
            ("clients/cli/tests/integration.rs", "areal-cli", "integration"),
            ("clients/cli/tests/config.rs", "areal-cli", None),
            ("core/engine/tests/http_model.rs", "areal-engine", None),
            (
                "core/engine/tests/fixtures/provider-replay/text-before-error.json",
                "areal-engine",
                None,
            ),
            ("clients/cli/tests/deleted.rs", "areal-cli", None),
            ("clients/tui/tests/helpers/state.rs", "areal-tui", None),
        ):
            for runner in ("cargo-nextest", None):
                with (
                    self.subTest(path=path, runner=runner),
                    patch.object(checks.shutil, "which", return_value=runner),
                ):
                    item = self.push([path])[f"push-test:{package}"]
                    self.assertEqual(item["reasons"], [path])
                    args = ["--test", target] if target else []
                    expected = (
                        [
                            "cargo",
                            "nextest",
                            "run",
                            "--locked",
                            "-p",
                            package,
                            *args,
                            "--test-threads=2",
                            "--no-tests=fail",
                        ]
                        if runner
                        else [
                            "cargo",
                            "test",
                            "--locked",
                            "-p",
                            package,
                            *args,
                            "--",
                            "--test-threads=2",
                        ]
                    )
                    self.assertEqual(item["command"], expected)

    def test_push_uncertain_inputs_keep_entire_crates(self):
        for paths in (
            ["clients/cli/src/main.rs"],
            ["clients/cli/src/unknown.rs"],
            ["core/host/src/service_run.rs"],
            ["core/engine/src/store/recovery.rs"],
            ["clients/cli/tests/config.rs", "clients/cli/tests/host_lifecycle.rs"],
        ):
            with self.subTest(paths=paths):
                selected = self.push(paths)
                self.assertIn("push-test:areal-cli", selected)
                for name, item in selected.items():
                    if name.startswith("push-test:"):
                        self.assertFalse({"--lib", "--bin", "--test", "-E"} & set(item["command"]))
                        self.assertIn(item["command"][1], {"test", "nextest"})

    def test_push_empty_filter_retries_full_and_never_masks_failure(self):
        for nextest in (True, False):
            target = checks.push_test_command("areal-cli", nextest, ["--bin", "areal"], "models::")
            full = checks.push_test_command("areal-cli", nextest)
            empty = subprocess.CompletedProcess(
                target, 4 if nextest else 0, b"test result: ok. 0 passed; 1 ignored\n"
            )
            passed = subprocess.CompletedProcess(full, 0, b"test result: ok. 1 passed; 0 failed\n")
            failure = subprocess.CompletedProcess(target, 101, b"")
            for results, code in (
                ([empty, passed], 0),
                ([empty, empty], 4 if nextest else 1),
                ([failure], 101),
                ([empty, failure], 101),
                ([passed], 0),
            ):
                with (
                    self.subTest(nextest=nextest, results=results),
                    patch.object(checks.subprocess, "run", side_effect=results) as run,
                ):
                    self.assertEqual(
                        checks.run_check(target, cwd=self.root, env={}).returncode, code
                    )
                    self.assertEqual(
                        [call.args[0] for call in run.call_args_list],
                        [target, full][: len(results)],
                    )

    def test_push_mixed_module_compiles_without_running_full_crate(self):
        for other in ("clients/cli/tests/config.rs", "clients/gui/renderer/src/ComposerQueue.tsx"):
            selected = self.push(["clients/cli/src/models.rs", other])
            self.assertEqual(
                selected["rust-lint"]["command"],
                [
                    "python3",
                    "scripts/local-cargo.py",
                    "clippy",
                    "--locked",
                    "-p",
                    "areal-cli",
                    "--all-targets",
                    "--",
                    "-D",
                    "warnings",
                ],
            )
            self.assertNotIn("push-check:rust-tests", selected)
            self.assertNotIn("push-test:areal-cli", selected)
            if other.endswith(".tsx"):
                self.assertIn("push-smoke:test:queue", selected)

    def test_push_rust_lint_scopes_to_affected_crates_and_falls_back_on_workspace_config(self):
        # 1. 单 crate 纯 .rs 集成测试仅检查所属 crate，且走 scripts/local-cargo.py 保持构建槽位锁。
        engine_test = self.push(["core/engine/tests/http_model.rs"])
        self.assertEqual(
            engine_test["rust-lint"]["command"],
            [
                "python3",
                "scripts/local-cargo.py",
                "clippy",
                "--locked",
                "-p",
                "areal-engine",
                "--all-targets",
                "--",
                "-D",
                "warnings",
            ],
        )

        # 2. 有下游依赖的 crate 改动仅检查受影响闭包，排除无关 crate。
        host_change = self.push(["core/host/src/updates.rs", "docs/api/host.md"])
        host_cmd = host_change["rust-lint"]["command"]
        self.assertEqual(host_cmd[:4], ["python3", "scripts/local-cargo.py", "clippy", "--locked"])
        self.assertEqual(host_cmd[-4:], ["--all-targets", "--", "-D", "warnings"])
        targeted = {
            host_cmd[index + 1] for index, token in enumerate(host_cmd[:-1]) if token == "-p"
        }
        self.assertTrue({"areal-host", "areal-cli"} <= targeted)
        self.assertFalse({"areal-runtime-fs", "areal-mcp", "areal-plugins"} & targeted)

        # 3. crate 内非 .rs 文件（如被跨 crate include_str! 嵌入的脚本或 JSON 夹具）保守回退全仓 make lint。
        for cross_crate_fixture_paths in (
            ["core/mcp/tests/mrtr.py", "core/mcp/tests/mrtr.rs"],
            ["core/mcp/tests/mrtr.py", "core/mcp/tests/modern.py", "core/mcp/tests/mrtr.rs"],
            ["core/mcp/tests/substrate.py"],
            [
                "core/app-server/src/task_mode/calendar-literals.json",
                "core/app-server/src/task_mode/calendar_tests.rs",
            ],
            [
                "core/app-server/src/task_mode/calendar-literals.json",
                "core/app-server/src/task_mode/renamed.json",
                "core/app-server/src/task_mode/calendar_tests.rs",
            ],
            ["core/engine/Cargo.toml", "core/engine/src/lib.rs"],
        ):
            with self.subTest(paths=cross_crate_fixture_paths):
                selected = self.push(cross_crate_fixture_paths)
                self.assertEqual(selected["rust-lint"]["command"], ["make", "lint"])

        # 4. 涉及 workspace 全局 Rust/Python/规则文件时，保守回退全仓 make lint。
        for global_path in (
            "Cargo.toml",
            "Cargo.lock",
            "rust-toolchain.toml",
            ".cargo/config.toml",
            "clippy.toml",
            "Makefile",
            "scripts/check-changed.py",
            "schemas/areal-core-v1.json",
        ):
            with self.subTest(global_path=global_path):
                selected = self.push(["clients/cli/src/models.rs", global_path])
                self.assertEqual(selected["rust-lint"]["command"], ["make", "lint"])

        # 5. selectionFallback 时必须保持全仓 make lint。
        fallback_plan = self.plan(["clients/cli/src/models.rs"])
        fallback_plan["selectionFallback"] = "comparison unavailable"
        checks.prepare_push(ROOT, fallback_plan)
        fallback_lint = next(i for i in fallback_plan["items"] if i["id"] == "rust-lint")
        self.assertEqual(fallback_lint["command"], ["make", "lint"])

    def test_scoped_push_rust_lint_respects_local_cargo_build_lock(self):
        try:
            import fcntl
        except ImportError:
            self.skipTest("fcntl unavailable on this platform")

        selected = self.push(["clients/cli/src/models.rs"])
        command = selected["rust-lint"]["command"]
        self.assertEqual(command[:3], ["python3", "scripts/local-cargo.py", "clippy"])

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            bin_dir = tmp_path / "bin"
            bin_dir.mkdir()
            marker = tmp_path / "ran.txt"
            fake_cargo = bin_dir / "cargo"
            fake_cargo.write_text(f'#!/bin/sh\nprintf "%s\\n" "$*" > "{marker}"\nexit 0\n')
            fake_cargo.chmod(0o755)

            lock_prefix = tmp_path / "build.lock"
            slot_path = Path(f"{lock_prefix}.0")
            slot_fd = os.open(slot_path, os.O_CREAT | os.O_RDWR, 0o600)
            fcntl.flock(slot_fd, fcntl.LOCK_EX)
            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "AREAL_BUILD_LOCK": "1",
                "AREAL_BUILD_SLOTS": "1",
                "AREAL_BUILD_LOCK_PREFIX": str(lock_prefix),
                "AREAL_SCCACHE": "0",
            }
            env.pop("_AREAL_BUILD_LOCK_HELD", None)
            result_holder = []

            def runner():
                result_holder.append(checks.run_check(command, cwd=ROOT, env=env))

            thread = threading.Thread(target=runner)
            try:
                thread.start()
                # 槽位被占用期间，定向 clippy 必须阻塞等待，不得提前执行 cargo。
                time.sleep(0.25)
                self.assertTrue(thread.is_alive())
                self.assertFalse(marker.exists())
            finally:
                fcntl.flock(slot_fd, fcntl.LOCK_UN)
                os.close(slot_fd)

            thread.join(timeout=10)
            self.assertFalse(thread.is_alive())
            self.assertEqual(len(result_holder), 1)
            self.assertEqual(result_holder[0].returncode, 0)
            self.assertTrue(marker.exists())
            self.assertEqual(
                marker.read_text().strip(),
                "clippy --locked -p areal-cli --all-targets -- -D warnings",
            )

    def test_push_shared_build_inputs_use_workspace_clippy(self):
        lint = (ROOT / "Makefile").read_text().split("\nlint:", 1)[1].split("\n\n", 1)[0]
        self.assertIn(
            "$(LOCAL_CARGO) clippy --locked --workspace --all-targets -- -D warnings", lint
        )
        for path in (
            "Makefile",
            ".node-version",
            "scripts/check-changed.py",
            "scripts/core-cache.py",
        ):
            with self.subTest(path=path):
                selected = self.push([path])
                self.assertEqual(selected["rust-lint"]["command"], ["make", "lint"])
                self.assertNotIn("push-check:rust-tests", selected)

    def test_push_keeps_test_check_without_workspace_clippy(self):
        for command in (None, ["cargo", "clippy", "--lib"]):
            with self.subTest(command=command):
                plan = self.plan(["Makefile"])
                if command is None:
                    plan["items"] = [i for i in plan["items"] if i["id"] != "rust-lint"]
                else:
                    next(i for i in plan["items"] if i["id"] == "rust-lint")["command"] = command
                checks.add_push_tests(ROOT, plan)
                push = {i["id"]: i for i in checks.select_checks(plan, "push", {})}
                check = push["push-check:rust-tests"]["command"]
                self.assertEqual(check[:4], ["cargo", "check", "--locked", "--tests"])
                self.assertEqual(check[5::2], sorted(checks.PUSH_CRATES.values()))

    def test_push_mixed_infra_checks_test_targets_and_preserves_ci(self):
        paths = [
            "core/host/src/local_relay.rs",
            "scripts/check-changed.py",
            "scripts/core-cache.py",
            "Makefile",
            ".node-version",
            "clients/gui/renderer/src/ComposerQueue.tsx",
        ]
        plan = self.plan(paths)
        full = json.loads(json.dumps(checks.select_checks(plan, "full", {})))
        shards = {item["id"]: item["command"] for item in full if item["group"] == "verify-tests"}
        self.assertEqual(set(shards), {item["id"] for item in checks.ci_scope.RUST_TEST_SHARDS})
        self.assertTrue(
            all(
                cmd[:5] == ["cargo", "nextest", "run", "--profile", "ci"] for cmd in shards.values()
            )
        )
        with patch.object(checks, "rust_input_changed", return_value=True):
            checks.add_push_tests(ROOT, plan)
        self.assertEqual(plan["items"][: len(full)], full)
        self.assertEqual(plan["planHash"], checks.ci_scope.canonical_plan_hash(plan))
        push = {i["id"]: i for i in checks.select_checks(plan, "push", {})}
        self.assertTrue(
            {
                "rust-lint",
                "gate-delta",
                "schema",
                "gui-types",
                "gui-design-contracts",
                "push-smoke:test:queue",
            }
            <= push.keys()
        )
        self.assertFalse(set(shards) & push.keys())
        self.assertFalse(any(name.startswith("push-test:") for name in push))
        self.assertNotIn("push-build:cli-runtime", push)
        self.assertEqual(push["rust-lint"]["command"], ["make", "lint"])
        self.assertNotIn("push-check:rust-tests", push)
        self.assertNotIn("push-check:rust-tests", self.push(["core/host/src/analytics.rs"]))

    def test_push_production_or_mixed_changes_keep_downstream_checks(self):
        test = "core/engine/tests/http_model.rs"
        for paths in (
            ["core/engine/src/lib.rs"],
            [test, "core/engine/src/lib.rs"],
            [test, "core/engine/Cargo.toml"],
            [test, "schemas/areal-core-v1.json"],
            [test, "core/test-support/tests/common.rs"],
            [test, "core/engine/tests/nested/Cargo.toml"],
        ):
            with self.subTest(paths=paths):
                selected = self.push(paths)
                self.assertTrue(
                    {"schema", "portable:desktop", "gui-check", "gui-design-contracts", "rust-lint"}
                    <= selected.keys()
                )
                packages = {"areal-" + name for name in ("engine", "cli", "host", "tui")}
                if len(paths) == 1:
                    self.assertEqual(
                        {n for n in selected if n.startswith("push-test:")},
                        {f"push-test:{name}" for name in packages},
                    )
                else:
                    self.assertNotIn("push-check:rust-tests", selected)
                    self.assertFalse(any(n.startswith("push-test:") for n in selected))

    def test_gui_push_verifies_local_core_and_mixed_inputs_always_build(self):
        gui = "clients/gui/renderer/src/ConversationComposer.tsx"
        selected = self.push([gui])
        self.assertEqual(
            selected["push-build:core"]["command"],
            ["python3", "scripts/verification.py", "ensure-smoke-core"],
        )
        for script in ("test:queue", "test:model-selection-core"):
            self.assertIn("push-build:core", selected["push-smoke:" + script]["dependsOn"])
        for path in (
            "core/host/src/server.rs",
            "core/fixture.bin",
            "runtime/other.sh",
            "schemas/extra.yaml",
            "Cargo.toml",
            "Cargo.lock",
            "clients/gui/native/src/lib.rs",
            "clients/gui/packages/workbench/assets/file.json",
        ):
            with self.subTest(path=path):
                mixed = self.push([gui, path])
                self.assertEqual(mixed["push-build:core"]["command"], ["make", "build"])
                self.assertIn("push-smoke:test:queue", mixed)
        plan = self.plan([gui])
        plan["safetyPaths"] = [gui, "core/removed.rs"]
        checks.add_push_smokes(plan)
        build = next(item for item in plan["items"] if item["id"] == "push-build:core")
        self.assertEqual(build["command"], ["make", "build"])

    def test_zero_rust_cross_client_ts_diff_reuses_smoke_core_and_rust_still_builds(self):
        gui = "clients/gui/renderer/src/ConversationComposer.tsx"
        ts_diff = [
            "clients/client-ts/src/model.ts",
            gui,
            "clients/nsh/transports/localHostTransport.ts",
            "docs/features.md",
        ]
        self.assertEqual(
            self.push(ts_diff)["push-build:core"]["command"],
            ["python3", "scripts/verification.py", "ensure-smoke-core"],
        )
        blocked = (
            "clients/nsh/ext/areal-nsh-native/src/lib.rs clients/cli/src/main.rs "
            "unmapped/new-driver.ts scripts/local-cargo.py scripts/desktop-schemas.py "
            "scripts/generate-host-protocol.py scripts/core-cache.py scripts/package.py "
            "Makefile schemas/areal-host-protocol-v1.json "
            "clients/gui/packages/workbench/client/desktop-contract.ts "
            "clients/gui/packages/client/generated/host-protocol.d.ts"
        ).split()
        for path in blocked:
            with self.subTest(path=path):
                self.assertEqual(
                    self.push([gui, path])["push-build:core"]["command"], ["make", "build"]
                )
        plan = self.plan([gui])
        plan["safetyPaths"] = [gui, "scripts/local-cargo.py"]
        checks.add_push_smokes(plan)
        cmd = next(i["command"] for i in plan["items"] if i["id"] == "push-build:core")
        self.assertEqual(cmd, ["make", "build"])

    def test_push_focused_web_smokes_use_local_dependencies(self):
        for path, script in (
            ("renderer/src/ComposerQueue.tsx", "test:queue"),
            ("renderer/src/composer/outbox.ts", "test:queue"),
            ("renderer/src/useComposerQueueEdit.ts", "test:queue"),
            ("packages/harness-ui/src/conversation/composer-surface/queue.css", "test:queue"),
            ("renderer/src/ComposerModelMenu.tsx", "test:model-selection-core"),
            ("renderer/src/lib/draftModelSelection.ts", "test:model-selection-core"),
            ("packages/workbench/client/model-selection.ts", "test:model-selection-core"),
            ("renderer/src/settings/ModelSettings.tsx", None),
            ("renderer/src/ComposerSkills.tsx", None),
            ("renderer/src/Sidebar.tsx", None),
        ):
            with self.subTest(path=path):
                selected = self.push(["clients/gui/" + path])
                smokes = [i for i in selected.values() if i["group"] in {"gui-web-core", "smoke"}]
                self.assertEqual([i["command"][-1] for i in smokes], [script] if script else [])
                self.assertIn("gui-design-contracts", selected)
                if script:
                    self.assertTrue({"portable:renderer", "push-build:core"} <= selected.keys())
                    self.assertIn("browser", smokes[0]["requires"])
                    self.assertTrue(all(sys.platform in i["platforms"] for i in selected.values()))
                else:
                    self.assertNotIn("push-build:core", selected)

    def test_check_changed_scrubs_inherited_home_for_children_only(self):
        poison = str(self.root / "poison")
        item = self.item("push-test:areal-host")
        item["command"] = [
            sys.executable,
            "-c",
            "import os; assert 'AREAL_HARNESS_HOME' not in os.environ",
        ]
        plan = self.plan([])
        plan["items"] = [item]
        with (
            patch.dict(os.environ, {"AREAL_HARNESS_HOME": poison}),
            patch.object(checks, "ROOT", self.root),
            patch.object(checks.ci_scope, "repository_plan", return_value=plan),
            redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(checks.main(["--base", self.base, "--phase", "push"]), 0)
            self.assertEqual(os.environ["AREAL_HARNESS_HOME"], poison)

    def test_push_selection_runs_static_checks_and_defers_slow_failed_smoke(self):
        plan = self.plan(["clients/gui/renderer/src/Composer.tsx", "core/host/src/lib.rs"])
        selected = checks.select_checks(plan, "push", {"smoke:test:composer": ["failed"]})
        names = {item["id"] for item in selected}
        self.assertTrue(
            {
                "format",
                "workflow",
                "schema",
                "gui-health",
                "gui-check",
                "gui-design-contracts",
                "rust-lint",
            }
            <= names
        )
        self.assertNotIn("rust-types", names)
        self.assertNotIn("gui-public", names)
        self.assertNotIn("gui-manifest-fast", names)
        self.assertNotIn("plan-contracts", names)
        self.assertNotIn("smoke:test:composer", names)
        with (
            patch.object(checks, "ROOT", self.root),
            patch.object(checks.ci_scope, "repository_plan", return_value=plan),
            patch.object(
                checks, "failure_checks", return_value={"smoke:test:composer": ["failed"]}
            ),
            redirect_stdout(io.StringIO()) as output,
        ):
            self.assertEqual(checks.main(["--base", self.base, "--phase", "push", "--plan"]), 0)
        printed = json.loads(output.getvalue())
        self.assertIn("rust-lint", printed["selected"])
        self.assertIn("rust-tests:engine-1", printed["pendingFull"])
        self.assertIn("rust-tests:engine-4", printed["pendingFull"])
        self.assertNotIn("rust-types", printed["selected"])
        self.assertNotIn("rust-types", printed["pendingFull"])
        self.assertEqual(printed["failureChecks"], {"smoke:test:composer": ["failed"]})
        for item in selected:
            self.assertTrue(set(item["dependsOn"]) <= names)

    def test_quick_command_executes_failed_special_with_dependencies_and_propagates_failure(self):
        plan = self.plan([])
        plan["items"] = [
            self.item("fast"),
            self.item("build"),
            self.item("smoke:test:composer", ("build",)),
            self.item("unrelated-full"),
        ]
        for item in plan["items"]:
            item["phase"] = "commit" if item["id"] == "fast" else "full"
            item["command"] = [
                sys.executable,
                "-c",
                "from pathlib import Path; import sys; p=Path('target/executed'); p.parent.mkdir(exist_ok=True); p.open('a').write(sys.argv[1]+'\\n'); sys.exit(int(sys.argv[2]))",
                item["id"],
                "7" if item["id"] == "smoke:test:composer" else "0",
            ]
        self.history_report("known-failure", self.base, "failed", "2026-01-01T00:00:00Z")
        with (
            patch.object(checks, "ROOT", self.root),
            patch.object(checks.ci_scope, "repository_plan", return_value=plan),
            redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(checks.main(["--base", self.base]), 1)
        self.assertEqual(
            (self.root / "target/executed").read_text().splitlines(),
            ["fast", "build", "smoke:test:composer"],
        )
        report = json.loads(
            next((self.root / "target/ci/changed").glob("*/report.json")).read_text()
        )
        self.assertEqual(report["progress"]["counts"]["passed"], 2)
        self.assertEqual(report["progress"]["failed"], ["smoke:test:composer"])
        self.assertEqual(report["progress"]["pending"], ["unrelated-full"])

    def test_progress_keeps_failure_while_independent_commands_continue(self):
        items = [
            self.item("fails"),
            self.item("passes"),
            self.item("blocked", ("fails",)),
            self.item("remote"),
        ]
        items[-1]["platforms"] = ["other-platform"]
        snapshots = []

        def runner(command, **kwargs):
            snapshots.append(
                json.loads((self.root / "target/ci/1/report.json").read_text())["progress"]
            )
            return subprocess.run(
                [
                    sys.executable,
                    "-c",
                    "import sys; sys.exit(" + ("7" if command == ["fails"] else "0") + ")",
                ],
                **kwargs,
            )

        report = self.execute(items, runner)
        self.assertEqual(snapshots[0]["counts"]["passed"], 0)
        self.assertEqual(snapshots[0]["running"], ["fails"])
        self.assertEqual(snapshots[0]["pending"], ["passes", "blocked", "remote"])
        self.assertEqual(snapshots[1]["status"], "failed")
        self.assertEqual(snapshots[1]["failed"], ["fails"])
        summary = report["progress"]
        self.assertEqual(
            summary["counts"],
            {
                "passed": 1,
                "failed": 1,
                "blocked": 1,
                "pending": 1,
                "running": 0,
                "invalidated": 0,
                "cancelled": 0,
            },
        )
        self.assertEqual(summary["remoteRequired"], ["remote"])
        result = subprocess.run(
            [
                sys.executable,
                str(ROOT / "scripts/ci-preflight.py"),
                "--report",
                str(self.root / "target/ci/1/report.json"),
            ],
            text=True,
            capture_output=True,
            check=True,
        )
        self.assertEqual(json.loads(result.stdout)["progress"], summary)

    def test_progress_counts_unselected_full_checks_as_pending_and_rejects_mismatched_plan(self):
        plan = self.plan([])
        plan["items"] = [self.item("fast"), self.item("full")]
        output = self.root / "target/ci/progress"
        report = checks.preflight.run_plan(
            plan,
            self.root,
            plan["items"][:1],
            output,
            runner=lambda *a, **k: subprocess.CompletedProcess(a, 0),
        )
        self.assertEqual(report["status"], "passed")
        self.assertEqual(report["progress"]["status"], "pending")
        self.assertEqual(report["progress"]["passed"], ["fast"])
        self.assertEqual(report["progress"]["pendingFull"], ["full"])
        plan["planHash"] = "other-plan"
        (output / "plan.json").write_text(json.dumps(plan))
        result = subprocess.run(
            [
                sys.executable,
                str(ROOT / "scripts/ci-preflight.py"),
                "--report",
                str(output / "report.json"),
            ],
            text=True,
            capture_output=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not match", result.stderr)

    def test_final_input_invalidation_cannot_leave_progress_green(self):
        report = self.execute([self.item("a")])
        report["status"] = "invalidated"
        plan = self.plan([])
        plan["items"] = [self.item("a")]
        summary = checks.preflight.progress(plan, report)
        self.assertEqual(summary["status"], "invalidated")
        self.assertEqual(summary["counts"]["passed"], 0)
        self.assertEqual(summary["invalidated"], ["a"])

    def test_mutable_cargo_outputs_do_not_block_building_consumers_but_published_bundle_does(self):
        binary = self.root / "target/debug"
        binary.mkdir(parents=True)
        for owner in ("verify-core-build", "native-core-build", "gui-core-build"):
            for name in ("areal", "areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"):
                (binary / name).write_bytes(b"built")
            producer = self.item(owner)
            cargo = self.item("cargo-tests", (owner,))
            consumer = self.item("consumer", (owner,))
            calls = []

            def runner(command, **kwargs):
                calls.append(command[0])
                if command[0] == "cargo-tests":
                    (binary / "areal-runtime-reaper").write_bytes(b"cargo-test-build")
                return subprocess.CompletedProcess(command, 0)

            report = self.execute([producer, cargo, consumer], runner)
            if owner == "gui-core-build":
                self.assertEqual(calls, [owner, "cargo-tests"])
                self.assertEqual(report["results"][-1]["staleArtifacts"], [owner])
                self.assertEqual(report["results"][-1]["status"], "blocked")
            else:
                self.assertEqual(calls, [owner, "cargo-tests", "consumer"])
                self.assertEqual(report["status"], "passed")

    def test_python_and_make_entries_require_supported_python_before_execution(self):
        plan = self.plan(["scripts/ci-preflight.py"])
        for item in plan["items"]:
            if item["command"][0] in {"python3", "make"} or item["id"] == "gui-portable":
                self.assertIn("python3", item["requires"], item["id"])

    def test_failed_attempt_reports_cannot_be_overwritten(self):
        self.execute([self.item("failed")], lambda *a, **k: subprocess.CompletedProcess(a, 9))
        path = self.root / "target/ci/1/report.json"
        saved = path.read_bytes()
        plan = self.plan([])
        with self.assertRaisesRegex(ValueError, "overwrite"):
            checks.preflight.run_plan(plan, self.root, [], path.parent)
        self.assertEqual(path.read_bytes(), saved)

    def test_source_change_during_execution_invalidates_green_command_and_remaining_checks(self):
        calls = []

        def runner(command, **kwargs):
            calls.append(command)
            (self.root / "source.rs").write_text("during check\n")
            return subprocess.CompletedProcess(command, 0)

        report = self.execute([self.item("a"), self.item("b")], runner)
        self.assertEqual(report["status"], "invalidated")
        self.assertEqual(calls, [["a"]])
        self.assertTrue(all(item["status"] == "invalidated" for item in report["results"]))

    def test_mapping_removal_still_falls_back_conservatively(self):
        with patch.dict(checks.ci_scope.SCOPES, {"gui": [], "release": []}, clear=True):
            plan = self.plan(["schemas/areal-core-v1.json"])
        self.assertIn("portable:bundle", {item["id"] for item in plan["items"]})
        self.assertEqual(plan["fallbackPaths"], ["schemas/areal-core-v1.json"])

    def test_legacy_manifest_preview_reports_missing_requirements_without_claiming_execution(self):
        result = subprocess.run(
            ["node", str(ROOT / "clients/gui/scripts/test-manifest.mjs"), "--select-changed"],
            input=json.dumps({"paths": ["schemas/new.json"], "available": [], "platform": "linux"}),
            text=True,
            capture_output=True,
            check=True,
        )
        selected = json.loads(result.stdout)
        self.assertIn(
            "test:shared-host-consumers", {item["script"] for item in selected["unexecuted"]}
        )
        self.assertIn("test:composer", selected["deferred"])

    def test_client_ts_only_diff_selects_fast_unit_gui_and_architecture_checks(self):
        path = "clients/client-ts/src/index.ts"
        plan = self.plan([path])
        checks.add_push_tests(ROOT, plan)
        for phase in ("commit", "contracts", "push"):
            selected = {item["id"]: item for item in checks.select_checks(plan, phase, {})}
            self.assertEqual(
                selected["client-ts-unit"]["command"],
                ["node", "--test", "clients/client-ts/src/**/*.test.ts"],
            )
        pushed = self.push([path])
        self.assertTrue(
            {"client-ts-unit", "architecture-boundary", "gui-types", "gui-check"} <= pushed.keys()
        )
        self.assertFalse(
            {"rust-lint", "schema", "portable:bundle", "portable:renderer"} & pushed.keys()
        )
        self.assertFalse(any(name.startswith("push-test:") for name in pushed))
        self.assertIn("clients/client-ts/", checks.GUI_ROOTS)
        for check_id in ("client-ts-unit", "gui-types", "architecture-boundary"):
            self.assertTrue(checks.check_input(check_id, path, None))
        self.assertTrue(
            checks.check_input(
                "architecture-boundary", "clients/nsh/transports/localHostTransport.ts", None
            )
        )

    def test_pure_static_receipt_reuse_invalidation_ci_guard_and_non_allowlist(self):
        # 1. allowlist 仅包含确定性纯静态检查，且默认本地 reuse 模式可跳过未变化输入。
        self.assertEqual(
            checks.PURE_STATIC_REUSE_ALLOWLIST,
            frozenset(
                {
                    "format",
                    "docs",
                    "workflow",
                    "push-guardrails",
                    "architecture-boundary",
                    "gui-types",
                }
            ),
        )
        (self.root / "docs").mkdir(exist_ok=True)
        (self.root / "docs/guide.md").write_text("# Guide\n")
        (self.root / "scripts").mkdir(exist_ok=True)
        (self.root / "scripts/check-changed.py").write_text("# v1\n")
        self.git("add", "docs/guide.md", "scripts/check-changed.py")
        self.git("commit", "-qm", "static fixture")

        docs_item = self.item("docs")
        smoke_item = self.item("push-smoke:nsh")
        items = [docs_item, smoke_item]
        calls = []

        def run_once(*, mode="reuse", env_override=None):
            env = {"CI": "", "GITHUB_ACTIONS": "", **(env_override or {})}
            stdout = io.StringIO()

            def runner(command, **kwargs):
                calls.append(command[0])
                return subprocess.CompletedProcess(command, 0)

            plan = self.plan(["docs/guide.md"])
            plan["items"] = items
            self.serial += 1
            output = self.root / "target/ci" / str(self.serial)
            with patch.dict(os.environ, env), redirect_stdout(stdout):
                observer = checks.ShadowReceipts(self.root, plan, items, mode=mode)
                report = checks.preflight.run_plan(
                    plan, self.root, items, output, runner=runner, shadow=observer
                )
            return report, stdout.getvalue()

        # 首次执行：两项都真实执行并写入回执。
        first, _ = run_once()
        self.assertEqual(calls, ["docs", "push-smoke:nsh"])
        self.assertEqual(first["shadowSummary"]["reusedCount"], 0)

        # 第二次执行（输入未变）：白名单 docs 复用跳过并打印透明日志；非白名单 push-smoke:nsh 必须重跑。
        calls.clear()
        second, log = run_once()
        self.assertEqual(calls, ["push-smoke:nsh"])
        self.assertEqual(second["shadowSummary"]["reusedCount"], 1)
        docs_res = next(r for r in second["results"] if r["id"] == "docs")
        smoke_res = next(r for r in second["results"] if r["id"] == "push-smoke:nsh")
        self.assertTrue(docs_res["reusedReceipt"])
        self.assertTrue(docs_res["shadowReceipt"]["reused"])
        self.assertFalse(smoke_res.get("reusedReceipt", False))
        self.assertFalse(smoke_res["shadowReceipt"]["reused"])
        self.assertIn('"reusedReceipt": true', log)

        # CI=true / GITHUB_ACTIONS=true / mode="shadow" 强制禁用复用，全部重跑。
        for label, kwargs in (
            ("CI=true", {"env_override": {"CI": "true"}}),
            ("GITHUB_ACTIONS=true", {"env_override": {"GITHUB_ACTIONS": "true"}}),
            ("shadow-mode", {"mode": "shadow"}),
        ):
            with self.subTest(guard=label):
                calls.clear()
                report, _ = run_once(**kwargs)
                self.assertEqual(calls, ["docs", "push-smoke:nsh"])
                self.assertEqual(report["shadowSummary"]["reusedCount"], 0)
                self.assertEqual(report["shadowSummary"]["mode"], "shadow")

        # 修改任意哈希输入文件使 docs 回执失效并重跑。
        calls.clear()
        (self.root / "docs/guide.md").write_text("# Guide updated\n")
        run_once()
        self.assertEqual(calls, ["docs", "push-smoke:nsh"])

        # 确认刷新后再次命中；随后修改 script_fingerprint（scripts/check-changed.py）必须失效并重跑。
        calls.clear()
        run_once()
        self.assertEqual(calls, ["push-smoke:nsh"])
        calls.clear()
        (self.root / "scripts/check-changed.py").write_text("# v2\n")
        run_once()
        self.assertEqual(calls, ["docs", "push-smoke:nsh"])

        # TTL 超过 24h 时回执必须失效并重跑。
        receipt_file = self.root / "target/isolated/shadow-receipts/docs.json"
        saved = json.loads(receipt_file.read_text())
        saved["createdAt"] = saved["createdAt"] - checks.SHADOW_RECEIPT_TTL - 10
        receipt_file.write_text(json.dumps(saved) + "\n")
        calls.clear()
        run_once()
        self.assertEqual(calls, ["docs", "push-smoke:nsh"])

    def test_pure_script_scope_and_clippy_dedup_avoid_redundant_builds(self):
        # 1. 纯治理/校验脚本改动不拉起 rust-lint、schema、GUI、push-build:core 或 push-smoke:nsh。
        for path in (
            "scripts/check-architecture.py",
            "scripts/check-docs.py",
            "scripts/nsh-premerge-check.py",
            "scripts/disk-gc.py",
            "scripts/tests/test_disk_gc.py",
        ):
            with self.subTest(pure_script=path):
                plan = self.plan([path])
                checks.prepare_push(ROOT, plan)
                push_ids = {i["id"] for i in checks.select_checks(plan, "push", {})}
                self.assertTrue(
                    {
                        "format",
                        "workflow",
                        "architecture-boundary",
                        "docs",
                        "scripts",
                        "push-guardrails",
                    }
                    <= push_ids
                )
                self.assertFalse(
                    {"rust-lint", "schema", "gui-check", "push-build:core", "push-smoke:nsh"}
                    & push_ids
                )

        # 2. 纯脚本与 GUI 作曲器混合改动仍可复用已验证 Core，不必触发 make build。
        gui = "clients/gui/renderer/src/ConversationComposer.tsx"
        mixed = self.push([gui, "scripts/check-architecture.py"])
        self.assertEqual(
            mixed["push-build:core"]["command"],
            ["python3", "scripts/verification.py", "ensure-smoke-core"],
        )

        # 3. Makefile 不触发 push-smoke:nsh 或 push-build:core；同范围 clippy --all-targets/--tests 跳过重复 cargo check。
        mk_plan = self.plan(["Makefile"])
        checks.prepare_push(ROOT, mk_plan)
        mk_push = {i["id"] for i in checks.select_checks(mk_plan, "push", {})}
        self.assertNotIn("push-smoke:nsh", mk_push)
        self.assertNotIn("push-build:core", mk_push)
        self.assertNotIn("push-check:rust-tests", mk_push)

        for clippy_cmd, expect_skipped in (
            (
                [
                    "cargo",
                    "clippy",
                    "--locked",
                    "--workspace",
                    "--all-targets",
                    "--",
                    "-D",
                    "warnings",
                ],
                True,
            ),
            (
                [
                    "cargo",
                    "clippy",
                    "--locked",
                    "--tests",
                    *[arg for pkg in sorted(checks.PUSH_CRATES.values()) for arg in ("-p", pkg)],
                ],
                True,
            ),
            (
                [
                    "python3",
                    "scripts/local-cargo.py",
                    "clippy",
                    "--locked",
                    "--tests",
                    *[arg for pkg in sorted(checks.PUSH_CRATES.values()) for arg in ("-p", pkg)],
                ],
                True,
            ),
            (["cargo", "clippy", "--locked", "--lib"], False),
            (["python3", "scripts/local-cargo.py", "clippy", "--locked", "--lib"], False),
        ):
            with self.subTest(clippy_cmd=clippy_cmd):
                plan = self.plan(["Makefile"])
                next(i for i in plan["items"] if i["id"] == "rust-lint")["command"] = clippy_cmd
                checks.add_push_tests(ROOT, plan)
                ids = {i["id"] for i in checks.select_checks(plan, "push", {})}
                self.assertEqual("push-check:rust-tests" not in ids, expect_skipped)

    def test_shadow_receipt_invalidates_on_tracked_symlink_target_mutation(self):
        (self.root / "note.txt").write_text("# Clean\n")
        (self.root / "note.md").symlink_to("note.txt")
        self.git("add", "note.txt", "note.md")
        self.git("commit", "-qm", "tracked symlink fixture")

        docs_item = self.item("docs")
        calls = []

        def run_docs():
            env = {"CI": "", "GITHUB_ACTIONS": ""}

            def runner(command, **kwargs):
                calls.append(command[0])
                return subprocess.CompletedProcess(command, 0)

            plan = self.plan(["note.md"])
            plan["items"] = [docs_item]
            self.serial += 1
            output = self.root / "target/ci" / str(self.serial)
            with patch.dict(os.environ, env), redirect_stdout(io.StringIO()):
                observer = checks.ShadowReceipts(self.root, plan, [docs_item], mode="reuse")
                return checks.preflight.run_plan(
                    plan, self.root, [docs_item], output, runner=runner, shadow=observer
                )

        run_docs()
        self.assertEqual(calls, ["docs"])

        calls.clear()
        second = run_docs()
        self.assertEqual(calls, [])
        self.assertEqual(second["shadowSummary"]["reusedCount"], 1)

        # 修改符号链接目标内容后，即使链接文本未变，也必须令 docs 回执失效并重跑。
        (self.root / "note.txt").write_text("[broken](missing.md)\n")
        self.git("add", "note.txt")
        self.git("commit", "-qm", "mutate symlink target")
        calls.clear()
        third = run_docs()
        self.assertEqual(calls, ["docs"])
        self.assertEqual(third["shadowSummary"]["reusedCount"], 0)

        # 指向仓库外部的符号链接必须拒绝复用。
        with tempfile.TemporaryDirectory(prefix="areal-outside-symlink-") as outside:
            ext = Path(outside) / "ext.txt"
            ext.write_text("# Outside\n")
            (self.root / "external.md").symlink_to(ext)
            self.git("add", "external.md")
            self.git("commit", "-qm", "external symlink")
            calls.clear()
            run_docs()
            self.assertEqual(calls, ["docs"])
            calls.clear()
            fourth = run_docs()
            self.assertEqual(calls, ["docs"])
            self.assertEqual(fourth["shadowSummary"]["reusedCount"], 0)

    def test_composite_unit_test_commands_never_reuse_receipts(self):
        self.assertNotIn("gui-design-contracts", checks.PURE_STATIC_REUSE_ALLOWLIST)
        self.assertNotIn("nsh-typecheck", checks.PURE_STATIC_REUSE_ALLOWLIST)

        items = [self.item("gui-design-contracts"), self.item("nsh-typecheck")]
        calls = []

        def run_once():
            env = {"CI": "", "GITHUB_ACTIONS": ""}

            def runner(command, **kwargs):
                calls.append(command[0])
                return subprocess.CompletedProcess(command, 0)

            plan = self.plan(["clients/nsh/App.tsx"])
            plan["items"] = items
            self.serial += 1
            output = self.root / "target/ci" / str(self.serial)
            with patch.dict(os.environ, env), redirect_stdout(io.StringIO()):
                observer = checks.ShadowReceipts(self.root, plan, items, mode="reuse")
                return checks.preflight.run_plan(
                    plan, self.root, items, output, runner=runner, shadow=observer
                )

        run_once()
        self.assertEqual(calls, ["gui-design-contracts", "nsh-typecheck"])
        calls.clear()
        second = run_once()
        self.assertEqual(calls, ["gui-design-contracts", "nsh-typecheck"])
        self.assertEqual(second["shadowSummary"]["reusedCount"], 0)

    def test_no_receipt_reuse_bypasses_warm_push_receipt_fast_path(self):
        self.enterContext(patch.dict(os.environ, {"CI": "", "GITHUB_ACTIONS": ""}))
        self.enterContext(patch.object(checks, "ROOT", self.root))
        for name in checks.PUSH_SCRIPTS:
            path = self.root / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_text("fixture")
        (self.root / "clients/nsh").mkdir(parents=True, exist_ok=True)
        (self.root / "clients/nsh/App.tsx").write_text("export const App = () => null;\n")
        self.git("add", ".")
        self.git("commit", "-qm", "warm push fixture")

        args = ["--phase", "push", "--base", self.base]
        observed_modes = []

        def execute(plan, root, selected, *a, shadow=None, **kw):
            observed_modes.append(shadow.mode if shadow is not None else None)
            return {
                "status": "passed",
                "overallStatus": "pending-full",
                "results": [{"id": item["id"], "status": "passed"} for item in selected],
            }

        with (
            patch.object(checks.preflight, "run_plan", side_effect=execute) as runner,
            redirect_stdout(io.StringIO()) as log,
        ):
            tree = self.git("rev-parse", "HEAD^{tree}").strip()
            receipt = checks.receipt_path(self.root, tree)
            for flags, env in (
                (["--no-receipt-reuse"], {}),
                (["--receipt-mode", "shadow"], {}),
                ([], {"CI": "true"}),
                ([], {"GITHUB_ACTIONS": "true"}),
                (["--no-shadow-receipt"], {}),
            ):
                receipt.unlink(missing_ok=True)
                runner.reset_mock()
                observed_modes.clear()
                with self.subTest(flags=flags, env=env, state="cold"), patch.dict(os.environ, env):
                    self.assertEqual(checks.main([*args, *flags]), 0)
                    self.assertEqual(observed_modes, ["shadow"])
                    self.assertFalse(receipt.exists())

                with self.subTest(flags=flags, env=env, state="default"):
                    self.assertEqual(checks.main(args), 0)
                    self.assertEqual(runner.call_count, 2)
                    self.assertEqual(checks.main(args), 0)
                    self.assertEqual(runner.call_count, 2)
                    self.assertIn("Verified push receipt hit", log.getvalue())

                with self.subTest(flags=flags, env=env, state="warm"), patch.dict(os.environ, env):
                    # 同秒重写可能字节相同，保留有效但可辨识的原回执。
                    original = receipt.read_bytes() + b"\n"
                    receipt.write_bytes(original)
                    runner.reset_mock()
                    observed_modes.clear()
                    with redirect_stdout(io.StringIO()) as optout_log:
                        self.assertEqual(checks.main([*args, *flags]), 0)
                    runner.assert_called_once()
                    self.assertEqual(observed_modes, ["shadow"])
                    self.assertNotIn("Verified push receipt hit", optout_log.getvalue())
                    self.assertEqual(receipt.read_bytes(), original)


if __name__ == "__main__":
    unittest.main()
