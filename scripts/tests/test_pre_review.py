from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("pre_review", ROOT / "scripts/pre-review.py")
pre_review = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pre_review)


class PreReviewRoutingTests(unittest.TestCase):
    def setUp(self):
        # 路由夹具会替换 subprocess.run，不在模拟进程中探测本机编译缓存。
        clean = {k: v for k, v in os.environ.items() if k != "AREAL_NSH_FULL_VISUAL"}
        clean["RUSTC_WRAPPER"] = ""
        self.enterContext(patch.dict(os.environ, clean, clear=True))

    def test_review_delegates_clean_push_and_dirty_contracts_without_scoped_receipts(self):
        for status, phase in (([], "push"), ([" M source"], "contracts")):
            with (
                patch.object(
                    pre_review, "collect_changed_files", return_value=["clients/gui/package.json"]
                ),
                patch.object(pre_review, "_git_lines", return_value=status),
                redirect_stdout(io.StringIO()) as output,
            ):
                self.assertEqual(pre_review.main(["--plan", "--base", "origin/main"]), 0)
                steps = json.loads(output.getvalue())["steps"]
                self.assertEqual(
                    steps[-1]["cmd"][1:],
                    ["scripts/check-changed.py", "--base", "origin/main", "--phase", phase],
                )
                self.assertNotIn("gui-manifest-fast", [item["id"] for item in steps])
        with redirect_stdout(io.StringIO()) as output:
            self.assertEqual(pre_review.main(["--files", "clients/gui/package.json", "--plan"]), 0)
            self.assertNotIn("scripts/check-changed.py", output.getvalue())

    def test_host_soak_plan_is_json_and_scoped(self):
        for path in (
            "scripts/host-release-soak.mjs",
            "scripts/tests/test_host_release_soak.mjs",
            "README.md",
        ):
            plan = subprocess.check_output(
                ["make", "--no-print-directory", "pre-review", f"ARGS=--plan --files {path}"],
                cwd=ROOT,
            )
            ids = [step["id"] for step in json.loads(plan)["steps"]]
            self.assertEqual(ids.count("host-release-soak-test"), int(path != "README.md"))

    def test_local_nsh_packaging_is_offline_and_scoped(self):
        files = ["scripts/package-nsh-local.mjs", "scripts/tests/test_package_nsh_local.mjs"]
        for path in [*files, "README.md"]:
            commands = [step["cmd"] for step in pre_review.build_steps(ROOT, [path])]
            self.assertEqual(commands.count(["make", "package-nsh-local-test"]), int(path in files))
            self.assertNotIn(["make", "nsh-package-local"], commands)

    def test_nsh_release_plan_is_json_and_scoped(self):
        for path in (
            "scripts/assemble-nsh-release.mjs",
            "scripts/tests/test_assemble_nsh_release.mjs",
            "scripts/pre-review.py",
        ):
            with self.subTest(path=path), redirect_stdout(io.StringIO()) as output:
                self.assertEqual(pre_review.main(["--plan", "--files", path]), 0)
                commands = [step["cmd"] for step in json.loads(output.getvalue())["steps"]]
                self.assertEqual(
                    commands.count(["make", "nsh-release-test"]), int(path.endswith(".mjs"))
                )

    def test_real_manifest_gate_is_scoped_and_propagates_failure(self):
        for path in (
            "clients/gui/package.json",
            "clients/gui/scripts/test-manifest.json",
            "scripts/ci-scope.py",
            "scripts/tests/test_ci_contracts.py",
        ):
            with self.subTest(path=path):
                commands = [step["cmd"] for step in pre_review.build_steps(ROOT, [path])]
                self.assertEqual(commands.count(["make", "gui-manifest-fast"]), 1)
        with patch.object(
            pre_review.subprocess,
            "run",
            side_effect=lambda cmd, **kw: subprocess.CompletedProcess(
                cmd, 7 if cmd == ["make", "gui-manifest-fast"] else 0
            ),
        ):
            self.assertEqual(pre_review.main(["--files", "clients/gui/package.json"]), 7)

    def test_routes_rust_gui_protocol_python_and_docs(self):
        steps = pre_review.build_steps(
            ROOT,
            [
                "core/host/src/updates.rs",
                "clients/gui/renderer/src/Composer.tsx",
                "schemas/areal-host-protocol-v1.json",
                "scripts/pre-review.py",
                "docs/features.md",
            ],
        )
        ids = [step["id"] for step in steps]
        self.assertEqual(
            ids,
            [
                "public-hygiene",
                "desktop-ipc-freeze",
                "check-transitional",
                "check-references",
                "check-fault-isolation-gates",
                "gate-delta",
                "host-protocol-fast",
                "rust-fmt",
                "rust-clippy",
                "rust-size",
                "gui-build-graph",
                "shell-transitions",
                "popup-anchor-lint",
                "gui-vp-check",
                "gui-copy-budget",
                "gui-ui-honesty",
                "gui-verify-i18n",
                "gui-design-system-audit",
                "gui-terms-lint",
                "python-ruff-check",
                "python-ruff-format",
                "docs-check",
            ],
        )
        clippy = next(step for step in steps if step["id"] == "rust-clippy")
        self.assertEqual(
            clippy["cmd"],
            ["cargo", "clippy", "--locked", "-p", "areal-host", "--tests", "--", "-D", "warnings"],
        )
        vp_check = next(step for step in steps if step["id"] == "gui-vp-check")
        self.assertIn("renderer/src/Composer.tsx", vp_check["cmd"])

    def test_review_only_delegates_exact_push_commands_on_clean_branch(self):
        changed = ["core/host/src/updates.rs", "docs/api/host.md"]
        checks = pre_review._load_check_changed(ROOT)
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        plan = checks.ci_scope.build_plan(changed, {"baseRevision": "HEAD"}, manifest)
        checks.prepare_push(ROOT, plan)
        duplicates = {
            "rust-fmt",
            "docs-check",
            "rust-size",
            "check-references",
            "check-transitional",
            "public-hygiene",
        }
        for status, altered in (([], False), ([" M file"], False), ([], True)):
            with (
                self.subTest(status=status, altered=altered),
                patch.object(pre_review, "collect_changed_files", return_value=changed),
                patch.object(pre_review, "resolve_design_base", return_value="base"),
                patch.object(pre_review, "_git_lines", return_value=status),
                patch.object(checks.ci_scope, "repository_plan", return_value=plan),
                patch.object(checks, "prepare_push"),
                redirect_stdout(io.StringIO()) as output,
            ):
                if altered:
                    for item in plan["items"]:
                        item["command"] = ["true"]
                self.assertEqual(pre_review.main(["--plan", "--base", "origin/main"]), 0)
                ids = {item["id"] for item in json.loads(output.getvalue())["steps"]}
                self.assertEqual(ids & duplicates, duplicates if status or altered else set())
                self.assertIn("check-fault-isolation-gates", ids)
                self.assertIn("check-changed-contracts" if status else "check-changed-push", ids)

    def test_rust_clippy_deduplicates_only_when_clean_push_plan_schedules_rust_lint(self):
        rust_path = ["core/host/src/updates.rs"]
        expected_clippy = [
            "cargo",
            "clippy",
            "--locked",
            "-p",
            "areal-host",
            "--tests",
            "--",
            "-D",
            "warnings",
        ]

        # 1) 干净分支且 push 计划包含 rust-lint (make lint) 时跳过重复的 per-crate rust-clippy。
        with (
            patch.object(pre_review, "collect_changed_files", return_value=rust_path),
            patch.object(pre_review, "resolve_design_base", return_value="abc"),
            patch.object(pre_review, "_git_lines", return_value=[]),
            patch.object(pre_review, "push_covered_steps", return_value={"rust-clippy"}) as probe,
            redirect_stdout(io.StringIO()) as output,
        ):
            self.assertEqual(pre_review.main(["--plan", "--base", "origin/main"]), 0)
            probe.assert_called_once_with(pre_review.ROOT, "origin/main")
            steps = json.loads(output.getvalue())["steps"]
            ids = [item["id"] for item in steps]
            self.assertNotIn("rust-clippy", ids)
            self.assertEqual(
                steps[-1]["cmd"][1:],
                ["scripts/check-changed.py", "--base", "origin/main", "--phase", "push"],
            )

        # 2) 干净分支但 push 计划未调度 rust-lint 时保留 rust-clippy --locked。
        with (
            patch.object(pre_review, "collect_changed_files", return_value=rust_path),
            patch.object(pre_review, "resolve_design_base", return_value="abc"),
            patch.object(pre_review, "_git_lines", return_value=[]),
            patch.object(pre_review, "push_covered_steps", return_value=set()),
            redirect_stdout(io.StringIO()) as output,
        ):
            self.assertEqual(pre_review.main(["--plan", "--base", "origin/main"]), 0)
            steps = json.loads(output.getvalue())["steps"]
            clippy = next(item for item in steps if item["id"] == "rust-clippy")
            self.assertEqual(clippy["cmd"], expected_clippy)

        # 3) 脏工作区（phase=contracts）不调度 push 计划，保留 rust-clippy --locked。
        with (
            patch.object(pre_review, "collect_changed_files", return_value=rust_path),
            patch.object(pre_review, "resolve_design_base", return_value="abc"),
            patch.object(pre_review, "_git_lines", return_value=[" M core/host/src/updates.rs"]),
            redirect_stdout(io.StringIO()) as output,
        ):
            self.assertEqual(pre_review.main(["--plan", "--base", "origin/main"]), 0)
            steps = json.loads(output.getvalue())["steps"]
            clippy = next(item for item in steps if item["id"] == "rust-clippy")
            self.assertEqual(clippy["cmd"], expected_clippy)
            self.assertEqual(steps[-1]["id"], "check-changed-contracts")

        # 4) --files 定向验收不运行 check-changed，保留 rust-clippy --locked。
        with redirect_stdout(io.StringIO()) as output:
            self.assertEqual(pre_review.main(["--plan", "--files", *rust_path]), 0)
            steps = json.loads(output.getvalue())["steps"]
            clippy = next(item for item in steps if item["id"] == "rust-clippy")
            self.assertEqual(clippy["cmd"], expected_clippy)
            self.assertNotIn("scripts/check-changed.py", output.getvalue())

    def test_push_plan_schedules_rust_lint_inspects_real_check_changed_plan(self):
        fake_plan = {
            "paths": ["core/host/src/updates.rs"],
            "source": {"headRevision": "head", "baseRevision": "base"},
            "items": [
                {
                    "id": "rust-lint",
                    "command": ["make", "lint"],
                    "phase": "commit",
                    "group": "verify",
                    "dependsOn": [],
                    "requires": [],
                    "platforms": ["darwin", "linux"],
                }
            ],
        }
        check_changed = pre_review._load_check_changed(ROOT)
        with (
            patch.object(check_changed.ci_scope, "repository_plan", return_value=fake_plan),
            patch.object(check_changed, "prepare_push"),
        ):
            self.assertEqual(pre_review.push_covered_steps(ROOT, "origin/main"), {"rust-clippy"})

        for invalid in (
            {**fake_plan, "paths": ["Makefile"]},
            {**fake_plan, "items": [{**fake_plan["items"][0], "platforms": []}]},
        ):
            with (
                patch.object(check_changed.ci_scope, "repository_plan", return_value=invalid),
                patch.object(check_changed, "prepare_push"),
            ):
                self.assertEqual(pre_review.push_covered_steps(ROOT, "origin/main"), set())

        no_lint_plan = {**fake_plan, "items": []}
        with (
            patch.object(check_changed.ci_scope, "repository_plan", return_value=no_lint_plan),
            patch.object(check_changed, "prepare_push"),
        ):
            self.assertFalse(pre_review.push_covered_steps(ROOT, "origin/main"))

        other_cmd_plan = {
            **fake_plan,
            "items": [{**fake_plan["items"][0], "command": ["make", "other"]}],
        }
        with (
            patch.object(check_changed.ci_scope, "repository_plan", return_value=other_cmd_plan),
            patch.object(check_changed, "prepare_push"),
        ):
            self.assertFalse(pre_review.push_covered_steps(ROOT, "origin/main"))

        scoped_covered_plan = {
            **fake_plan,
            "items": [
                {
                    **fake_plan["items"][0],
                    "command": [
                        "python3",
                        "scripts/local-cargo.py",
                        "clippy",
                        "--locked",
                        "-p",
                        "areal-cli",
                        "-p",
                        "areal-host",
                        "--all-targets",
                        "--",
                        "-D",
                        "warnings",
                    ],
                }
            ],
        }
        with (
            patch.object(
                check_changed.ci_scope, "repository_plan", return_value=scoped_covered_plan
            ),
            patch.object(check_changed, "prepare_push"),
        ):
            self.assertEqual(pre_review.push_covered_steps(ROOT, "origin/main"), {"rust-clippy"})

        scoped_missing_crate_plan = {
            **fake_plan,
            "items": [
                {
                    **fake_plan["items"][0],
                    "command": [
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
                }
            ],
        }
        with (
            patch.object(
                check_changed.ci_scope, "repository_plan", return_value=scoped_missing_crate_plan
            ),
            patch.object(check_changed, "prepare_push"),
        ):
            self.assertEqual(pre_review.push_covered_steps(ROOT, "origin/main"), set())

        # 真实 prepare_push 链路：叶子 .rs 走 local-cargo 定向 clippy，非 .rs 夹具回退 make lint，两者均覆盖 rust-clippy。
        for paths, expect_make_lint in (
            (["clients/cli/src/models.rs"], False),
            (
                [
                    "core/app-server/src/task_mode/calendar-literals.json",
                    "core/app-server/src/task_mode/calendar_tests.rs",
                ],
                True,
            ),
            (["core/mcp/tests/mrtr.py", "core/mcp/tests/mrtr.rs"], True),
        ):
            with self.subTest(paths=paths):
                real_plan = check_changed.ci_scope.build_plan(
                    paths,
                    {"headRevision": "HEAD", "sourceRevision": "HEAD", "baseRevision": "HEAD"},
                    json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text()),
                    root=ROOT,
                )
                with patch.object(
                    check_changed.ci_scope, "repository_plan", return_value=real_plan
                ):
                    self.assertIn("rust-clippy", pre_review.push_covered_steps(ROOT, "origin/main"))
                lint_cmd = next(
                    item["command"] for item in real_plan["items"] if item["id"] == "rust-lint"
                )
                if expect_make_lint:
                    self.assertEqual(lint_cmd, ["make", "lint"])
                else:
                    self.assertEqual(lint_cmd[:3], ["python3", "scripts/local-cargo.py", "clippy"])

    def test_desktop_freeze_routes_health_baseline_and_checker_changes(self):
        for path in (
            "clients/gui/health-baseline.json",
            "clients/gui/scripts/check-desktop-ipc-freeze.cjs",
        ):
            with self.subTest(path=path):
                ids = [step["id"] for step in pre_review.build_steps(ROOT, [path], base="HEAD")]
                self.assertIn("desktop-ipc-freeze", ids)

    def test_nsh_version_lint_routes_for_nsh_and_pin_files(self):
        for path in (
            "clients/nsh/scripts/nsh.sh",
            "scripts/check-nsh-macos.sh",
            ".github/workflows/nsh.yml",
            "scripts/check-nsh-version.py",
        ):
            with self.subTest(path=path):
                ids = [step["id"] for step in pre_review.build_steps(ROOT, [path])]
                self.assertIn("check-nsh-version", ids)

    def test_gate_delta_uses_merge_base_and_selected_files(self):
        with patch.object(pre_review, "resolve_design_base", return_value="abc") as resolve:
            steps = pre_review.build_steps(
                ROOT, ["file.rs", "docs/x.md"], scoped_files=True, base="origin/main"
            )
        resolve.assert_called_once_with(ROOT, "origin/main")
        self.assertEqual(
            next(s["cmd"] for s in steps if s["id"] == "gate-delta")[1:],
            ["scripts/check-gate-delta.py", "--base", "abc", "--files", "file.rs"],
        )
        with patch.object(pre_review, "resolve_design_base", return_value=None):
            self.assertNotEqual(pre_review.main(["--files", "file.rs"]), 0)

    def test_empty_change_only_runs_public_hygiene(self):
        steps = pre_review.build_steps(ROOT, [])
        self.assertEqual([step["id"] for step in steps], ["public-hygiene"])

    def test_shared_token_sources_and_generated_files_use_their_own_checks(self):
        source = "packages/ui-tokens/src/theme.ts"
        generated = "packages/ui-tokens/src/generated/palette.ts"
        steps = pre_review.build_steps(ROOT, [source, generated], base="HEAD")
        commands = {step["id"]: step["cmd"] for step in steps}
        self.assertEqual(commands["ui-tokens-check"][-2:], ["@areal/ui-tokens", "check"])
        self.assertEqual(commands["gui-vp-check"][-1], str(ROOT / source))
        self.assertNotIn("--skip-visual", commands["nsh-smoke"])

    def test_browser_automation_runs_workspace_checks(self):
        source = "packages/browser-automation/src/modeBWorker.ts"
        steps = pre_review.build_steps(ROOT, [source], base="HEAD")
        commands = {step["id"]: step["cmd"] for step in steps}
        self.assertEqual(
            commands["browser-automation-check"][-2:], ["@areal/browser-automation", "check"]
        )
        self.assertEqual(commands["gui-vp-check"][-1], str(ROOT / source))

    def test_gui_markdown_only_allows_unmatched_vp_patterns(self):
        steps = pre_review.build_steps(ROOT, ["clients/gui/AGENTS.md"])
        command = next(step["cmd"] for step in steps if step["id"] == "gui-vp-check")
        self.assertEqual(command[-3:], ["check", "--no-error-on-unmatched-pattern", "AGENTS.md"])

    def test_root_english_docs_trigger_docs_check(self):
        for doc in ("README.en.md", "CONTRIBUTING.en.md", "PRODUCT.en.md", "SECURITY.en.md"):
            steps = pre_review.build_steps(ROOT, [doc])
            self.assertEqual(
                [step["id"] for step in steps],
                [
                    "public-hygiene",
                    *(["website-build", "website"] if doc == "README.en.md" else []),
                    "check-transitional",
                    "check-references",
                    "check-fault-isolation-gates",
                    "docs-check",
                ],
                f"expected docs-check for {doc}",
            )

    def test_invalid_base_ref_fails_closed(self):
        with self.assertRaises(RuntimeError):
            pre_review.collect_changed_files(ROOT, base="refs/heads/nonexistent-pre-review-base")
        rc = pre_review.main(["--plan", "--base", "refs/heads/nonexistent-pre-review-base"])
        self.assertNotEqual(rc, 0)

    def test_configured_ci_base_precedes_pushed_branch_upstream(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                subprocess.run(
                    ["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.test", *args],
                    cwd=root,
                    check=True,
                    capture_output=True,
                )

            git("init", "-q", "-b", "topic")
            git("commit", "--allow-empty", "-qm", "base")
            git("update-ref", "refs/remotes/origin/main", "HEAD")
            (root / "change.txt").write_text("already pushed")
            git("add", "change.txt")
            git("commit", "-qm", "first review")
            git("branch", "pushed")
            git("branch", "--set-upstream-to=pushed")
            git("config", "areal.ciBase", "refs/remotes/origin/main")
            with patch.object(pre_review, "ROOT", root), redirect_stdout(io.StringIO()) as output:
                self.assertEqual(pre_review.main(["--plan"]), 0)
            plan = json.loads(output.getvalue())
            self.assertEqual(plan["changed"], ["change.txt"])
            self.assertEqual(
                plan["steps"][-1]["cmd"][-3:], ["refs/remotes/origin/main", "--phase", "push"]
            )
            git("config", "areal.ciBase", "refs/remotes/origin/missing")
            self.assertEqual(pre_review.detect_default_base(root), "@{upstream}")

    def test_scoped_files_uses_targeted_rustfmt_instead_of_workspace_all(self):
        steps = pre_review.build_steps(
            ROOT,
            ["core/host/src/service_run.rs"],
            scoped_files=True,
        )
        rust_fmt = next(step for step in steps if step["id"] == "rust-fmt")
        self.assertEqual(
            rust_fmt["cmd"],
            ["rustfmt", "--edition", "2024", "--check", "core/host/src/service_run.rs"],
        )

    def test_uds_checks_on_macos_only(self):
        path = "clients/client-transport/src/uds_blocking.rs"
        args = "--locked -p areal-client-transport --no-default-features --features uds".split()
        for platform in ("darwin", "linux"):
            with patch.object(pre_review.sys, "platform", platform):
                commands = [s["cmd"] for s in pre_review.build_steps(ROOT, [path])]
            lint = ["cargo", "clippy", *args, "--tests", "--", "-D", "warnings"]
            for command in (["cargo", "test", *args], lint):
                self.assertEqual(commands.count(command), int(platform == "darwin"))

    def test_standalone_workspace_crates_are_excluded_from_root_clippy(self):
        self.assertIsNone(
            pre_review.crate_name_for_path(ROOT, "clients/nsh/ext/areal-nsh-native/src/lib.rs")
        )
        steps = pre_review.build_steps(
            ROOT,
            [
                "clients/client-core/src/lib.rs",
                "clients/nsh/ext/areal-nsh-native/src/lib.rs",
            ],
        )
        clippy = next(step for step in steps if step["id"] == "rust-clippy")
        self.assertIn("areal-client-core", clippy["cmd"])
        self.assertNotIn("areal-nsh-native", clippy["cmd"])
        self.assertIn("nsh-smoke", [step["id"] for step in steps])

    def test_gui_ui_changes_schedule_i18n_design_audit_and_terms_lint_with_design_base(self):
        expected_base = pre_review.resolve_design_base(ROOT, "HEAD")
        self.assertIsNotNone(expected_base)
        for path in (
            "clients/gui/renderer/src/Composer.tsx",
            "packages/ui-tokens/src/theme.ts",
        ):
            with self.subTest(path=path):
                steps = pre_review.build_steps(ROOT, [path], base="HEAD")
                by_id = {step["id"]: step for step in steps}
                self.assertIn("gui-verify-i18n", by_id)
                self.assertEqual(
                    by_id["gui-verify-i18n"]["cmd"],
                    ["node", "clients/gui/scripts/verify-i18n.mjs"],
                )
                self.assertIn("gui-design-system-audit", by_id)
                self.assertEqual(
                    by_id["gui-design-system-audit"]["cmd"],
                    ["node", "clients/gui/scripts/design-system-audit.mjs"],
                )
                self.assertEqual(
                    by_id["gui-design-system-audit"].get("env"),
                    {"AREAL_DESIGN_BASE": expected_base},
                )
                self.assertIn("gui-terms-lint", by_id)
                self.assertEqual(
                    by_id["gui-terms-lint"]["cmd"],
                    ["node", "clients/gui/scripts/terms-lint.mjs"],
                )

    def test_reading_journey_runs_p0_once_without_sibling_fanout(self):
        src = "clients/gui/renderer/src/"
        cmd = ["node", "--test", "clients/gui/scripts/reading-stream-p0.test.mjs"]
        for paths, count in (
            ([src + "messages/useOlderHistory.ts", src + "messages/useReadingLayout.ts"], 1),
            (["clients/gui/scripts/support/reading-frame-probe.mjs"], 1),
            ([src + "messages/readingChromeStore.ts", "docs/features.md"], 0),
            ([src + "UserPromptEdit.css"], 0),
        ):
            with self.subTest(paths=paths):
                steps = pre_review.build_steps(ROOT, paths, scoped_files=True, base="HEAD")
                self.assertEqual([step["cmd"] for step in steps].count(cmd), count)
                if src + "UserPromptEdit.css" in paths:
                    self.assertIn("gui-design-system-audit", [step["id"] for step in steps])

    def test_geometry_journeys_are_scoped_and_deduplicated(self):
        src = "clients/gui/renderer/src/"
        shared = "clients/gui/scripts/support/ui-geometry.mjs"
        for paths, nav, plugin, layout in (
            ([src + "Messages.tsx", src + "Composer.tsx"], 1, 0, 0),
            ([src + "settings/plugin-center/PluginManagement.tsx"], 0, 1, 0),
            ([shared, src + "DraftComposer.tsx", src + "settings/PluginCenter.css"], 1, 1, 1),
            (
                [src + "app-shell/SidePane.tsx", "clients/gui/renderer/test-fixtures/cockpit.tsx"],
                0,
                0,
                1,
            ),
            ([src + "messages/readingChromeStore.ts", "docs/features.md"], 0, 0, 0),
        ):
            with self.subTest(paths=paths):
                steps = pre_review.build_steps(ROOT, paths, scoped_files=True, base="HEAD")
                commands = [step["cmd"] for step in steps]
                prefix = ["pnpm", "--dir", "clients/gui", "run"]
                self.assertEqual(commands.count([*prefix, "test:navigation-cache"]), nav)
                self.assertEqual(commands.count([*prefix, "test:plugin-detail-geometry"]), plugin)
                self.assertEqual(commands.count([*prefix, "test:cockpit-layout"]), layout)

    def test_gui_scripts_only_changes_skip_ui_only_parity_checks(self):
        steps = pre_review.build_steps(ROOT, ["clients/gui/scripts/check.mjs"])
        ids = [step["id"] for step in steps]
        self.assertIn("gui-vp-check", ids)
        self.assertNotIn("gui-verify-i18n", ids)
        self.assertNotIn("gui-design-system-audit", ids)
        self.assertNotIn("gui-terms-lint", ids)

    def test_main_passes_step_env_with_areal_design_base_to_subprocess(self):
        expected_base = pre_review.resolve_design_base(ROOT, "HEAD")
        self.assertIsNotNone(expected_base)
        calls: list[tuple[list[str], dict[str, str] | None]] = []

        def fake_run(cmd, cwd=None, env=None, check=False, **kwargs):
            calls.append((list(cmd), env))
            return subprocess.CompletedProcess(cmd, 0)

        with patch.object(pre_review, "resolve_design_base", return_value=expected_base):
            with patch.object(pre_review.subprocess, "run", side_effect=fake_run):
                rc = pre_review.main(
                    ["--base", "HEAD", "--files", "clients/gui/renderer/src/Composer.tsx"]
                )
        self.assertEqual(rc, 0)
        audit_calls = [
            env
            for cmd, env in calls
            if cmd == ["node", "clients/gui/scripts/design-system-audit.mjs"]
        ]
        self.assertEqual(len(audit_calls), 1)
        self.assertIsNotNone(audit_calls[0])
        self.assertEqual(audit_calls[0]["AREAL_DESIGN_BASE"], expected_base)

    def test_nsh_external_visual_inputs_and_empty_or_unavailable_scope(self):
        full = [["bash", "clients/nsh/scripts/smoke.sh"]]
        skip = [["bash", "clients/nsh/scripts/smoke.sh", "--skip-visual"]]
        full_p = (
            "design/tokens/focus.css packages/ui-tokens/scripts/nsh-export.mts "
            "clients/gui/scripts/sync-nsh-tokens.mjs scripts/sync-nsh-tokens.mjs "
            "clients/nsh/shared/hostRpcError.ts "
            "clients/nsh/transports/unknown.ts clients/client-ts/src/unknown.ts "
            "clients/client-ts/src/task-center-filter/filter.ts "
            "clients/client-ts/src/task-center-filter/predicates.ts "
            "clients/client-ts/src/task-center-filter/index.ts"
        ).split()
        skip_p = (
            "clients/client-ts/src/command-identity/index.ts "
            "clients/client-ts/src/command-identity/index.test.ts "
            "clients/nsh/tests/unit/sample.test.ts clients/nsh/shared/scopedOperationLedger.ts"
        ).split()
        for want, paths in ((full, full_p), (skip, skip_p)):
            for p in paths:
                steps = pre_review.build_steps(ROOT, [p], base="HEAD")
                self.assertEqual([s["cmd"] for s in steps if s["id"] == "nsh-smoke"], want, p)
        self.assertTrue(pre_review.needs_nsh_visual([]))
        p1 = patch.object(pre_review, "collect_changed_files", return_value=[])
        p2 = patch.object(pre_review, "_git_lines", return_value=[])
        with p1, p2:
            for env in ({}, {"AREAL_NSH_FULL_VISUAL": "1"}):
                with patch.dict(os.environ, env):
                    self.assertEqual(pre_review.main(["--plan", "--base", "HEAD"]), 2)
        for bad in (
            ["--files"],
            ["--files", ""],
            ["--files", "   "],
            ["--base", "refs/heads/no-nsh"],
        ):
            self.assertEqual(pre_review.main(["--plan", *bad]), 2)
        with patch.object(pre_review, "detect_default_base", return_value=None):
            self.assertEqual(pre_review.main(["--plan"]), 2)

    def test_relocated_sync_nsh_tokens_and_domain_contract_trigger_unit_steps(self):
        for path in ("scripts/sync-nsh-tokens.mjs", "scripts/tests/test_sync_nsh_tokens.mjs"):
            steps = pre_review.build_steps(ROOT, [path], scoped_files=True, base="HEAD")
            self.assertIn(
                ["node", "--test", "scripts/tests/test_sync_nsh_tokens.mjs"],
                [s["cmd"] for s in steps],
                path,
            )
        for path in (
            "scripts/verify-domain-contract.mjs",
            "scripts/tests/test_verify_domain_contract.mjs",
        ):
            steps = pre_review.build_steps(ROOT, [path], scoped_files=True, base="HEAD")
            self.assertIn(
                ["node", "--test", "scripts/tests/test_verify_domain_contract.mjs"],
                [s["cmd"] for s in steps],
                path,
            )


if __name__ == "__main__":
    unittest.main()
