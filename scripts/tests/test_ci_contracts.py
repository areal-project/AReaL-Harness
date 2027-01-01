"""门禁、路径映射和独立审计的离线故障注入。"""

import importlib.util
import copy
import contextlib
import io
import json
import os
import re
from pathlib import Path
import subprocess
import tempfile
import textwrap
import shutil
import sys
import tomllib
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / f"scripts/{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


scope = load("ci-scope")
audit = load("dependency-audit")
gate = load("ci-gate")
preflight = load("ci-preflight")
docs = load("check-docs")
timing = load("ci-timing")


class CiContracts(unittest.TestCase):
    def test_local_and_ci_guardrails(self):
        review = load("pre-review")
        workflow = (ROOT / ".github/workflows/website.yml").read_text()
        for event in ("pull_request", "push"):
            # 用同级事件作边界，避免另一个事件的路径掩盖漏配。
            trigger = re.split(r"^    \w+:", workflow.split(f"    {event}:\n", 1)[1], flags=re.M)[0]
            for path in ("README.md", "README.en.md", "website/**"):
                self.assertIn(f'- "{path}"', trigger.split("paths:")[1])
                commands = [step["cmd"] for step in review.build_steps(ROOT, [path])]
                self.assertLess(
                    commands.index(["npm", "--prefix", "website", "run", "build"]),
                    commands.index(["node", "website/scripts/check.mjs"]),
                )
        path = "clients/gui/packages/workbench/client/desktop-contract/transport.ts"
        base = scope.git(ROOT, "rev-parse", "HEAD").decode().strip()
        cmd = ["node", "clients/gui/scripts/check-desktop-ipc-freeze.cjs", "--base", base]
        self.assertIn(cmd, [s["cmd"] for s in review.build_steps(ROOT, [path], base="HEAD")])
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        plan = scope.build_plan([path], {"baseRevision": base}, manifest)
        self.assertIn(
            cmd, [i["command"] for i in load("check-changed").select_checks(plan, "push", {})]
        )
        self.assertIn(
            ["python3", "scripts/check-fault-isolation-gates.py"],
            [i["command"] for i in plan["items"] if i["group"] == "early"],
        )
        self.assertIn(
            ["python3", "scripts/check-nsh-version.py"],
            [i["command"] for i in plan["items"] if i["group"] == "early"],
        )

    def test_workspace_version_matches_gui_and_standalone_cargo_locks(self):
        # 防止发版只更新根 Cargo.lock 而遗漏独立 NSH 工作区锁文件，导致macOS NSH 验收 在 --locked 阶段失败。
        self.assertEqual(load("set-version").check_versions(ROOT), [])
        self.assertEqual(load("check-nsh-version").check_nsh_versions(ROOT), [])

    def test_local_macos_event_policy_and_gate(self):
        docs = scope.impact([".github/README.md", ".github/HELP.md"])
        self.assertFalse(docs["unknown"] or docs["code"] or docs["audit"])
        self.assertTrue(scope.impact([".github/other/file.md"])["unknown"])
        with tempfile.TemporaryDirectory() as directory:
            root = self._init_temp_repo(Path(directory) / "repo")
            event = root.parent / "event.json"
            base = scope.git(root, "rev-parse", "HEAD").decode().strip()
            (root / "Cargo.lock").write_text("version = 4\n")
            (root / "clients/gui/scripts/conversation-continue-smoke.mjs").touch()
            scope.git(root, "add", ".")
            scope.git(root, "commit", "-qm", "lock")
            head = scope.git(root, "rev-parse", "HEAD").decode().strip()
            merge = self.merge_checkout(root, base, head)
            pr = {
                "number": 42,
                "base": {"sha": base, "ref": "main", "repo": {"full_name": "owner/repo"}},
                "head": {"sha": head},
                "draft": True,
            }
            for name, payload, native in [
                ("pull_request", {"pull_request": pr}, False),
                (
                    "pull_request",
                    {"pull_request": {**pr, "labels": [{"name": "run-macos"}]}},
                    False,
                ),
                ("schedule", {}, False),
                ("workflow_dispatch", {}, False),
                ("push", {"before": base, "after": merge}, False),
                ("merge_group", {"merge_group": {"base_sha": base, "head_sha": merge}}, False),
                ("workflow_dispatch", {"inputs": {"macos_diagnostic": "true"}}, True),
                ("workflow_dispatch", {"inputs": {"qualification": "macos-baseline"}}, True),
            ]:
                event.write_text(json.dumps(payload))
                env = {**self.pr_environment(event, merge), "GITHUB_EVENT_NAME": name}
                with self.subTest(event=name, native=native), patch.dict(os.environ, env):
                    plan = scope.repository_plan(root, local_macos=True, merge_queue_all_macos=True)
                    groups = {i["group"] for i in plan["items"]}
                    self.assertEqual(bool(scope.macos_partitions(plan)), native)
                    self.assertEqual("native-macos-smoke" in plan.get("localMacOS", []), not native)
                    self.assertEqual(scope.canonical_plan_hash(plan), plan["planHash"])
                    manifest = json.loads(
                        (root / "clients/gui/scripts/test-manifest.json").read_text()
                    )
                    shadow = scope.linux_web_core_matrix(plan, manifest)["include"]
                    self.assertEqual(
                        "smoke:test:conversation-continue" in {row["item"] for row in shadow},
                        name != "pull_request" or bool(payload["pull_request"].get("labels")),
                    )
                    self.assertEqual(
                        groups & scope.ALL_MACOS_GROUPS,
                        {"gui-native-checks", "smoke", "native", "gui-build"} if native else set(),
                    )
                    advisory_event = name in {"pull_request", "merge_group", "push"}
                    self.assertEqual("audit" in groups, not advisory_event)
                    self.assertEqual(bool(plan.get("advisoryAudit")), advisory_event)
                    self.assertEqual(sum(i["group"] == "verify-tests" for i in plan["items"]), 7)
                    self.assertTrue({"gui-browser", "gui-unit", "gui-web-core", "relay"} <= groups)
                    for workflow, jobs in scope.JOB_GROUPS.items():
                        needs = {}
                        for job, required in jobs.items():
                            active = required is None or bool(required & groups)
                            if job in {"container", "container-full"}:
                                active &= (
                                    job == "container-full"
                                ) == scope.plan_requires_full_container(plan, name)
                            needs[job] = {"result": "success" if active else "skipped"}
                        self.assertEqual(
                            gate.validate_jobs(plan, workflow, needs, event_name=name), []
                        )
                        for job in (
                            ["native-macos"]
                            if workflow == "verify"
                            else ["gui", "core-contracts", "smoke"]
                        ):
                            for bad in (
                                ["failure", "skipped", "cancelled"]
                                if native
                                else ["failure", "success"]
                            ):
                                broken = {**needs, job: {"result": bad}}
                                self.assertTrue(
                                    gate.validate_jobs(plan, workflow, broken, event_name=name)
                                )
                        if workflow == "verify":
                            for bad in (
                                ["failure", "cancelled"]
                                if advisory_event
                                else ["failure", "skipped", "cancelled"]
                            ):
                                broken = {**needs, "dependencies": {"result": bad}}
                                self.assertTrue(
                                    gate.validate_jobs(plan, workflow, broken, event_name=name)
                                )

    def test_local_macos_respects_diff_on_main_and_merge_group(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self._init_temp_repo(Path(directory) / "repo")
            event = root.parent / "event.json"
            for path, expected in [
                ("docs/readme.md", set()),
                ("website/index.html", set()),
                ("clients/gui/renderer/src/view.css", {"gui-build", "smoke"}),
                (
                    "core/engine/src/lib.rs",
                    {"gui-build", "smoke", "native", "container", "verify-tests"},
                ),
            ]:
                base = scope.git(root, "rev-parse", "HEAD").decode().strip()
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_text("changed")
                scope.git(root, "add", path)
                scope.git(root, "commit", "-qm", path)
                head = scope.git(root, "rev-parse", "HEAD").decode().strip()
                for name, payload in [
                    ("push", {"before": base, "after": head}),
                    ("merge_group", {"merge_group": {"base_sha": base, "head_sha": head}}),
                    ("workflow_dispatch", {"inputs": {"comparison_base": base}}),
                ]:
                    event.write_text(json.dumps(payload))
                    with (
                        self.subTest(path=path, event=name),
                        patch.dict(
                            os.environ, GITHUB_EVENT_PATH=str(event), GITHUB_EVENT_NAME=name
                        ),
                    ):
                        plan = scope.repository_plan(root, local_macos=True)
                        groups = {item["group"] for item in plan["items"]}
                        self.assertEqual(
                            groups & {"gui-build", "smoke", "native", "container", "verify-tests"},
                            expected - scope.ALL_MACOS_GROUPS,
                        )
                        self.assertEqual(
                            "gui-core-build" in plan["localMacOS"], "gui-build" in expected
                        )
                        self.assertEqual(
                            "native-backend" in plan["localMacOS"], "native" in expected
                        )
                        if not expected:
                            self.assertEqual(groups, {"early"})

    def test_release_macos_plan(self):
        local = load("release-macos-checks")
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.dict(os.environ, GITHUB_EVENT_NAME="", GITHUB_EVENT_PATH=""),
        ):
            root = self._init_temp_repo(Path(directory) / "repo")
            for script in ("desktop-settings", "conversation-continue"):
                (root / f"clients/gui/scripts/{script}-smoke.mjs").touch()
            scope.git(root, "add", ".")
            scope.git(root, "commit", "-qm", "journeys")
            sha = scope.git(root, "rev-parse", "HEAD").decode().strip()
            full = scope.repository_plan(root)
            plan = local.candidate_plan(root, sha)
            self.assertNotEqual(plan["planHash"], local.candidate_plan(root, sha)["planHash"])
            items = {i["id"]: i for i in plan["items"]}
            required = {i["id"] for i in full["items"] if i["group"] in scope.ALL_MACOS_GROUPS}
            self.assertTrue(
                {
                    "native-backend",
                    "native-transport",
                    "native-macos-smoke",
                    "gui-core-build",
                    "macos-process",
                    "native-contract:test:macos-dmg",
                    "native-contract:test:macos-signing",
                    "smoke:test:desktop-settings",
                }
                <= required
            )
            if any(
                "test:host-matrix" in i.get("expectedTests", {}).get("linux", [])
                for i in full["items"]
            ):
                required.add("staged-host")
            self.assertEqual(
                set(items),
                required
                | {
                    "portable:desktop",
                    "portable:ui",
                    "portable:renderer",
                    "strict-codesign",
                    "desktop-soak",
                    "nsh",
                },
            )
            for item in full["items"]:
                if item["id"] in required:
                    self.assertEqual(items[item["id"]]["command"], item["command"])
            soak = items["desktop-soak"]["command"]
            for flag, value in (
                ("--suites", "soak"),
                ("--soak-mode", "desktop"),
                ("--soak-cycles", "6"),
                ("--soak-bg-dwell-ms", "2200"),
            ):
                self.assertEqual(soak[soak.index(flag) + 1], value)
            self.assertIn("--strict", soak)
            self.assertIn("smoke:test:conversation-continue", required)
            nsh = (ROOT / ".github/workflows/nsh.yml").read_text()
            self.assertIn("scripts/check-nsh-macos.sh", items["nsh"]["command"])
            self.assertIn("scripts/check-nsh-macos.sh", nsh)
            checks = (ROOT / "scripts/check-nsh-macos.sh").read_text()
            self.assertIn(re.search(r"NSH_SHA256: ([a-f0-9]{64})", nsh)[1], checks)
            for step in (
                "sync-nsh-tokens.mjs --check",
                "scripts/nsh.sh build .",
                "bash scripts/smoke.sh",
                "build-macos-backend",
                "tsc --noEmit",
                "verify-graph",
                "git diff --exit-code -- nsh.lock",
                "verification/verify.sh rust-tests",
            ):
                self.assertIn(step, checks)
            ci = (ROOT / ".github/workflows/ci.yml").read_text()
            binaries = re.search("for bin in (target/debug/[^;]+); do", ci)[1]
            command = items["strict-codesign"]["command"][-1]
            self.assertEqual(
                command.split(" in ")[1].split(";")[0], binaries.replace("target/debug/", "")
            )
            self.assertIn("codesign --verify --strict", command)
            self.assertEqual(plan["planHash"], scope.canonical_plan_hash(plan))
            report = {
                "platform": "darwin",
                "identity": gate.evidence.current_identity(plan),
                "status": "passed",
                "results": [{"id": i, "status": "passed", "exitCode": 0} for i in items],
            }
            report["evidence"] = gate.evidence.build(plan, report)
            self.assertEqual(local.failures(plan, report), [])
            for key, value in [("sourceRevision", "other"), ("planHash", "stale")]:
                bad = copy.deepcopy(report)
                bad["identity"][key] = value
                self.assertTrue(local.failures(plan, bad))
            bad = copy.deepcopy(report)
            bad["results"][0].update(status="blocked", exitCode=None)
            bad["evidence"] = gate.evidence.build(plan, bad)
            self.assertTrue(local.failures(plan, bad))
            report["results"].pop()
            report["evidence"] = gate.evidence.build(plan, report)
            self.assertIn("missing required check nsh", local.failures(plan, report))
            with self.assertRaises(ValueError):
                local.candidate_plan(root, "0" * 40)
            (root / "dirty").touch()
            with self.assertRaises(ValueError):
                local.candidate_plan(root, sha)

    def test_release_macos_includes_staged_host_when_registered(self):
        local = load("release-macos-checks")
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.dict(os.environ, GITHUB_EVENT_NAME="", GITHUB_EVENT_PATH=""),
        ):
            root = self._init_temp_repo(Path(directory) / "repo")
            path = root / "clients/gui/scripts/test-manifest.json"
            manifest = [
                i for i in json.loads(path.read_text()) if i["script"] != "test:host-matrix"
            ]
            manifest.append(
                {
                    "script": "test:host-matrix",
                    "platforms": ["darwin", "linux"],
                    "layer": "contract",
                    "requires": ["core-binary", "native-runtime"],
                }
            )
            path.write_text(json.dumps(manifest))
            scope.git(root, "commit", "-qam", "staged Host")
            sha = scope.git(root, "rev-parse", "HEAD").decode().strip()
            plan = local.candidate_plan(root, sha)
            tests = [i for i in plan["items"] if "test:host-matrix" in i["command"]]
            self.assertEqual(len(tests), 1)
            self.assertIn("gui-core-build", tests[0]["dependsOn"])

            # 固定三个实际计划项，避免其他未运行的检查掩盖此处的门禁结果。
            selected = {"portable:desktop", "gui-core-build", "staged-host"}
            plan["items"] = [item for item in plan["items"] if item["id"] in selected]
            plan["planHash"] = scope.canonical_plan_hash(plan)
            desktop = next(i for i in plan["items"] if i["id"] == "portable:desktop")
            core = root / "target/debug/areal"
            core.parent.mkdir(parents=True)
            core.touch(mode=0o755)
            dist = root / "clients/gui/packages/client/dist/node/host-client.cjs"
            dist.parent.mkdir(parents=True)
            for exit_code in (1, 0):
                dist.write_text("previous")
                observed = []

                def run(command, **kwargs):
                    if command == desktop["command"]:
                        if not exit_code:
                            dist.write_text("current")
                        return subprocess.CompletedProcess(command, exit_code)
                    if command == tests[0]["command"]:
                        observed.append(dist.read_text())
                    return subprocess.CompletedProcess(command, 0)

                with (
                    self.subTest(desktop_exit=exit_code),
                    patch.dict(os.environ, AREAL_CORE_BIN=str(core)),
                    patch.object(local.preflight, "artifacts", return_value={}),
                    contextlib.redirect_stdout(io.StringIO()),
                ):
                    report = local.preflight.run_plan(
                        plan,
                        root,
                        plan["items"],
                        Path(directory) / f"out-{exit_code}",
                        platform="darwin",
                        runner=run,
                        capability_probe=lambda *_: {"python3", "native-runtime", "node-24.22.1"},
                        input_probe=lambda: plan["source"]["inputHash"],
                    )
                    rows = {r["id"]: r for r in report["results"]}
                    self.assertEqual(rows["gui-core-build"]["status"], "passed")
                    self.assertEqual(rows["portable:desktop"]["exitCode"], exit_code)
                    if exit_code:
                        self.assertEqual(report["status"], "failed")
                        self.assertTrue(local.failures(plan, report))
                        self.assertEqual(observed, [])
                        self.assertEqual(rows["staged-host"]["status"], "blocked")
                        self.assertEqual(rows["staged-host"]["blockedBy"], ["portable:desktop"])
                    else:
                        self.assertEqual(observed, ["current"])
                        self.assertEqual(rows["staged-host"]["status"], "passed")
                        self.assertEqual(local.failures(plan, report), [])

    def test_ci_reverse_dependencies_and_nextest(self):
        paths = ["core/engine/src/lib.rs"]
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, PATH=""):
            root = Path(directory)
            (root / "Cargo.toml").write_text(
                '[workspace]\nmembers = ["core/*", "clients/cli", "runtime/exec-native"]\n'
                '[workspace.dependencies]\nbackend = { package = "areal-engine", path = "core/engine" }\n'
            )
            fixtures = {
                "core/engine": '[dependencies]\nhost = { package = "areal-host", optional = true }',
                "core/host": "[target.'cfg(unix)'.build-dependencies]\nbackend.workspace = true",
                "clients/cli": '[dev-dependencies]\nareal-host = "1"',
                "core/config": "",
                "runtime/exec-native": "[target.'cfg(windows)'.dependencies]\nareal-host = \"1\"",
            }
            for member, deps in fixtures.items():
                (root / member).mkdir(parents=True)
                name = (
                    member.replace("/", "-") if member.startswith("runtime/") else Path(member).name
                )
                (root / member / "Cargo.toml").write_text(
                    f'[package]\nname = "areal-{name}"\n{deps}\n'
                )
            shards = [{"packages": ["areal-engine", "areal-host", "areal-cli", "areal-config"]}]
            with patch.object(scope, "RUST_TEST_SHARDS", shards):
                _, reverse = scope.rust_workspace_graph(root)
                self.assertEqual(
                    reverse["areal-host"],
                    {"areal-engine", "areal-cli", "areal-runtime-exec-native"},
                )
                selected = scope.rust_reverse_dependencies(root, paths)
                self.assertEqual(selected, {"areal-engine", "areal-host", "areal-cli"})
                self.assertEqual(
                    scope.rust_reverse_dependencies(root, paths + ["core/config/Cargo.toml"]),
                    selected | {"areal-config"},
                )
                self.assertEqual(
                    scope.rust_reverse_dependencies(root, ["clients/cli/src/main.rs"]),
                    {"areal-cli"},
                )
                for extra in (
                    "Cargo.toml",
                    "Cargo.lock",
                    ".cargo/config.toml",
                    "rust-toolchain.toml",
                    "scripts/a.py",
                    "schemas/a",
                    ".github/README.md",
                    "core/no-owner",
                    "runtime/exec-native/src/lib.rs",
                ):
                    self.assertIsNone(scope.rust_reverse_dependencies(root, paths + [extra]))
                (root / "core/config/Cargo.toml").write_text("[broken")
                self.assertIsNone(scope.rust_reverse_dependencies(root, paths))
                (root / "core/config/Cargo.toml").unlink()
                self.assertIsNone(scope.rust_reverse_dependencies(root, paths))
            self.assertEqual(
                scope.rust_reverse_dependencies(ROOT, ["clients/cli/src/main.rs"]), {"areal-cli"}
            )
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        plan = scope.build_plan(paths, {"baseRevision": "base"}, manifest, rust_packages=selected)
        shards = {i["id"]: i["command"] for i in plan["items"] if i["group"] == "verify-tests"}
        self.assertEqual(len(shards), 6)
        self.assertNotIn("rust-tests:runtime", shards)
        for shard_id, partition in (
            ("rust-tests:host-1", "hash:1/2"),
            ("rust-tests:host-2", "hash:2/2"),
        ):
            cmd = shards[shard_id]
            self.assertEqual(cmd[cmd.index("-E") + 1], "package(areal-host) | package(areal-cli)")
            self.assertEqual(cmd[-2:], ["--partition", partition])
        self.assertTrue(all(cmd[3:5] == ["--profile", "ci"] for cmd in shards.values()))
        self.assertIn(
            "missing required check rust-tests:host-1", gate.validate(plan, [], {"verify-tests"})
        )
        self.assertIn(
            "missing required check rust-tests:host-2", gate.validate(plan, [], {"verify-tests"})
        )
        config = tomllib.loads((ROOT / ".config/nextest.toml").read_text())
        ci = config["profile"]["ci"]
        self.assertEqual(ci["retries"], {"backoff": "fixed", "count": 1, "delay": "1s"})
        self.assertEqual(ci["overrides"][0]["priority"], 100)
        self.assertIn("terminate-after", ci["slow-timeout"])
        self.assertEqual(ci["junit"]["path"], "junit.xml")
        timing = config["profile"]["default"]["overrides"][0]
        self.assertEqual(config["test-groups"][timing["test-group"]]["max-threads"], 2)
        for module in (
            "http_model",
            "command_scopes",
            "credential_io",
            "task_mode::delegations::tests",
            "workgroup::tools",
            "browser_service",
        ):
            self.assertIn(f"test({module}::)", timing["filter"])

        host = next(
            entry
            for entry in config["profile"]["default"]["overrides"]
            if entry["filter"] == "package(areal-host)"
        )
        self.assertEqual(host["platform"], 'cfg(target_os = "macos")')
        self.assertEqual(config["test-groups"][host["test-group"]]["max-threads"], 4)

    def test_push_rust_routes_without_compiling(self):
        # 本地 --phase push 永久只跑零编译静态守卫（0 cargo / 0 pnpm / 0 nsh smoke），不拉起任何 Rust 编译。
        checks = load("check-changed")
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        for paths in (
            ["core/host/src/lib.rs"],
            ["schemas/architecture-manifest.json"],
            ["clients/nsh/app-shell/AppShell.tsx"],
            ["clients/gui/renderer/src/Composer.tsx"],
            ["Makefile", "scripts/ci-scope.py"],
            ["clients/cli/Cargo.toml"],
        ):
            with self.subTest(paths=paths):
                plan = scope.build_plan(
                    paths,
                    {"baseRevision": "HEAD", "headRevision": "HEAD", "sourceRevision": "HEAD"},
                    manifest,
                    root=ROOT,
                )
                checks.prepare_push(ROOT, plan)
                self.assertEqual(plan["planHash"], scope.canonical_plan_hash(plan))
                selected = checks.select_checks(plan, "push", {})
                ids = {item["id"] for item in selected}
                self.assertIn("push-public-hygiene", ids)
                self.assertTrue(ids <= checks.PUSH_STATIC_CHECK_IDS)
                self.assertFalse(
                    any(
                        item["command"][0] in {"cargo", "pnpm"}
                        or "clients/nsh/scripts/smoke.sh" in item["command"]
                        for item in selected
                    )
                )
        self.assertNotEqual(checks.rust_code('r"x//a"'), checks.rust_code('r"x//b"'))

    def test_daily_workflow_and_cache_contracts(self):
        workflows = ROOT / ".github/workflows"
        self.assertEqual(
            {
                path.stem
                for path in workflows.glob("*.y*ml")
                if re.search(r"(?:runs-on|os): macos-", path.read_text())
            },
            {"gui", "ci", "nsh", "gui-daily-soak", "release"},
        )
        nsh = (workflows / "nsh.yml").read_text().split("permissions:")[0]
        self.assertEqual(nsh.split("on:\n", 1)[1].strip(), "workflow_dispatch:")
        soak = (workflows / "gui-daily-soak.yml").read_text()
        self.assertIn("default: linux", soak)
        self.assertIn(
            "if: ${{ github.event_name == 'workflow_dispatch' && (inputs.platform == 'both' || inputs.platform == 'macos') }}",
            soak,
        )
        self.assertIn(
            "github.event_name == 'schedule' || inputs.platform == 'both' || inputs.platform == 'linux'",
            soak,
        )
        for name in ("ci", "dependency-audit"):
            text = (workflows / f"{name}.yml").read_text()
            self.assertIn("  schedule:", text)
            self.assertIn("  workflow_dispatch:", text)
        # gui.yml 仅保留手动 workflow_dispatch（自动化 PR / merge_group / push / schedule 的 Linux GUI 门禁统一由 ci.yml 执行）。
        gui_on = (workflows / "gui.yml").read_text().split("permissions:")[0].split("on:\n", 1)[1]
        self.assertIn("  workflow_dispatch:", gui_on)
        for automated_trigger in ("  pull_request:", "  merge_group:", "  push:", "  schedule:"):
            self.assertNotIn(automated_trigger, gui_on)
        for workflow in sorted(workflows.glob("*.yml")):
            name = workflow.stem
            text = workflow.read_text()
            with self.subTest(workflow=name):
                self.assertNotIn("actions/cache@", text)
                self.assertNotRegex(text, r"(?m)^ +cache: ")
                for step in re.split(r"(?m)^ +- ", text):
                    if "actions/cache/save@" in step or "cache-to:" in step:
                        self.assertIn("github.ref == 'refs/heads/main'", step)
                    if "actions/setup-node@" in step:
                        self.assertIn("package-manager-cache: false", step)
            if name in {"ci", "gui"}:
                if name == "ci":
                    self.assertIn("labeled, unlabeled", text)
                self.assertIn("macos_diagnostic:", text)
                for job in re.split(r"(?m)^  [a-z-]+:\n", text.split("jobs:\n", 1)[1]):
                    if "runs-on: macos-" in job:
                        self.assertIn(
                            "github.event_name == 'workflow_dispatch'", job.split("steps:")[0]
                        )
                self.assertIn("ci-scope.py --local-macos", text)
                self.assertIn("ci-gate.py --local-macos", text)
                self.assertNotIn("github.event_name != 'schedule'", text)
        ci = (workflows / "ci.yml").read_text()
        self.assertIn("- &container-npm-cache\n        uses: ./.github/actions/shared-cache", ci)
        self.assertIn("- *container-node\n      - *container-npm-cache", ci)
        self.assertIn("name: Dependency advisories (non-blocking)", ci)
        self.assertIn(
            "if: github.event_name == 'push' && github.ref == 'refs/heads/main' && needs.plan.outputs.advisory_audit == 'true'",
            ci,
        )
        ci_shadow = ci.split("  gui-web-core-shadow:\n", 1)[1].split(
            "  linux-core-contracts:\n", 1
        )[0]
        self.assertIn(
            "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')",
            ci_shadow,
        )
        self.assertIn("name: Linux checks and container Runtime", ci)
        self.assertIn("name: GUI gate", ci)
        self.assertIn("name: GUI gate", (workflows / "gui.yml").read_text())
        self.assertIn("name: Release gate", (workflows / "release.yml").read_text())
        self.assertIn(
            "name: Validate workflow definitions", (workflows / "workflow-lint.yml").read_text()
        )
        action = (ROOT / ".github/actions/shared-cache/action.yml").read_text()
        for op, suffix in (("!=", "/restore"), ("==", "")):
            self.assertRegex(
                action,
                rf"if: github.ref {op} 'refs/heads/main'\n      uses: actions/cache{suffix}@[a-f0-9]{{40}}\n",
            )
        self.assertIn(
            "continue-on-error: ${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' || github.event_name == 'push' }}",
            (workflows / "dependency-audit.yml").read_text(),
        )
        self.assertIn("needs: [scope, dependencies]", (workflows / "release.yml").read_text())
        self.assertIn(
            "Verify, GUI checks, NSH, Dependency audit", (workflows / "ci-red-main.yml").read_text()
        )
        for result in ("success", "failure", "skipped"):
            env = dict(
                NEEDED="true",
                SCOPE_RESULT="success",
                WORK_RESULT="success",
                HOMEBREW_RESULT="success",
                AUDIT_RESULT=result,
            )
            with (
                patch.dict(os.environ, env),
                patch.object(sys, "argv", ["ci-gate.py", "--workflow", "release"]),
            ):
                self.assertEqual(gate.main(), 0 if result == "success" else 1)

    def test_product_docs_require_language_navigation_in_both_directions(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            for name in ("PRODUCT.md", "PRODUCT.en.md"):
                (root / name).write_text("# Product\n")
            output = io.StringIO()
            with patch.object(docs, "ROOT", root), contextlib.redirect_stdout(output):
                self.assertEqual(docs.main(), 1)
            for name in ("PRODUCT.md", "PRODUCT.en.md"):
                self.assertIn(f"{name}:1: 第一行应为", output.getvalue())

    def test_tracked_docs_cannot_link_ignored_or_untracked_markdown(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            (root / "guide.md").write_text("[local](target.md)\n")
            (root / ".gitignore").write_text("target.md\n")
            (root / "target.md").write_text("# Local-only target\n")
            subprocess.run(["git", "add", "guide.md", ".gitignore"], cwd=root, check=True)
            for ignored in (True, False):
                if not ignored:
                    (root / ".gitignore").write_text("")
                output = io.StringIO()
                with patch.object(docs, "ROOT", root), contextlib.redirect_stdout(output):
                    result = docs.main()
                self.assertEqual(result, 1)
                self.assertIn("未纳入 Git", output.getvalue())
            subprocess.run(["git", "add", "target.md"], cwd=root, check=True)
            with patch.object(docs, "ROOT", root), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(docs.main(), 0)

    def test_red_main_issue_changes_only_for_the_current_completed_attempt(self):
        workflow = (ROOT / ".github/workflows/ci-red-main.yml").read_text()
        self.assertIn(
            "    if: (github.event.workflow_run.event == 'push' || github.event.workflow_run.event == 'schedule') && "
            "(github.event.workflow_run.conclusion == 'failure' || "
            "github.event.workflow_run.conclusion == 'success')\n",
            workflow,
        )
        script = textwrap.dedent(workflow.split("        run: |\n", 1)[1])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            log = root / "commands.jsonl"
            gh = root / "gh"
            gh.write_text(
                f"#!{sys.executable}\n"
                + textwrap.dedent("""\
                    import json, os, sys
                    args = sys.argv[1:]
                    if args[0] == "api":
                        if os.environ.get("API_FAIL"):
                            sys.exit(1)
                        if "/git/ref/" in args[1]:
                            print(os.environ["MAIN_SHA"])
                        elif "/assignees/" in args[1]:
                            assignable = {
                                item
                                for item in os.environ.get("ASSIGNABLE", "").split(",")
                                if item
                            }
                            candidate = args[1].rsplit("/assignees/", 1)[1]
                            sys.exit(0 if candidate in assignable else 1)
                        else:
                            print(os.environ["LATEST_RUN"])
                    elif args[:2] == ["issue", "list"]:
                        print(os.environ.get("ISSUE_NUMBER", "42"))
                    else:
                        with open(os.environ["COMMAND_LOG"], "a") as output:
                            output.write(json.dumps(args) + chr(10))
                    """)
            )
            gh.chmod(0o755)
            environment = {
                **os.environ,
                "PATH": str(root) + os.pathsep + os.environ["PATH"],
                "COMMAND_LOG": str(log),
                "GH_REPO": "fixture/repo",
                "OWNER": "fixture",
                "EVENT": "push",
                "WORKFLOW": "GUI checks",
                "WORKFLOW_ID": "200",
                "RUN_ID": "100",
                "RUN_ATTEMPT": "1",
                "RUN_URL": "https://example.invalid/runs/100",
                "SHA": "current",
                "MAIN_SHA": "current",
                "CONCLUSION": "success",
                "LATEST_RUN": "100\t1\tcompleted\tsuccess",
            }
            for changes, expected in [
                ({"MAIN_SHA": "newer"}, None),
                ({"EVENT": "schedule", "MAIN_SHA": "newer"}, ["issue", "close"]),
                ({"LATEST_RUN": "101\t1\tcompleted\tfailure"}, None),
                ({"LATEST_RUN": "100\t2\tcompleted\tfailure"}, None),
                ({"LATEST_RUN": "100\t1\tin_progress\t"}, None),
                ({}, ["issue", "close"]),
                (
                    {"CONCLUSION": "failure", "LATEST_RUN": "100\t1\tcompleted\tfailure"},
                    ["issue", "comment"],
                ),
            ]:
                with self.subTest(changes=changes):
                    log.unlink(missing_ok=True)
                    result = subprocess.run(
                        ["bash", "-c", script],
                        env={**environment, **changes},
                        capture_output=True,
                        text=True,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    mutations = (
                        [json.loads(line) for line in log.read_text().splitlines()]
                        if log.exists()
                        else []
                    )
                    self.assertEqual([row[:2] for row in mutations], [expected] if expected else [])
            log.unlink(missing_ok=True)
            failed = subprocess.run(
                ["bash", "-c", script],
                env={**environment, "API_FAIL": "1"},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(failed.returncode, 0)
            self.assertFalse(log.exists())

            create_base = {
                **environment,
                "CONCLUSION": "failure",
                "LATEST_RUN": "100\t1\tcompleted\tfailure",
                "ISSUE_NUMBER": "",
            }
            for changes, expected_assignee in [
                (
                    {"OWNER": "alice", "OWNER_TYPE": "User", "ASSIGNABLE": "alice"},
                    "alice",
                ),
                (
                    {
                        "OWNER": "fixture-org",
                        "OWNER_TYPE": "Organization",
                        "ACTOR": "maintainer",
                        "ACTOR_TYPE": "User",
                        "ASSIGNABLE": "maintainer",
                    },
                    "maintainer",
                ),
                (
                    {
                        "OWNER": "fixture-org",
                        "OWNER_TYPE": "Organization",
                        "ACTOR": "external-user",
                        "ACTOR_TYPE": "User",
                        "ASSIGNABLE": "",
                    },
                    None,
                ),
                (
                    {
                        "OWNER": "fixture-org",
                        "OWNER_TYPE": "Organization",
                        "ACTOR": "dependabot[bot]",
                        "ACTOR_TYPE": "Bot",
                        "ASSIGNABLE": "fixture-org,dependabot[bot]",
                    },
                    None,
                ),
            ]:
                with self.subTest(create_changes=changes):
                    log.unlink(missing_ok=True)
                    result = subprocess.run(
                        ["bash", "-c", script],
                        env={**create_base, **changes},
                        capture_output=True,
                        text=True,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    mutations = [json.loads(line) for line in log.read_text().splitlines()]
                    self.assertEqual(
                        [row[:2] for row in mutations], [["label", "create"], ["issue", "create"]]
                    )
                    create_cmd = mutations[1]
                    if expected_assignee is None:
                        self.assertNotIn("--assignee", create_cmd)
                    else:
                        idx = create_cmd.index("--assignee")
                        self.assertEqual(create_cmd[idx + 1], expected_assignee)

    def test_dispatch_null_or_missing_inputs_preserves_the_full_release_plan(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            event = Path(directory) / "event.json"
            for payload in ({"inputs": None}, {}, {"inputs": {}}):
                event.write_text(json.dumps(payload))
                with patch.dict(
                    os.environ,
                    {"GITHUB_EVENT_PATH": str(event), "GITHUB_EVENT_NAME": "workflow_dispatch"},
                ):
                    plan = scope.repository_plan(ROOT)
                self.assertEqual(
                    plan["source"]["sourceRevision"],
                    scope.git(ROOT, "rev-parse", "HEAD").decode().strip(),
                )
                self.assertIn("Cargo.toml", plan["paths"])
                self.assertTrue(plan["items"])

    def test_mobile_environment_ignores_relay_runtime_override(self):
        with patch.dict(
            os.environ,
            {"PATH": "/gui-node/bin", "AREAL_RELAY_NODE_BIN": "/wrong/bin/node"},
            clear=True,
        ):
            env = preflight.environment(
                {
                    "id": "mobile-browser",
                    "group": "mobile",
                    "requires": ["node-24.22.1"],
                },
                ROOT,
            )
        self.assertEqual(env["PATH"], "/gui-node/bin")
        self.assertNotIn("AREAL_RELAY_NODE", env)

    def test_new_feature_acceptance_is_required_by_the_shared_gui_gate(self):
        plan, reports = self.gate_fixture(("clients/gui/renderer/src/Composer.tsx",))
        required = {
            "smoke:test:composer-files",
        }
        items = {item["id"]: item for item in plan["items"]}
        self.assertTrue(required <= items.keys(), required - items.keys())
        for name in required:
            missing = copy.deepcopy(reports)
            for report in missing:
                report["results"] = [row for row in report["results"] if row["id"] != name]
            self.assertIn(
                "missing required check " + name,
                gate.validate(plan, missing, scope.WORKFLOW_GROUPS["gui"], ("run", "2")),
            )

    def test_quick_plan_avoids_duplicate_builds_and_preserves_full_acceptance(self):
        plan, _ = self.gate_fixture()
        quick = {item["id"] for item in plan["items"] if item["phase"] == "commit"}
        full = {item["id"] for item in plan["items"]}
        expensive = {
            "gui-core-build",
            "smoke:test:composer-files",
        }
        self.assertTrue(expensive <= full)
        self.assertFalse(expensive & quick)
        # macOS 与 Relay 均复用 Linux GUI build 的 portable:* 产物，不再保留重复的 macos:* / relay:* JS 构建项。
        self.assertFalse(
            {
                "macos:desktop",
                "macos:ui",
                "macos:renderer",
                "macos:bundle",
                "relay:desktop",
                "relay:ui",
                "relay:renderer",
                "relay:bundle",
            }
            & full
        )
        self.assertTrue({"portable:renderer", "portable:bundle"} <= quick)
        for item in plan["items"]:
            if item["id"] in quick:
                self.assertTrue(set(item["dependsOn"]) <= quick, item["id"])

    def test_native_container_copies_side_test_runtime_fixture_inputs(self):
        dockerfile = (ROOT / "tests/e2e/docker/Dockerfile").read_text()
        image = dockerfile.split("\nFROM ${BASE_IMAGE}", 1)[0]
        copies = re.findall(r"^COPY (\S+) (\S+)$", image, re.MULTILINE)
        source = ROOT / "core/app-server/tests/side_workspace_read.rs"
        paths = re.findall(
            r'concat!\(\s*env!\("CARGO_MANIFEST_DIR"\)\s*,\s*"([^"]+)"\s*\)',
            source.read_text(),
        )
        self.assertTrue(paths, "native Side acceptance must retain its untrusted MCP fixture")
        for path in paths:
            asset = (source.parent.parent / path.lstrip("/")).resolve()
            self.assertTrue(asset.is_file(), f"missing native fixture: {asset}")
            expected = "/src/" + asset.relative_to(ROOT).as_posix()
            delivered = set()
            for copied, destination in copies:
                origin = ROOT / copied
                if origin.is_dir() and asset.is_relative_to(origin):
                    target = Path(destination) / asset.relative_to(origin)
                elif asset == origin:
                    target = (
                        Path(destination) / origin.name
                        if destination.endswith("/")
                        else Path(destination)
                    )
                else:
                    continue
                delivered.add(os.path.normpath(str(Path("/src") / target)))
            self.assertIn(
                expected,
                delivered,
                f"native runtime fixture is absent from its image path: {expected}",
            )

    def test_native_images_require_path_isolation_even_without_inherited_ci(self):
        for name in ("Dockerfile", "Dockerfile.ci-fast"):
            with self.subTest(name=name):
                dockerfile = (ROOT / "tests/e2e/docker" / name).read_text()
                stage = dockerfile.split(" AS runtime-tests\n", 1)[1].split("\nFROM ", 1)[0]
                self.assertIn("ENV AREAL_REQUIRE_NATIVE=1", stage.splitlines())

    def test_container_installs_the_matching_reaper_beside_in_process_test_hosts(self):
        dockerfile = (ROOT / "tests/e2e/docker/Dockerfile").read_text()
        stage = dockerfile.split("FROM runtime-builder AS runtime-tests\n", 1)[1].split(
            "\nFROM ", 1
        )[0]
        instructions = stage.replace("\\\n", " ").splitlines()
        bundle = re.search(r"^ENV AREAL_TEST_BIN_DIR=/src/(.+)$", stage, re.MULTILINE)[1]
        manifest = tomllib.loads((ROOT / "runtime/exec-native/Cargo.toml").read_text())
        reaper = manifest["bin"][0]["name"]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            binary = root / bundle
            binary.mkdir(parents=True)
            for name in ("areal-runtime", "areal-runtime-fs", reaper):
                path = binary / name
                path.write_text(f"matching build: {name}\n")
                path.chmod(0o755)
            tools = root / "tools"
            tools.mkdir()
            # 编译和包管理在边界外；执行真实安装命令，核对交付位置、字节和权限。
            for name in ("apk", "cargo"):
                path = tools / name
                path.write_text("#!/bin/sh\nexit 0\n")
                path.chmod(0o755)
            for instruction in instructions:
                if instruction.startswith("COPY "):
                    _, origin, destination = instruction.split()
                    target = (
                        root / Path(destination).relative_to("/src")
                        if destination.startswith("/src/")
                        else root / destination
                    )
                    if (ROOT / origin).is_dir():
                        shutil.copytree(ROOT / origin, target, dirs_exist_ok=True)
                    else:
                        target.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(ROOT / origin, target)
                if instruction.startswith("RUN "):
                    done = subprocess.run(
                        ["sh", "-c", "set -e\n" + instruction.removeprefix("RUN ")],
                        cwd=root,
                        env={**os.environ, "PATH": str(tools) + os.pathsep + os.environ["PATH"]},
                        capture_output=True,
                        text=True,
                    )
                    self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
            helper = binary / "deps" / reaper
            self.assertTrue(helper.is_file(), "in-process integration host has no sibling reaper")
            self.assertEqual(helper.read_bytes(), (binary / reaper).read_bytes())
            self.assertTrue(os.access(helper, os.X_OK))

    def test_native_container_test_images_provide_required_runtime_test_binaries(self):
        full_dockerfile = (ROOT / "tests/e2e/docker/Dockerfile").read_text()
        full_stage = full_dockerfile.split("FROM runtime-builder AS runtime-tests\n", 1)[1].split(
            "\nFROM ", 1
        )[0]
        fast_dockerfile = (ROOT / "tests/e2e/docker/Dockerfile.ci-fast").read_text()
        fast_base = fast_dockerfile.split("FROM ubuntu:24.04 AS base\n", 1)[1].split("\nFROM ", 1)[
            0
        ]
        for name, stage, installer in (
            ("Dockerfile runtime-tests", full_stage, "apk add --no-cache"),
            ("Dockerfile.ci-fast base", fast_base, "apt-get install -y --no-install-recommends"),
        ):
            instructions = [
                " ".join(line.split())
                for line in stage.replace("\\\n", " ").splitlines()
                if line.strip().startswith("RUN ")
            ]
            install_line = next((line for line in instructions if installer in line), None)
            self.assertIsNotNone(install_line, f"{name} missing {installer}")
            install_packages = set(install_line.split(installer, 1)[1].split("&&", 1)[0].split())
            for package in ("bash", "bubblewrap", "coreutils", "openssh-client", "python3"):
                self.assertIn(package, install_packages, f"{name} missing package {package}")
            joined = "\n".join(instructions)
            for binary in (
                "/bin/bash",
                "/usr/bin/ssh-agent",
                "/usr/bin/ssh-keygen",
                "/usr/bin/ssh-add",
            ):
                self.assertIn(f"test -x {binary}", joined, f"{name} missing {binary} check")

    def test_gui_plan_jobs_install_the_declared_python_toolchain(self):
        workflow = (ROOT / ".github/workflows/gui.yml").read_text()
        for job in re.split(r"(?m)^  [a-z][a-z0-9-]+:\n", workflow):
            if "scripts/ci-preflight.py" in job:
                self.assertIn("actions/setup-python@", job)
                self.assertIn("python-version: '3.13'", job)
                self.assertLess(
                    job.index("actions/setup-python@"), job.index("scripts/ci-preflight.py")
                )

    def test_web_compile_time_assets_are_copied_into_container_and_trigger_checks(self):
        source = ROOT / "core/app-server/src/lib.rs"
        dockerfile = (ROOT / "tests/e2e/docker/Dockerfile").read_text()
        copied = re.findall(r"^COPY (\S+) ", dockerfile, re.MULTILINE)
        for relative in re.findall(r'include_str!\("([^"]+)"\)', source.read_text()):
            asset = (source.parent / relative).resolve().relative_to(ROOT).as_posix()
            with self.subTest(asset=asset):
                self.assertTrue(
                    any(asset == path or asset.startswith(path + "/") for path in copied)
                )
                self.assertTrue(scope.applicable("gui", [asset]))
                self.assertTrue(scope.applicable("release", [asset]))

    def test_release_inputs_and_actual_workflow_scripts_are_mapped(self):
        paths = [
            "core/engine/src/lib.rs",
            "runtime/daemon/src/main.rs",
            "schemas/local-service-v1.json",
            "Makefile",
            "rust-toolchain.toml",
            "scripts/release-smoke.py",
            "scripts/native-tools-smoke.py",
            "scripts/release-soak.mjs",
            "package-lock.json",
        ]
        for path in paths:
            with self.subTest(path=path):
                self.assertTrue(scope.applicable("release", [path]))
        self.assertFalse(scope.applicable("release", ["docs/features.md"]))

    def test_timing_keeps_dependency_wait_and_mixed_builds_out_of_test_duration(self):
        run = {
            "id": 1,
            "name": "GUI checks",
            "head_sha": "source",
            "event": "pull_request",
            "status": "completed",
            "conclusion": "success",
            "created_at": "2026-01-01T00:00:00Z",
        }

        def job(number, name, created, started, ended, steps=()):
            return {
                "id": number,
                "name": name,
                "run_attempt": 1,
                "labels": ["macos-15"],
                "conclusion": "success",
                "created_at": f"2026-01-01T00:{created}",
                "started_at": f"2026-01-01T00:{started}",
                "completed_at": f"2026-01-01T00:{ended}",
                "steps": steps,
            }

        jobs = [
            job(1, "macOS GUI build and contracts", "00:00Z", "00:01Z", "05:00Z"),
            job(2, "macOS GUI smoke (fixture)", "05:00Z", "05:10Z", "06:00Z"),
        ]
        result = timing.analyze([{"run": run, "jobs": jobs}])
        smoke = result["jobs"][1]
        self.assertEqual(smoke["dag_wait_estimate_s"], 300)
        self.assertEqual(smoke["post_dependency_delay_estimate_s"], 10)
        self.assertIsNone(smoke["runner_wait_lower_bound_s"])
        self.assertEqual(smoke["unattributed_wait_s"], 0)
        self.assertEqual(result["runs"][0]["wall_s"], 360)
        self.assertEqual(
            timing.phase("Build and validate independent GUI checks from the shared plan"),
            "mixed_work",
        )
        self.assertEqual(timing.phase("Run actions/upload-artifact@revision"), "upload_cleanup")
        self.assertEqual(timing.phase("Build native backend tests"), "preparation")
        self.assertIsNone(result["runs"][0]["first_failure_feedback_s"])
        jobs[0]["steps"] = [
            {
                "name": "Test fixture prints failed result JSON",
                "conclusion": "success",
                "started_at": "2026-01-01T00:01:00Z",
                "completed_at": "2026-01-01T00:02:00Z",
            },
            {
                "name": "Run smoke",
                "conclusion": "failure",
                "started_at": "2026-01-01T00:02:00Z",
                "completed_at": "2026-01-01T00:03:00Z",
            },
        ]
        result = timing.analyze([{"run": run, "jobs": jobs}])
        self.assertEqual(result["runs"][0]["first_failure_feedback_s"], 180)
        self.assertEqual(result["runs"][0]["first_failure"]["step"], "Run smoke")
        self.assertEqual(result["runs"][0]["first_failure"]["phase"], "validation")

    def test_markdown_runtime_inputs_are_not_documentation_only(self):
        for path in (
            "clients/gui/app/assets/builtin-skills/sample/SKILL.md",
            "core/config/prompt.md",
            "examples/plugin-marketplace/sample/skills/sample/SKILL.md",
            "services/workbench/src/host-core-client.mts",
        ):
            with self.subTest(path=path):
                impact = scope.impact([path])
                self.assertTrue(impact["shared"] or impact["gui"])
        self.assertEqual(
            scope.impact(["services/workbench/src/host-core-client.mts"])["unknown"], []
        )
        for path in (
            "README.md",
            "AGENTS.md",
            "CLAUDE.md",
            "core/AGENTS.md",
            "clients/gui/AGENTS.md",
            "clients/nsh/AGENTS.md",
            "PRODUCT.en.md",
            "REVIEW.md",
            ".gitignore",
            ".worktreeinclude",
            ".agents/skills/design-principles/SKILL.md",
            ".claude/skills",
            ".codex/hooks.json",
            ".mbx.toml",
            ".mobilebuildmcp/config.yaml",
            ".prettierrc.json",
            ".prettierignore",
            "tests/guides/gui.md",
            "docs/guides/configuration.md",
            "website/src/App.tsx",
        ):
            with self.subTest(path=path):
                plan, _ = self.gate_fixture([path], workflow="verify")
                self.assertEqual({item["group"] for item in plan["items"]}, {"early"})
                self.assertFalse(scope.applicable("gui", [path]))
                self.assertFalse(scope.applicable("release", [path]))

    def test_product_security_and_agent_guidance_only_select_early_checks(self):
        paths = [
            ".agents/skills/code-review/SKILL.md",
            "PRODUCT.md",
            "PRODUCT.en.md",
            "SECURITY.md",
            "SECURITY.en.md",
            "clients/gui/AGENTS.md",
            "clients/nsh/AGENTS.md",
            "core/AGENTS.md",
        ]
        plan, _ = self.gate_fixture(paths, workflow="verify")
        self.assertEqual({item["group"] for item in plan["items"]}, {"early"})
        self.assertIn("docs", [item["id"] for item in plan["items"]])

    def test_verify_only_and_marketplace_paths_stay_scoped_without_unknown_fallback(self):
        for path in (
            "tests/perf/perf.py",
            "tests/e2e/docker/Dockerfile.ci-fast",
            "tests/support/proxy.rs",
            "examples/telemetry/collector-pins.json",
            "examples/tool-profiles/compact-composition.json",
            ".dockerignore",
        ):
            with self.subTest(verify_only=path):
                impact = scope.impact([path])
                self.assertEqual(impact["unknown"], [])
                self.assertTrue(impact["verify"])
                self.assertFalse(impact["gui"])
                self.assertFalse(scope.applicable("gui", [path]))
                self.assertFalse(scope.applicable("release", [path]))
                plan, _ = self.gate_fixture([path], workflow="verify")
                groups = {item["group"] for item in plan["items"]}
                self.assertTrue({"early", "verify", "container"} <= groups)
                self.assertFalse(groups & scope.WORKFLOW_GROUPS["gui"])

        marketplace = "examples/plugin-marketplace/browser-control/skills/browser-control/SKILL.md"
        impact = scope.impact([marketplace])
        self.assertEqual(impact["unknown"], [])
        self.assertTrue(impact["gui"])
        self.assertFalse(impact["verify"])
        plan, _ = self.gate_fixture([marketplace], workflow="gui")
        groups = {item["group"] for item in plan["items"]}
        self.assertTrue({"gui-portable", "smoke"} <= groups)
        self.assertFalse(groups & {"verify", "verify-tests", "container"})

        unknown_impact = scope.impact(["unmapped/new-driver.ts"])
        self.assertEqual(unknown_impact["unknown"], ["unmapped/new-driver.ts"])
        self.assertTrue(unknown_impact["verify"])
        self.assertTrue(unknown_impact["gui"])

    def test_timing_collects_attempt_specific_runs_and_jobs(self):
        run = {"id": 7, "run_attempt": 2}

        def api(command, text):
            endpoint = command[-1]
            if "/attempts/" not in endpoint:
                return json.dumps({"workflow_runs": [run]})
            attempt = int(endpoint.split("/attempts/")[1].split("/")[0])
            if "/jobs?" in endpoint:
                return json.dumps({"jobs": [{"id": attempt, "run_attempt": attempt}]})
            return json.dumps({"id": 7, "run_attempt": attempt})

        with patch.object(timing.subprocess, "check_output", side_effect=api):
            collected = timing.collect("owner/repo", 1)
        self.assertEqual([entry["run"]["run_attempt"] for entry in collected], [1, 2])
        for entry in collected:
            self.assertEqual(entry["jobs"][0]["run_attempt"], entry["run"]["run_attempt"])

    def test_shell_cache_identity_failure_cannot_restore_a_partial_key(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            python = root / "python3"
            for workflow in ("ci", "gui"):
                declaration = (ROOT / f".github/workflows/{workflow}.yml").read_text()
                step = declaration.split("- name: Identify private Bash cache", 1)[1].split(
                    "- name: Restore verified private Bash build", 1
                )[0]
                command = textwrap.dedent(step.split("run: |\n", 1)[1])
                for body in ("exit 42", "exit 0", "echo verified-key"):
                    with self.subTest(workflow=workflow, body=body):
                        python.write_text("#!/bin/sh\n" + body + "\n")
                        python.chmod(0o755)
                        output = root / "output"
                        output.unlink(missing_ok=True)
                        result = subprocess.run(
                            ["bash", "-e", "-o", "pipefail", "-c", command],
                            env={
                                **os.environ,
                                "PATH": str(root) + os.pathsep + os.environ["PATH"],
                                "GITHUB_OUTPUT": str(output),
                            },
                        )
                        if body.startswith("echo"):
                            self.assertEqual(result.returncode, 0)
                            self.assertEqual(output.read_text(), "key=verified-key\n")
                        else:
                            self.assertNotEqual(result.returncode, 0)
                            self.assertFalse(output.exists())

    def test_timing_reruns_use_their_own_start_and_runner_minutes(self):
        run = {
            "id": 1,
            "name": "fixture",
            "head_sha": "source",
            "event": "pull_request",
            "status": "completed",
            "conclusion": "success",
            "created_at": "2026-01-01T00:00:00Z",
        }
        snapshot = []
        for attempt, start, job_start, end in [
            (1, "00:00", "00:01", "00:02"),
            (2, "01:00", "01:04", "01:05"),
        ]:

            def stamp(value):
                return f"2026-01-01T{value}:00Z"

            snapshot.append(
                {
                    "run": {**run, "run_attempt": attempt, "run_started_at": stamp(start)},
                    "jobs": [
                        {
                            "id": attempt,
                            "name": "fixture",
                            "run_attempt": attempt,
                            "started_at": stamp(job_start),
                            "completed_at": stamp(end),
                        }
                    ],
                }
            )
        result = timing.analyze(snapshot)
        self.assertEqual([run["wall_s"] for run in result["runs"]], [120, 300])
        self.assertEqual([run["runner_minutes"] for run in result["runs"]], [1, 1])
        self.assertEqual(result["jobs"][1]["wait_from_run_s"], 240)
        self.assertEqual([run["attempt"] for run in result["runs"]], [1, 2])
        snapshot[1]["jobs"][0]["run_attempt"] = 1
        with self.assertRaisesRegex(ValueError, "mixes workflow attempts"):
            timing.analyze(snapshot)

    def test_timing_uses_matching_producers_and_excludes_shadow_from_gate(self):
        plan = "Determine required verification"
        rust, tests, native = (
            "Linux Core build (v2 mold)",
            "Linux nextest test archives",
            "Linux schema, doc-tests and native test binaries",
        )
        gui, mac, smoke = (
            "Linux GUI build",
            "macOS GUI build and contracts",
            "macOS GUI smoke (shard-1)",
        )
        shared = "Linux nextest archives and doc-tests"
        schema = "Linux schema and native test binaries"
        for name, inputs, expected in [
            ("Linux Rust tests (host)", [plan, rust, shared, schema], [plan, rust, shared]),
            (
                "Linux Harness integration (core)",
                [plan, rust, shared, schema],
                [plan, rust, schema],
            ),
            ("Linux container Runtime (fast)", [plan, rust, shared, schema], [plan, rust, schema]),
            ("Linux Rust tests (host)", [plan, rust, tests, native], [plan, rust, tests]),
            ("Linux Harness integration (extended)", [plan, rust, tests, native], [plan, rust]),
            ("Linux Harness integration (core)", [plan, rust, tests, native], [plan, rust, native]),
            ("Linux container Runtime (fast)", [plan, rust, tests, native], [plan, rust, native]),
            ("Linux container Runtime (full)", [plan, rust, tests, native], [plan]),
            (smoke, [gui, mac], [gui, mac]),
            ("macOS Core contracts", [gui, mac, smoke], [smoke]),
            ("GUI gate", [gui, mac, smoke, "Linux Web+Core shadow (fixture)"], [gui, mac, smoke]),
        ]:
            jobs = [{"id": i, "name": label} for i, label in enumerate([*inputs, name])]
            self.assertEqual([job["name"] for job in timing.predecessors(jobs[-1], jobs)], expected)

    def test_timing_counts_unassigned_wait_once_and_separates_pr_and_queue_clocks(self):
        def at(minute):
            return f"2026-01-01T00:{minute:02}:00Z"

        run = {
            "id": 7,
            "name": "GUI checks",
            "head_sha": "sha",
            "event": "pull_request",
            "status": "completed",
            "conclusion": "failure",
            "created_at": at(0),
            "run_started_at": at(1),
            "updated_at": at(12),
        }
        build = {"id": 1, "name": "Linux GUI build", "started_at": at(1), "completed_at": at(3)}
        cancelled = {
            "id": 2,
            "name": "macOS GUI smoke (shard-1)",
            "created_at": at(3),
            "started_at": at(3),
            "completed_at": at(12),
            "conclusion": "cancelled",
            "runner_name": "",
            "steps": [],
        }
        first = {"run": run, "jobs": [build, cancelled]}
        retry = {
            "run": {
                **run,
                "run_attempt": 2,
                "run_started_at": at(20),
                "updated_at": at(24),
                "conclusion": "success",
            },
            "jobs": [
                {**build, "id": 3},
                {
                    **cancelled,
                    "id": 4,
                    "runner_name": "assigned",
                    "started_at": at(21),
                    "completed_at": at(23),
                    "conclusion": "success",
                },
            ],
        }
        queue = {
            "run": {
                **run,
                "id": 8,
                "event": "merge_group",
                "created_at": at(1),
                "updated_at": at(4),
                "conclusion": "success",
            },
            "jobs": [build],
        }
        other = {
            "run": {
                **run,
                "id": 9,
                "name": "Verify",
                "created_at": at(2),
                "status": "in_progress",
                "conclusion": None,
            },
            "jobs": [],
        }
        result = timing.analyze([retry, first, queue, first])
        self.assertEqual(len(result["jobs"]), 4)
        missed = result["jobs"][1]
        self.assertTrue(missed["unassigned_cancellation"])
        self.assertEqual(missed["post_dependency_delay_estimate_s"], 9 * 60)
        self.assertEqual(missed["wall_s"], 0)
        self.assertEqual([r["runner_minutes"] for r in result["runs"]], [2, 2, 2])
        self.assertEqual([r["wall_s"] for r in result["runs"]], [720, 120, 180])
        clocks = {row["event"]: row for row in result["clocks"]}
        self.assertEqual(clocks["pull_request"]["first_wall_s"], 720)
        self.assertEqual(clocks["pull_request"]["final_wall_s"], 1440)
        self.assertEqual(clocks["merge_group"]["final_wall_s"], 180)
        self.assertIsNone(timing.analyze([first, other])["clocks"][0]["final_wall_s"])

    def test_core_aggregate_waits_for_every_actual_shard(self):
        jobs = [
            {"id": 1, "name": "macOS GUI build and contracts"},
            {"id": 2, "name": "macOS Core contracts (contracts-1)"},
            {"id": 3, "name": "macOS Core contracts (contracts-2)"},
            {"id": 4, "name": "macOS Core contracts"},
        ]
        self.assertEqual(timing.predecessors(jobs[-1], jobs), jobs[1:3])

    def test_macos_consumers_share_verified_inputs_but_isolate_failures_and_reports(self):
        workflow = (ROOT / ".github/workflows/gui.yml").read_text()
        self.assertNotIn("core-contract-shards", workflow)
        core = workflow.split("  core-contracts:\n", 1)[1].split("  smoke:\n", 1)[0]
        smoke = workflow.split("  smoke:\n", 1)[1].split("  linux-feasibility:\n", 1)[0]
        self.assertEqual(smoke.count("~/Library/Caches/ms-playwright"), 1)
        self.assertIn("contains(matrix.items, 'smoke:test:browser-navigation')", smoke)
        self.assertIn("require('playwright-core/package.json').version", smoke)
        self.assertIn(
            "gui-playwright-shell-${{ runner.os }}-${{ runner.arch }}-${{ steps.playwright.outputs.version }}-v1",
            smoke,
        )
        self.assertIn("name: macOS Core contracts\n", core)
        self.assertIn("needs: [scope, smoke]", core)
        self.assertIn("needs.smoke.result", core)
        self.assertIn("needs: [scope, gui-linux-build, gui]", smoke)
        for flag in ("smoke", "core_contracts", "gui_native_checks"):
            self.assertIn(f"needs.scope.outputs.{flag} == 'true'", smoke)
        for once in (
            "npm ci --ignore-scripts",
            "make gui-install",
            "--verify-portable-inputs",
            "core-cache.py verify-artifact",
            "name: macos-core-build-",
            "name: linux-gui-browser-inputs-",
        ):
            self.assertEqual(smoke.count(once), 1)
        self.assertNotIn("continue-on-error", smoke)
        self.assertIn("fail-fast: false", smoke)
        self.assertIn("timeout-minutes: 20", smoke)
        steps = smoke.split("      - ")
        for flag, group, output in (
            ("matrix.core", "core-contracts", "core-native"),
            ("matrix.native", "gui-native-checks", "core-native-checks"),
            ("matrix.items != ''", "smoke", "smoke-${{ matrix.shard }}"),
        ):
            (step,) = [step for step in steps if f"--groups {group} " in step]
            self.assertIn("!cancelled() && steps.inputs.outcome == 'success' && " + flag, step)
            self.assertIn("timeout-minutes: 15", step)
            self.assertIn("--dependencies target/ci/checks/gui-linux-build/report.json", step)
            self.assertIn("--dependencies target/ci/checks/gui-build/report.json", step)
            self.assertIn("target/ci/checks/" + output, step)
            self.assertEqual("AREAL_TEST_HOST_KEYCHAIN" in step, group == "core-contracts")
            self.assertEqual(
                "TMPDIR: ${{ runner.temp }}/gui-core-contracts" in step, group != "smoke"
            )
        self.assertIn("always() && (matrix.core || matrix.native)", smoke)
        self.assertIn("always() && matrix.items != ''", smoke)
        self.assertIn("core-contracts, smoke", workflow.split("  gate:\n", 1)[1].splitlines()[1])

    def test_macos_smoke_excludes_local_synthetic_keychain_journeys(self):
        local = {
            "smoke:test:schedule-desktop",
            "smoke:test:cloud-lifecycle",
            "smoke:test:packaged-upgrade",
        }
        plan, _ = self.gate_fixture(
            (
                "clients/gui/scripts/schedule-desktop-smoke.mjs",
                "clients/gui/scripts/cloud-lifecycle-smoke.mjs",
                "clients/gui/scripts/packaged-upgrade-smoke.mjs",
                "clients/gui/scripts/desktop-settings-smoke.mjs",
            )
        )
        smoke = {item["id"] for item in plan["items"] if item["group"] == "smoke"}
        self.assertIn("smoke:test:desktop-settings", smoke)
        self.assertFalse(local & smoke, local & smoke)
        registry = scope.journey_registry.load_manifest()
        for journey in registry["journeys"]:
            self.assertFalse(local.intersection(journey["checks"]), journey["id"])

    def test_desktop_settings_requires_the_runtime_curl_executable(self):
        plan, _ = self.gate_fixture(("clients/gui/scripts/desktop-settings-smoke.mjs",))
        smoke = next(item for item in plan["items"] if item["id"] == "smoke:test:desktop-settings")
        self.assertIn("curl", smoke["requires"])

        for available in (False, True):

            def run(command, **kwargs):
                if command[0] != "/usr/bin/curl" or not available:
                    raise FileNotFoundError(command[0])
                return subprocess.CompletedProcess(command, 0)

            with (
                self.subTest(available=available),
                patch.object(subprocess, "run", side_effect=run),
            ):
                self.assertEqual("curl" in preflight.capabilities(ROOT, {"PATH": ""}), available)

    def test_scheduling_experiment_cannot_raise_pr_or_main_parallelism(self):
        workflow = (ROOT / ".github/workflows/gui.yml").read_text()
        step = workflow.split("- name: Select measured smoke scheduling limit", 1)[1].split(
            "      - uses:", 1
        )[0]
        command = textwrap.dedent(step.split("run: |\n", 1)[1])
        self.assertIn("max-parallel: ${{ fromJSON(needs.scope.outputs.smoke_parallel) }}", workflow)
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            for event, requested, expected in [
                ("pull_request", "5", "3"),
                ("push", "5", "3"),
                ("workflow_dispatch", "", "3"),
                ("workflow_dispatch", "3", "3"),
                ("workflow_dispatch", "4", "4"),
                ("workflow_dispatch", "5", "5"),
                ("workflow_dispatch", "6", None),
                ("workflow_dispatch", "5; exit 0", None),
            ]:
                with self.subTest(event=event, requested=requested):
                    output.unlink(missing_ok=True)
                    result = subprocess.run(
                        ["bash", "-e", "-o", "pipefail", "-c", command],
                        env={
                            **os.environ,
                            "GITHUB_EVENT_NAME": event,
                            "SMOKE_PARALLEL_INPUT": requested,
                            "GITHUB_OUTPUT": str(output),
                        },
                        capture_output=True,
                        text=True,
                    )
                    if expected is None:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertFalse(output.exists())
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual(output.read_text(), f"parallel={expected}\n")

    def test_only_same_pr_runs_cancel_each_other(self):
        for name in ("ci", "gui", "nsh"):
            workflow = (ROOT / f".github/workflows/{name}.yml").read_text()
            concurrency = workflow.split("concurrency:\n", 1)[1].split("\njobs:", 1)[0]
            with self.subTest(workflow=name):
                self.assertEqual(
                    concurrency,
                    "  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && "
                    "format('pr-{0}', github.event.pull_request.number) || "
                    "format('run-{0}', github.run_id) }}\n"
                    "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n",
                )

    def test_workflow_lint_and_provider_config_cancel_only_superseded_pr_runs(self):
        for name in ("workflow-lint", "provider-config"):
            workflow = (ROOT / f".github/workflows/{name}.yml").read_text()
            concurrency = workflow.split("concurrency:\n", 1)[1].split("\njobs:", 1)[0]
            with self.subTest(workflow=name):
                self.assertIn("github.event.pull_request.number", concurrency)
                self.assertIn("format('run-{0}', github.run_id)", concurrency)
                self.assertIn(
                    "cancel-in-progress: ${{ github.event_name == 'pull_request' }}", concurrency
                )

    def gate_fixture(self, paths=("Makefile",), workflow="gui", *, plan=None):
        source = {
            "baseRevision": "base",
            "sourceRevision": "merge",
            "headRevision": "head",
            "inputHash": "inputs",
        }
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        if plan is None:
            plan = scope.build_plan(list(paths), source, manifest)
        grouped = {}
        for item in plan["items"]:
            if (
                item["group"] not in scope.WORKFLOW_GROUPS[workflow]
                or item["executionTier"] != "pr-push"
            ):
                continue
            platform = scope.CI_PLATFORMS[item["group"]]
            report = grouped.setdefault(
                platform,
                {
                    "kind": "verification-report",
                    "status": "passed",
                    "platform": platform,
                    "identity": {
                        **plan["source"],
                        "planHash": plan["planHash"],
                        "ciRunId": "run",
                        "ciAttempt": "2",
                    },
                    "results": [],
                },
            )
            result = {"id": item["id"], "status": "passed", "exitCode": 0}
            if "expectedTests" in item:
                result["tests"] = [
                    {"script": script, "status": "passed", "passed": True, "exitCode": 0}
                    for script in item["expectedTests"][platform]
                ]
            if "journeyEvidence" in item:
                contract = item["journeyEvidence"]
                # 门禁单测使用合成观察文件，仍走生产报告导入路径。
                with tempfile.TemporaryDirectory() as directory:
                    path = Path(directory) / "report.json"
                    (path.parent / "observation.json").write_text('{"fixture": true}')
                    path.write_text(
                        json.dumps(
                            {
                                "schemaVersion": 1,
                                "journeyId": contract["journeyId"],
                                "identity": report["identity"],
                                "status": "passed",
                                "facts": [
                                    {
                                        "id": name,
                                        "status": "passed",
                                        "evidence": ["observation.json"],
                                    }
                                    for name in contract["terminalFacts"]
                                ],
                                "firstFailure": None,
                                "reached": ["fixture"],
                                "unreached": [],
                                "cleanup": {"status": "passed", "evidence": ["observation.json"]},
                            }
                        )
                    )
                    result["journeyReport"] = str(path)
                    result["journeyEvidence"] = preflight.verification_evidence.read_journey_report(
                        path, contract, report["identity"]
                    )
            report["results"].append(result)
        for report in grouped.values():
            report["evidence"] = preflight.verification_evidence.build(plan, report)
        return plan, list(grouped.values())

    def test_shared_fixture_and_error_changes_select_their_contracts(self):
        for path in (
            "clients/gui/scripts/support/core-observation.mjs",
            "clients/gui/scripts/support/host-transport-barrier.mjs",
            "core/host/src/gateway/stop.rs",
            "core/host/src/gateway/session.rs",
        ):
            with self.subTest(path=path):
                plan, reports = self.gate_fixture(paths=(path,))
                portable = next(item for item in plan["items"] if item["id"] == "gui-portable")
                for platform in ("darwin", "linux"):
                    self.assertIn("test:script-units", portable["expectedTests"][platform])
                    self.assertIn("test:host-client", portable["expectedTests"][platform])
                    self.assertNotIn("test:core-observation", portable["expectedTests"][platform])
                linux_core = [
                    script
                    for item in plan["items"]
                    if item["group"] == "linux-core-contracts"
                    for script in item["expectedTests"]["linux"]
                ]
                self.assertEqual(linux_core.count("test:core-observation"), 1)
                # 新合同即使未执行，也不能由剩余通过报告放行。
                for report in reports:
                    for result in report["results"]:
                        if result["id"] == "gui-portable":
                            result["tests"] = [
                                test
                                for test in result["tests"]
                                if test["script"] != "test:host-client"
                            ]
                self.assertIn(
                    "missing or duplicate runner tests: gui-portable",
                    gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")),
                )

    def test_retired_workbench_paths_require_the_absence_check(self):
        for path in (
            "services/workbench/src/desktop/core/project-connections.cjs",
            "services/workbench/src/new-owner.ts",
        ):
            with self.subTest(path=path):
                plan, reports = self.gate_fixture(paths=(path,))
                item = next(
                    item for item in plan["items"] if item["id"] == "workbench-core-boundary"
                )
                self.assertEqual(item["phase"], "commit")
                self.assertEqual(item["group"], "gui-portable")
                self.assertTrue(
                    any(
                        result["id"] == item["id"]
                        for report in reports
                        for result in report["results"]
                    )
                )

    def test_core_shards_cover_the_manifest_once_and_keep_native_requirements(self):
        plan, _ = self.gate_fixture()
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        linux_shards = [item for item in plan["items"] if item["group"] == "linux-core-contracts"]
        darwin_shards = [item for item in plan["items"] if item["group"] == "core-contracts"]
        linux_required = [
            entry["script"]
            for entry in manifest
            if entry["layer"] != "e2e"
            and "core-binary" in entry["requires"]
            and "linux" in entry["platforms"]
        ]
        darwin_only_required = [
            entry["script"]
            for entry in manifest
            if entry["layer"] != "e2e"
            and "core-binary" in entry["requires"]
            and "darwin" in entry["platforms"]
            and "linux" not in entry["platforms"]
        ]
        self.assertEqual(len(linux_shards), 1)
        self.assertEqual(len(darwin_shards), 1 if darwin_only_required else 0)
        linux_actual = [
            script for item in linux_shards for script in item["expectedTests"]["linux"]
        ]
        darwin_actual = [
            script for item in darwin_shards for script in item["expectedTests"]["darwin"]
        ]
        self.assertCountEqual(linux_actual, linux_required)
        self.assertCountEqual(darwin_actual, darwin_only_required)
        self.assertFalse(set(linux_actual) & set(darwin_actual))
        for item in linux_shards:
            self.assertEqual(item["platforms"], ["linux"])
            self.assertIn("native-runtime", item["requires"])
            self.assertIn("portable:desktop", item["dependsOn"])
        for item in darwin_shards:
            self.assertEqual(item["platforms"], ["darwin"])
            self.assertIn("native-runtime", item["requires"])
            self.assertEqual(
                item["dependsOn"], ["gui-core-build", "portable:renderer", "portable:desktop"]
            )
        self.assertEqual(scope.CI_PLATFORMS["linux-core-contracts"], "linux")
        for group in ("gui-native-checks", "core-contracts", "smoke"):
            self.assertEqual(scope.CI_PLATFORMS[group], "darwin")

    def test_browser_navigation_only_skips_exact_unrelated_pr_inputs(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        check = "smoke:test:browser-navigation"
        reading = "clients/gui/renderer/src/messages/useReadingLayout.ts"
        with tempfile.TemporaryDirectory() as directory:
            root = self._init_temp_repo(Path(directory) / "repo")
            base = scope.git(root, "rev-parse", "HEAD").decode().strip()
            (root / reading).parent.mkdir(parents=True)
            (root / reading).write_text("export const layout = 1;\n")
            scope.git(root, "add", ".")
            scope.git(root, "commit", "-qm", "reading")
            head = scope.git(root, "rev-parse", "HEAD").decode().strip()
            event = Path(directory) / "event.json"

            merge = self.merge_checkout(root, base, head)

            def plan(name, payload):
                event.write_text(json.dumps(payload))
                with patch.dict(
                    os.environ,
                    GITHUB_EVENT_NAME=name,
                    GITHUB_EVENT_PATH=str(event),
                    GITHUB_REPOSITORY="owner/repo",
                    GITHUB_SHA=merge,
                    GITHUB_REF="refs/pull/42/merge",
                ):
                    return scope.repository_plan(root)

            pr = {
                "pull_request": {
                    "number": 42,
                    "base": {"sha": base, "ref": "main", "repo": {"full_name": "owner/repo"}},
                    "head": {"sha": head},
                }
            }
            push = plan("push", {"before": base, "after": merge})
            for full in (
                push,
                plan("merge_group", {"merge_group": {"base_sha": base, "head_sha": merge}}),
                plan("workflow_dispatch", {"inputs": {"comparison_base": base}}),
                plan("pull_request", {}),
            ):
                self.assertIn(check, {item["id"] for item in full["items"]})

            release = copy.deepcopy(pr)
            release["pull_request"]["base"]["ref"] = "release"
            self.assertIn(check, {item["id"] for item in plan("pull_request", release)["items"]})
            narrow = plan("pull_request", pr)
            smoke = [item["id"] for item in narrow["items"] if item["group"] == "smoke"]
            full_smoke = {item["id"] for item in push["items"] if item["group"] == "smoke"}
            self.assertCountEqual(smoke, full_smoke - {check})
            rows = scope.smoke_shards(narrow, manifest)["include"]
            self.assertCountEqual(smoke, [i for row in rows for i in row["items"].split(",") if i])
            _, reports = self.gate_fixture(plan=narrow)
            groups = scope.WORKFLOW_GROUPS["gui"]
            self.assertEqual(gate.validate(narrow, reports, groups, event_name="pull_request"), [])
            self.assertTrue(gate.validate(narrow, reports[:-1], groups, event_name="pull_request"))

            for path in (
                "core/host/src/lib.rs",
                "clients/gui/renderer/src/app-shell/WorkbenchShell.tsx",
                "clients/gui/renderer/src/Preview.tsx",
                "runtime/exec-native/src/lib.rs",
                "packages/browser-automation/src/index.ts",
                "clients/gui/packages/client/src/index.ts",
                "clients/gui/renderer/src/host-browser/HostBrowserPanel.tsx",
                "clients/gui/renderer/src/WorkspacePanel.tsx",
                "clients/gui/renderer/src/useWorkspacePreview.ts",
                "clients/gui/renderer/src/App.tsx",
                "clients/gui/app/main.ts",
                "clients/gui/scripts/browser-host-loading.mjs",
                "clients/gui/pnpm-lock.yaml",
                "Cargo.lock",
                ".github/workflows/gui.yml",
                "scripts/ci-scope.py",
                "unknown/input",
            ):
                with self.subTest(path=path):
                    mixed = scope.build_plan(
                        [reading, path], narrow["source"], manifest, trusted_pr=True
                    )
                    self.assertIn(check, {item["id"] for item in mixed["items"]})
                    self.assertFalse(scope.eligible_for_all_macos([path], scope.impact([path])))
                    self.assertFalse(scope.is_fast_renderer_path(path))
                    self.assertTrue(
                        gate.validate(mixed, reports, groups, event_name="pull_request")
                    )

    def test_dynamic_macos_shards_partition_all_subsets_and_keep_contracts_indivisible(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        scripts = (
            "side-chat-parity",
            "history-compat",
            "composer",
            "browser-navigation",
            "composer-files",
            "e2e",
            "service-reopen",
            "stop-reopen",
            "conversation-continue",
        )
        smoke = [
            {"group": "smoke", "command": ["test:" + script], "id": "smoke:test:" + script}
            for script in scripts
        ]
        self.assertEqual({item["id"] for item in smoke}, set(scope.SMOKE_DURATION_ESTIMATES_S))
        self.assertNotIn("test:conversation-continue", scope.QUALIFIED_LINUX_WEB_CORE_SCRIPTS)
        plan, _ = self.gate_fixture()
        contracts = [item for item in plan["items"] if item["group"] == "gui-native-checks"]
        self.assertCountEqual(
            [item["id"] for item in contracts],
            [
                "native-contract:test:macos-signing",
                "native-contract:test:macos-dmg",
                "macos-process",
            ],
        )
        for cap in (2, 3):
            harness = [{"group": "native", "id": "native"}] if cap == 3 else []
            for mask in range(1 << len(smoke)):
                selected = [item for i, item in enumerate(smoke) if mask & (1 << i)]
                rows = scope.smoke_shards({"items": selected + contracts + harness}, manifest)[
                    "include"
                ]
                self.assertEqual(len(rows), min(cap, len(selected) + 1))
                self.assertEqual(sum(row["native"] for row in rows), 1)
                self.assertFalse(any(row["core"] for row in rows))
                self.assertTrue(all(row["native"] or row["items"] for row in rows))
                self.assertCountEqual(
                    [name for row in rows for name in row["items"].split(",") if name],
                    [item["id"] for item in selected],
                )
                if mask == 63:
                    weights = [
                        sum(
                            scope.SMOKE_DURATION_ESTIMATES_S[name]
                            for name in row["items"].split(",")
                            if name
                        )
                        + 53 * row["native"]
                        for row in rows
                    ]
                    self.assertLessEqual(max(weights), 310 if cap == 2 else 220)
        core = [{"id": "core-contracts", "group": "core-contracts"}]
        for items in ([], core, contracts, core + contracts, smoke, smoke + core + contracts):
            rows = scope.smoke_shards({"items": items}, manifest)["include"]
            self.assertEqual(len(rows), 0 if not items else 2 if smoke[0] in items else 1)
            self.assertEqual(sum(row["core"] for row in rows), int(core[0] in items))
            self.assertEqual(sum(row["native"] for row in rows), int(contracts[0] in items))
            self.assertLessEqual(sum(row["core"] or row["native"] for row in rows), 1)
            if items and smoke[0] not in items:
                self.assertEqual(rows[0]["items"], "")

    def test_shared_macos_consumer_rejects_mixed_attempts_native_failure_and_missing_cleanup(self):
        plan, reports = self.gate_fixture(("core/host/src/client.rs",))
        darwin = next(report for report in reports if report["platform"] == "darwin")
        groups = scope.WORKFLOW_GROUPS["gui"]

        def validate():
            return gate.validate(plan, reports, groups, ("run", "2"))

        # 同 run 未重跑的分片可沿用。把同机合同与冒烟拆成不同 attempt 必须失败。
        batch = next(
            batch
            for batch in scope.macos_partitions(plan)
            if any(item["id"] == "macos-process" for item in batch)
        )
        names = {item["id"] for item in batch}
        self.assertTrue(any(name.startswith("smoke:") for name in names))
        old = copy.deepcopy(darwin)
        old["identity"]["ciAttempt"] = "1"
        old["results"] = [result for result in old["results"] if result["id"] in names]
        for result in old["results"]:
            if "journeyEvidence" in result:
                result["journeyEvidence"]["identity"]["ciAttempt"] = "1"
        darwin["results"] = [result for result in darwin["results"] if result["id"] not in names]
        reports.append(old)

        def refresh():
            for report in (darwin, old):
                report["evidence"] = preflight.verification_evidence.build(plan, report)

        refresh()
        self.assertEqual(validate(), [])
        process = next(result for result in old["results"] if result["id"] == "macos-process")
        old["results"].remove(process)
        darwin["results"].append(process)
        refresh()
        self.assertTrue(any("mixes attempts" in error for error in validate()))
        darwin["results"].remove(process)
        old["results"].append(process)
        process.update(status="failed", exitCode=1)
        refresh()
        self.assertIn("required check did not pass: macos-process", validate())
        process.update(status="passed", exitCode=0)
        refresh()
        self.assertEqual(validate(), [])
        journey = next(
            result["journeyEvidence"]
            for report in (darwin, old)
            for result in report["results"]
            if result["id"] == "smoke:test:stop-reopen"
        )
        journey["cleanup"]["evidence"] = []
        self.assertTrue(any("cleanup" in error for error in validate()))

    def test_gate_rejects_missing_and_duplicate_core_shards(self):
        plan, original = self.gate_fixture()
        required_checks = [
            item["id"]
            for item in plan["items"]
            if item["group"] in {"linux-core-contracts", "core-contracts"}
        ]
        self.assertIn("linux-core-contracts", required_checks)
        required_checks.append("macos-process")
        for required in required_checks:
            with self.subTest(required=required):
                reports = copy.deepcopy(original)
                owner = next(
                    report
                    for report in reports
                    if any(result["id"] == required for result in report["results"])
                )
                result = next(result for result in owner["results"] if result["id"] == required)
                owner["results"].remove(result)
                self.assertIn(
                    "missing required check " + required,
                    gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")),
                )
                owner["results"].extend([result, copy.deepcopy(result)])
                self.assertIn(
                    "duplicate required check " + required,
                    gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")),
                )

    def test_desktop_artifacts_include_all_consumed_modules_and_reject_missing_outputs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            outputs = [
                root / relative / "fixture.cjs"
                for relative in (
                    "packages/browser-automation/dist",
                    "clients/gui/packages/browser-data/dist",
                    "clients/gui/app/src/core/snapshots/build",
                    "clients/gui/app/src/ipc/generated",
                    "clients/gui/app/src/core/generated",
                )
            ]
            for output in outputs:
                output.parent.mkdir(parents=True)
                output.write_text("frozen module")
            item = {"id": "portable:desktop"}
            before = preflight.artifacts(item, root)
            self.assertEqual(len(before), len(outputs))
            outputs[0].write_text("different module")
            self.assertNotEqual(before, preflight.artifacts(item, root))
            outputs[0].unlink()
            with self.assertRaisesRegex(ValueError, "desktop build output is missing"):
                preflight.artifacts(item, root)

    def test_final_gate_rejects_omitted_required_check_even_when_every_received_check_passed(self):
        plan, reports = self.gate_fixture()
        self.assertEqual(
            gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")), []
        )
        self.assertTrue(
            {
                "gui-portable",
                "relay-contracts",
                "linux-core-contracts",
                "macos-process",
                "smoke:test:composer",
            }
            <= {item["id"] for item in plan["items"]}
        )
        removed = reports[0]["results"].pop()
        self.assertIn(
            "missing required check " + removed["id"],
            gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")),
        )

    def test_gate_requires_every_declared_job_and_relay_cannot_fail_cancel_or_skip(self):
        plan, _ = self.gate_fixture()
        expected = {
            "scope",
            "gui-health",
            "gui-linux-build",
            "gui-portable",
            "gui-unit",
            "gui-browser",
            "gui-linux-core-build",
            "gui-web-core",
            "linux-core-contracts",
            "relay-contracts",
            "gui",
            "core-contracts",
            "smoke",
        }
        self.assertEqual(set(scope.JOB_GROUPS["gui"]), expected)
        gui_gate = (ROOT / ".github/workflows/gui.yml").read_text().split("  gate:\n", 1)[1]
        gui_needs = set(
            re.search(r"needs:\s*\[([^\]]+)\]", gui_gate).group(1).replace(" ", "").split(",")
        )
        self.assertEqual(gui_needs, expected)
        jobs = {name: {"result": "success"} for name in expected}
        self.assertEqual(gate.validate_jobs(plan, "gui", jobs), [])
        for name in expected:
            missing = copy.deepcopy(jobs)
            del missing[name]
            self.assertTrue(gate.validate_jobs(plan, "gui", missing))
        for status in ("failure", "cancelled", "skipped", "", None):
            jobs["relay-contracts"]["result"] = status
            self.assertTrue(gate.validate_jobs(plan, "gui", jobs))
        # Verify 工作流同样要求所有并行拆分后的 job，不允许缺失、失败、取消或意外跳过。
        verify_plan, _ = self.gate_fixture(workflow="verify")
        verify_expected = {
            "plan",
            "host-protocol",
            "nsh-typecheck",
            "host",
            "linux-rust-build",
            "linux-nextest-build",
            "linux-native-schema-build",
            "rust-tests",
            "linux-integration",
            "linux-integration-extended",
            "domain-relay-contracts",
            "native-macos",
            "container",
            "container-full",
            "dependencies",
        }
        self.assertEqual(set(scope.JOB_GROUPS["verify"]), verify_expected)
        ci_gate = (ROOT / ".github/workflows/ci.yml").read_text().split("  linux:\n", 1)[1]
        ci_needs = set(
            re.search(r"needs:\s*\[([^\]]+)\]", ci_gate).group(1).replace(" ", "").split(",")
        )
        self.assertEqual(ci_needs, verify_expected)
        verify_jobs = {name: {"result": "success"} for name in verify_expected}
        verify_jobs["container-full"]["result"] = "skipped"
        self.assertEqual(gate.validate_jobs(verify_plan, "verify", verify_jobs), [])
        for name in verify_expected:
            missing = copy.deepcopy(verify_jobs)
            del missing[name]
            self.assertTrue(gate.validate_jobs(verify_plan, "verify", missing))

    def test_doc_tests_require_the_shared_producer_and_their_own_receipt(self):
        plan, reports = self.gate_fixture(workflow="verify")
        groups = scope.WORKFLOW_GROUPS["verify"]
        self.assertEqual(gate.validate(plan, reports, groups), [])
        for report in reports:
            report["results"] = [r for r in report["results"] if r["id"] != "rust-doc-tests"]
        self.assertIn("missing required check rust-doc-tests", gate.validate(plan, reports, groups))

        # 验证无可移植分片时文档测试仍独立要求构建作业，不能依赖矩阵消费者兜底。
        plan["items"] = [i for i in plan["items"] if i["group"] != "verify-tests"]
        jobs = {name: {"result": "success"} for name in scope.JOB_GROUPS["verify"]}
        jobs["container-full"]["result"] = jobs["rust-tests"]["result"] = "skipped"
        self.assertEqual(gate.validate_jobs(plan, "verify", jobs), [])
        for result in ("skipped", "cancelled", "failure"):
            jobs["linux-nextest-build"]["result"] = result
            self.assertTrue(gate.validate_jobs(plan, "verify", jobs))

    def test_rust_test_shards_cover_every_portable_workspace_crate_once(self):
        workspace = tomllib.loads((ROOT / "Cargo.toml").read_text())["workspace"]["members"]
        portable_crates = []
        for member in workspace:
            name = tomllib.loads((ROOT / member / "Cargo.toml").read_text())["package"]["name"]
            if name != "areal-runtime-exec-native":
                portable_crates.append(name)
        partitioned_groups: dict[tuple[str, ...], list[str]] = {}
        unpartitioned_crates: list[str] = []
        for shard in scope.RUST_TEST_SHARDS:
            pkgs = tuple(shard["packages"])
            if "partition" in shard:
                partitioned_groups.setdefault(pkgs, []).append(shard["partition"])
            else:
                unpartitioned_crates.extend(pkgs)
        self.assertEqual(len(unpartitioned_crates), len(set(unpartitioned_crates)))
        all_crates = list(unpartitioned_crates)
        for pkgs, parts in partitioned_groups.items():
            # 同一分片包集合必须精确覆盖同一策略的 1/N..N/N（count 或 hash）且互不重叠。
            schemes = {part.split(":", 1)[0] for part in parts}
            self.assertEqual(len(schemes), 1)
            scheme = next(iter(schemes))
            self.assertIn(scheme, {"count", "hash"})
            self.assertEqual(
                sorted(parts),
                [f"{scheme}:{i}/{len(parts)}" for i in range(1, len(parts) + 1)],
            )
            all_crates.extend(pkgs)
        self.assertEqual(len(all_crates), len(set(all_crates)))
        self.assertCountEqual(all_crates, portable_crates)

    def test_portable_matrix_partitions_checks_and_preserves_gate(self):
        plan, reports = self.gate_fixture(paths=("scripts/ci-scope.py",))
        rows = scope.portable_matrix(plan)["include"]
        self.assertEqual([row["shard"] for row in rows], ["static", "tests"])
        self.assertEqual(rows[1]["items"], "gui-portable")
        build = {"name": "Linux GUI build"}
        for row in rows:
            job = {"name": f"Linux GUI portable contracts ({row['shard']})"}
            self.assertEqual(timing.predecessors(job, [build, job]), [build])
        assigned = [name for row in rows for name in row["items"].split(",")]
        self.assertCountEqual(
            assigned, [item["id"] for item in plan["items"] if item["group"] == "gui-portable"]
        )
        self.assertEqual(scope.portable_matrix({"items": []}), {"include": []})
        self.assertEqual(
            gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")), []
        )
        workflow = (ROOT / ".github/workflows/gui.yml").read_text()
        job = workflow.split("  gui-portable:\n", 1)[1].split("  gui-unit:\n", 1)[0]
        self.assertIn("fromJSON(needs.scope.outputs.portable_matrix)", job)
        self.assertIn("fail-fast: false", job)
        self.assertIn("PORTABLE_ITEMS: ${{ matrix.items }}", job)
        self.assertIn('--groups gui-portable --item "$PORTABLE_ITEMS"', job)
        self.assertIn(
            "ci-checks-${{ github.run_id }}-${{ github.run_attempt }}-gui-portable-${{ matrix.shard }}",
            job,
        )

    def test_browser_and_smoke_shards_partition_every_planned_item_once(self):
        plan, reports = self.gate_fixture(
            paths=("Makefile", "clients/gui/renderer/src/workbench.css")
        )
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        ids = {item["id"] for item in plan["items"]}
        # 已去除纯重复检查，由 Clippy 与 Linux workspace 测试统一覆盖。
        self.assertNotIn("rust-types", ids)
        self.assertNotIn("rpc-routes", ids)
        self.assertEqual(scope.CI_PLATFORMS["gui-browser"], "linux")
        browser_expected = [item["id"] for item in plan["items"] if item["group"] == "gui-browser"]
        self.assertTrue(
            {
                "smoke:test:conversation-reading:cold",
                "smoke:test:reading-checkpoint",
                "smoke:test:resize-observer",
                "smoke:test:ui-audit",
                "smoke:test:reading-ownership-cache",
                "smoke:test:rich-render",
                "smoke:test:reading-virtual",
                "smoke:test:reading-long-active-turn",
                "smoke:test:design",
                "design-conversation",
                "design-popups",
            }
            <= set(browser_expected)
        )
        reading_shard = next(
            shard
            for shard in scope.browser_matrix(plan)["include"]
            if shard["shard"] == "reading-audit"
        )
        self.assertEqual(
            reading_shard["items"].split(","),
            [
                "smoke:test:conversation-reading:cold",
                "smoke:test:reading-checkpoint",
                "smoke:test:resize-observer",
                "smoke:test:ui-audit",
            ],
        )
        virtual_shard = next(
            shard
            for shard in scope.browser_matrix(plan)["include"]
            if shard["shard"] == "reading-virtual"
        )
        self.assertEqual(virtual_shard["items"], "smoke:test:reading-virtual")
        render = next(
            shard
            for shard in scope.browser_matrix(plan)["include"]
            if shard["shard"] == "reading-render"
        )
        self.assertEqual(
            render["items"].split(","),
            [
                "smoke:test:reading-ownership-cache",
                "smoke:test:rich-render",
                "smoke:test:reading-long-active-turn",
            ],
        )
        browser_assigned = [
            name
            for shard in scope.browser_matrix(plan)["include"]
            for name in shard["items"].split(",")
        ]
        self.assertEqual(len(browser_assigned), len(set(browser_assigned)))
        self.assertCountEqual(browser_assigned, browser_expected)
        smoke_expected = [item["id"] for item in plan["items"] if item["group"] == "smoke"]
        shards = scope.smoke_shards(plan, manifest)["include"]
        self.assertLessEqual(len(shards), 3)
        smoke_assigned = [name for shard in shards for name in shard["items"].split(",")]
        self.assertEqual(len(smoke_assigned), len(set(smoke_assigned)))
        self.assertCountEqual(smoke_assigned, smoke_expected)
        self.assertEqual(
            gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")), []
        )

    def test_preflight_cli_supports_comma_separated_items_and_rejects_unknown(self):
        plan_cmd = [
            sys.executable,
            str(ROOT / "scripts/ci-preflight.py"),
            "--groups",
            "early",
            "--item",
            "format,docs",
            "--plan",
        ]
        with tempfile.TemporaryDirectory() as directory:
            event = Path(directory) / "event.json"
            event.write_text("{}")
            env = {
                **os.environ,
                "GITHUB_EVENT_PATH": str(event),
                "GITHUB_EVENT_NAME": "workflow_dispatch",
            }
            ok = subprocess.run(plan_cmd, cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertEqual(json.loads(ok.stdout)["selected"], ["format", "docs"])
            bad = subprocess.run(
                [*plan_cmd[:-2], "format,nonexistent", "--plan"],
                cwd=ROOT,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(bad.returncode, 0)

    def test_container_gate_requires_exactly_the_planned_route(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        fast, full = (
            workflow.split("  container:\n", 1)[1]
            .split("  linux:\n", 1)[0]
            .split("  container-full:\n")
        )
        self.assertIn(
            "needs: [plan, linux-rust-build, linux-nextest-build, linux-native-schema-build]", fast
        )
        self.assertIn("needs.plan.outputs.container_full == 'false'", fast)
        self.assertIn("needs: plan\n", full)
        self.assertIn("needs.plan.outputs.container_full == 'true'", full)
        self.assertNotIn("needs.linux-", full)
        self.assertEqual(fast.count("--groups container --output target/ci/checks/container"), 1)
        self.assertNotIn("--groups container", full)
        anchors = re.findall(r"^      - &(container-[-a-z]+)$", fast, re.M)
        self.assertIn("container-checks", anchors)
        self.assertIn("container-reports", anchors)
        self.assertEqual(anchors, re.findall(r"^      - \*(container-[-a-z]+)$", full, re.M))
        self.assertNotIn("Dockerfile.ci-fast", full)
        self.assertIn("file: tests/e2e/docker/Dockerfile\n", full)
        for event, path, route in [
            ("pull_request", "Makefile", "container"),
            ("merge_group", "Makefile", "container"),
            ("push", "Makefile", "container"),
            ("schedule", "Makefile", "container-full"),
            ("workflow_dispatch", "Makefile", "container-full"),
            ("push", "runtime/exec-native/src/lib.rs", "container-full"),
            ("pull_request", "tests/e2e/docker/Dockerfile", "container-full"),
            ("pull_request", "docs/features.md", None),
        ]:
            plan, _ = self.gate_fixture((path,), workflow="verify")
            needs = {job: {"result": "success"} for job in scope.JOB_GROUPS["verify"]}
            for a in ("success", "skipped", "failure", "cancelled"):
                for b in ("success", "skipped", "failure", "cancelled"):
                    needs["container"]["result"], needs["container-full"]["result"] = a, b
                    expected = (
                        "success" if route == "container" else "skipped",
                        "success" if route == "container-full" else "skipped",
                    )
                    self.assertEqual(
                        not gate.validate_jobs(plan, "verify", needs, event_name=event),
                        (a, b) == expected,
                        (event, path, a, b),
                    )

    def test_fast_container_routing_and_full_alpine_triggers(self):
        self.assertFalse(scope.full_container_required(["core/host/src/lib.rs"], "pull_request"))
        self.assertFalse(scope.full_container_required(["core/host/src/lib.rs"], "push"))
        self.assertFalse(
            scope.full_container_required(["tests/e2e/docker/Dockerfile.ci-fast"], "pull_request")
        )
        self.assertFalse(
            scope.full_container_required(
                ["tests/e2e/docker/Dockerfile.ci-fast.dockerignore"], "pull_request"
            )
        )
        self.assertTrue(
            scope.full_container_required(["tests/e2e/docker/Dockerfile"], "pull_request")
        )
        self.assertTrue(scope.full_container_required(["tests/e2e/docker/Dockerfile"], "push"))
        self.assertTrue(
            scope.full_container_required(["runtime/exec-native/src/lib.rs"], "pull_request")
        )
        self.assertTrue(
            scope.full_container_required(
                ["core/host/src/lib.rs"], "push", selection_mode="conservative-full"
            )
        )
        self.assertTrue(scope.full_container_required(["core/host/src/lib.rs"], "schedule"))
        self.assertTrue(
            scope.full_container_required(["core/host/src/lib.rs"], "workflow_dispatch")
        )
        self.assertTrue(
            scope.full_container_required(["core/host/src/lib.rs"], "pull_request", fallback=True)
        )
        fast_ignore = (ROOT / "tests/e2e/docker/Dockerfile.ci-fast.dockerignore").read_text()
        self.assertIn("!target/ci-container-bin", fast_ignore)
        self.assertIn("!target/ci-container-tests", fast_ignore)
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text()
        self.assertIn("cron: '30 18 * * *'", ci_text)
        for suffix in ("-fast", "-tests", ""):
            self.assertIn(
                "cache-to: ${{ github.ref == 'refs/heads/main' && 'type=gha,scope=areal-runtime"
                + suffix
                + ",mode=min' || '' }}",
                ci_text,
            )
        self.assertNotIn("type=gha,scope=areal-runtime-tests,mode=max", ci_text)

    def test_runner_subtest_omission_is_rejected_even_with_a_successful_job(self):
        plan, reports = self.gate_fixture()
        result = next(
            result
            for report in reports
            for result in report["results"]
            if result["id"] == "gui-portable"
        )
        result["tests"].pop()
        failures = gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2"))
        self.assertIn("missing or duplicate runner tests: gui-portable", failures)

    def test_stale_sha_input_plan_attempt_and_invalidated_reports_cannot_pass(self):
        plan, original = self.gate_fixture()
        for key in ("sourceRevision", "inputHash", "planHash", "ciRunId", "ciAttempt"):
            reports = copy.deepcopy(original)
            reports[0]["identity"][key] = "stale"
            self.assertTrue(
                gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")), key
            )
        reports = copy.deepcopy(original)
        reports[0]["status"] = "invalidated"
        self.assertTrue(gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")))
        # 未来 attempt（高于当前 run_attempt）和非法 attempt 必须拒绝；同 run 的更早 attempt 在 rerun-failed-jobs 中允许。
        future = copy.deepcopy(original)
        future[0]["identity"]["ciAttempt"] = "3"
        future[0]["evidence"] = preflight.verification_evidence.build(plan, future[0])
        self.assertIn(
            "report is from another CI run or attempt",
            gate.validate(plan, future, scope.WORKFLOW_GROUPS["gui"], ("run", "2")),
        )
        earlier = copy.deepcopy(original)
        earlier[0]["identity"]["ciAttempt"] = "1"
        for result in earlier[0]["results"]:
            if "journeyEvidence" in result:
                result["journeyEvidence"]["identity"]["ciAttempt"] = "1"
        earlier[0]["evidence"] = preflight.verification_evidence.build(plan, earlier[0])
        self.assertEqual(
            gate.validate(plan, earlier, scope.WORKFLOW_GROUPS["gui"], ("run", "2")), []
        )

    def test_workflows_support_rerun_failed_jobs_and_share_shadow_linux_core_build(self):
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text()
        gui_text = (ROOT / ".github/workflows/gui.yml").read_text()
        audit_text = (ROOT / ".github/workflows/dependency-audit.yml").read_text()
        for name, text in (("ci.yml", ci_text), ("gui.yml", gui_text)):
            with self.subTest(workflow=name):
                # 构建产物名不得绑定 run_attempt，否则 rerun-failed-jobs 下载上游构建必然 404。
                for artifact in (
                    "linux-core-build-",
                    "linux-gui-browser-inputs-",
                    "linux-gui-core-build-",
                    "macos-core-build-",
                ):
                    self.assertNotIn(artifact + "${{ github.run_attempt }}", text)
                # 门禁必须按 run_id 拉取全部 attempt 报告，再由 ci-gate.py 按 slot 取最新 attempt。
                self.assertIn("pattern: ci-checks-${{ github.run_id }}-*", text)
                self.assertNotIn(
                    "pattern: ci-checks-${{ github.run_id }}-${{ github.run_attempt }}-*", text
                )
        # 所有不含 run_attempt 的 upload-artifact 必须开启 overwrite: true，避免 rerun 409 冲突。
        for name, text in (
            ("ci.yml", ci_text),
            ("gui.yml", gui_text),
            ("dependency-audit.yml", audit_text),
        ):
            lines = text.splitlines()
            for index, line in enumerate(lines):
                if "uses: actions/upload-artifact@" not in line:
                    continue
                # 带 YAML 锚点的步骤把 uses 放在下一行，所属列表项的缩进仍是边界。
                header = (
                    lines[index - 1]
                    if index and lines[index - 1].lstrip().startswith("- &")
                    else line
                )
                indent = len(header) - len(header.lstrip())
                block_lines = [line]
                for follow in lines[index + 1 :]:
                    if follow.strip() and (len(follow) - len(follow.lstrip())) <= indent:
                        break
                    block_lines.append(follow)
                block = "\n".join(block_lines)
                if "github.run_attempt" not in block:
                    self.assertIn(
                        "overwrite: true", block, f"{name}: missing overwrite: true in:\n{block}"
                    )
        # Linux shadow、Web+Core、Core contracts 与 Relay 共用单次 Linux Core/GUI 构建，不再重复运行 make build。
        shadow_job = gui_text.split("  gui-web-core-shadow:\n", 1)[1].split(
            "  linux-core-contracts:\n", 1
        )[0]
        self.assertIn("needs: [scope, gui-linux-build, gui-linux-core-build]", shadow_job)
        self.assertIn("name: linux-gui-core-build-${{ github.run_id }}", shadow_job)
        self.assertIn("max-parallel: 5", shadow_job)
        self.assertNotIn("make build", shadow_job)
        self.assertIn("bash scripts/ci-bwrap-install.sh", shadow_job)
        bwrap_script = (ROOT / "scripts/ci-bwrap-install.sh").read_text()
        self.assertIn("Acquire::Retries=", bwrap_script)
        self.assertIn("dpkg -i", bwrap_script)
        self.assertIn("areal-ci-bwrap", bwrap_script)
        linux_core_job = gui_text.split("  linux-core-contracts:\n", 1)[1].split(
            "  relay-contracts:\n", 1
        )[0]
        self.assertIn("needs: [scope, gui-linux-build, gui-linux-core-build]", linux_core_job)
        self.assertIn("name: linux-gui-core-build-${{ github.run_id }}", linux_core_job)
        self.assertIn("bash scripts/ci-bwrap-install.sh", linux_core_job)
        self.assertNotIn("make build", linux_core_job)
        relay_job = gui_text.split("  relay-contracts:\n", 1)[1].split("  gui:\n", 1)[0]
        self.assertIn("needs: [scope, gui-linux-build, gui-linux-core-build]", relay_job)
        self.assertIn("name: linux-gui-core-build-${{ github.run_id }}", relay_job)
        self.assertNotIn("make build", relay_job)
        required_job = gui_text.split("  gui-web-core:\n", 1)[1].split(
            "  # 非阻断 Linux 影子通道", 1
        )[0]
        self.assertIn("needs: [scope, gui-linux-build, gui-linux-core-build]", required_job)
        self.assertIn("name: linux-gui-core-build-${{ github.run_id }}", required_job)
        self.assertIn("max-parallel: 3", required_job)
        self.assertIn("matrix: ${{ fromJSON(needs.scope.outputs.web_core_shards) }}", required_job)
        self.assertIn("--groups gui-web-core", required_job)
        self.assertIn('--item "$WEB_CORE_ITEMS"', required_job)
        self.assertIn(
            "--dependencies target/ci/checks/gui-linux-core-build/report.json", required_job
        )
        gate_job = gui_text.split("  gate:\n", 1)[1]
        self.assertIn("gui-linux-core-build, gui-web-core, linux-core-contracts", gate_job)

    def test_soak_verifies_exact_core_and_only_builds_after_miss_or_rejection(self):
        soak = (ROOT / ".github/workflows/gui-daily-soak.yml").read_text()
        mac, linux = soak.split("  linux-web-soak:", 1)
        self.assertNotIn("Swatinem/rust-cache@", soak)
        self.assertNotIn("actions/cache/save@", soak)
        self.assertNotIn("make build", soak)
        for prefix, job in (("&", mac), ("*", linux)):
            names = [
                "core-key",
                "core-restore",
                "core-verify",
                "rust-env",
                "sccache-restore",
                "core-build",
            ]
            offsets = [job.index("      - " + prefix + name) for name in names]
            self.assertEqual(offsets, sorted(offsets))
            self.assertLess(offsets[-1], job.index("patrol-runner.mjs"))
        restore = mac.split("- &core-restore", 1)[1].split("- &core-verify", 1)[0]
        self.assertIn("actions/cache/restore@", restore)
        self.assertIn("key: ${{ steps.core-key.outputs.cache_key }}", restore)
        self.assertNotIn("restore-keys:", restore)
        for cmd in ("key", "verify", "restore-or-build"):
            self.assertIn(
                f'core-cache.py {cmd} --target-os "$RUNNER_OS" --target-arch "$RUNNER_ARCH"', mac
            )
        self.assertIn('if [ "$RUNNER_OS" = Linux ]; then\n            tools+=(mold)', mac)
        self.assertIn("RUSTC_WRAPPER=sccache", mac)
        for step in ("rust-env", "sccache-restore", "core-build"):
            block = mac.split("- &" + step, 1)[1].split("      - ", 1)[0]
            self.assertIn("if: steps.core-verify.outputs.verified != 'true'", block)
        verify = mac.split("- &core-verify", 1)[1].split("- &rust-env", 1)[0]
        script = textwrap.dedent(verify.split("run: |", 1)[1])
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            for code in (1, 0):
                result = subprocess.run(
                    ["bash", "-e", "-c", f"python3() {{ return {code}; }}\n" + script],
                    env={**os.environ, "GITHUB_OUTPUT": str(output)},
                )
                self.assertEqual(result.returncode, 0)
                self.assertEqual(
                    output.read_text().strip() if output.exists() else "",
                    "verified=true" if code == 0 else "",
                )

    def test_release_uses_linux_only_mold_and_separate_main_compiler_cache(self):
        release = (ROOT / ".github/workflows/release.yml").read_text()
        tools = release.split("      - name: Configure pinned Linux release compiler tools", 1)[
            1
        ].split("      - name: Record tool", 1)[0]
        for step in tools.split("      - name: "):
            self.assertIn("if: runner.os == 'Linux'", step)
        for setting in (
            "install --tools sccache mold",
            "verify-linux-mold",
            "RUSTC_WRAPPER=sccache",
            "SCCACHE_CACHE_SIZE=2000M",
            "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=clang",
            "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS=-C link-arg=-fuse-ld=mold",
            "key: release-sccache-v1-",
        ):
            self.assertIn(setting, tools)
        self.assertIn(
            "if: runner.os == 'Linux' && github.ref == 'refs/heads/main' && steps.release-cache.outputs.cache-hit != 'true'",
            release,
        )
        self.assertNotIn("CARGO_PROFILE_RELEASE_", release)
        self.assertIn("make release\n", release)
        self.assertIn("scripts/package.py --profile release", release)

    def test_gui_daily_soak_linux_job_uses_system_chrome_without_root_playwright_exec(self):
        soak_text = (ROOT / ".github/workflows/gui-daily-soak.yml").read_text()
        linux_job = soak_text.split("  linux-web-soak:\n", 1)[1]
        # playwright-core 仅存在于 @areal/gui-desktop，clients/gui 根执行 exec playwright-core 必败；
        # 与 gui.yml 的 Linux Web+Core 门禁一致，直接绑定 runner 预装的 google-chrome。
        self.assertNotIn("pnpm --dir clients/gui exec playwright-core", soak_text)
        self.assertIn('chrome="$(command -v google-chrome)"', linux_job)
        self.assertIn('echo "AREAL_GUI_TEST_BROWSER=$chrome" >> "$GITHUB_ENV"', linux_job)
        self.assertIn('echo "AREAL_CHROMIUM=$chrome" >> "$GITHUB_ENV"', linux_job)
        # Linux Web+Core soak 为零 Electron 路径，不得调用会重跑无 --ignore-scripts 安装的 make gui-build。
        self.assertNotIn("make gui-build", linux_job)
        self.assertIn("pnpm --dir clients/gui build", linux_job)

    def test_qualified_linux_web_core_suites_move_out_of_macos_smoke_into_required_linux_gate(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        plan, reports = self.gate_fixture(("core/host/src/client.rs",))
        items = {item["id"]: item for item in plan["items"]}
        self.assertIn("gui-linux-core-build", items)
        self.assertEqual(items["gui-linux-core-build"]["group"], "gui-web-core-build")
        self.assertEqual(items["gui-linux-core-build"]["platforms"], ["linux"])

        required_matrix = scope.linux_web_core_required_matrix(plan, manifest)
        required_scripts = {row["script"] for row in required_matrix["include"]}
        self.assertTrue(scope.QUALIFIED_LINUX_WEB_CORE_SCRIPTS <= required_scripts)

        macos_shards = scope.smoke_shards(plan, manifest)
        self.assertLessEqual(len(macos_shards["include"]), 3)
        macos_items = {
            item_id for shard in macos_shards["include"] for item_id in shard["items"].split(",")
        }
        entries = {entry["script"]: entry for entry in manifest}
        for script in scope.QUALIFIED_LINUX_WEB_CORE_SCRIPTS:
            item_id = f"smoke:{script}"
            self.assertEqual(items[item_id]["group"], "gui-web-core")
            self.assertEqual(items[item_id]["platforms"], ["linux"])
            self.assertNotIn(item_id, macos_items)

        # 全部 7 套零 Electron ciSmoke/旅程已转正至 Linux 必选门禁，macOS smoke 分片仅保留原生 Electron 用例。
        self.assertEqual(items["smoke:test:model-selection-core"]["group"], "gui-web-core")
        self.assertEqual(items["smoke:test:model-selection-core"]["platforms"], ["linux"])
        self.assertNotIn("smoke:test:model-selection-core", macos_items)
        for item_id in macos_items:
            script = item_id.removeprefix("smoke:")
            self.assertIn("electron", entries[script]["requires"], script)
        shadow_scripts = {
            row["script"] for row in scope.linux_web_core_matrix(plan, manifest)["include"]
        }
        self.assertEqual(shadow_scripts, set())
        self.assertFalse(shadow_scripts & scope.QUALIFIED_LINUX_WEB_CORE_SCRIPTS)

        # 缺失任一迁入 Linux 必选门禁的用例必须被 GUI gate 拒绝。
        missing = copy.deepcopy(reports)
        for report in missing:
            report["results"] = [
                row for row in report["results"] if row["id"] != "smoke:test:queue"
            ]
        self.assertIn(
            "missing required check smoke:test:queue",
            gate.validate(plan, missing, scope.WORKFLOW_GROUPS["gui"], ("run", "2")),
        )

    def test_gate_selects_latest_attempt_per_slot_and_rejects_stale_or_mismatched_artifacts(self):
        plan, reports = self.gate_fixture()
        linux_report = next(report for report in reports if report["platform"] == "linux")
        darwin_report = next(report for report in reports if report["platform"] == "darwin")
        for report in (linux_report, darwin_report):
            report["identity"]["ciAttempt"] = "1"
            for result in report["results"]:
                if "journeyEvidence" in result:
                    result["journeyEvidence"]["identity"]["ciAttempt"] = "1"
            report["evidence"] = preflight.verification_evidence.build(plan, report)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            # attempt 1 的 linux 通过，darwin 失败；attempt 2 重跑 darwin 并通过。
            failed_darwin = copy.deepcopy(darwin_report)
            failed_darwin["status"] = "failed"
            failed_darwin["results"][0]["status"] = "failed"
            failed_darwin["results"][0]["exitCode"] = 1
            failed_darwin["evidence"] = preflight.verification_evidence.build(plan, failed_darwin)

            passed_darwin_v2 = copy.deepcopy(darwin_report)
            passed_darwin_v2["identity"]["ciAttempt"] = "2"
            for result in passed_darwin_v2["results"]:
                if "journeyEvidence" in result:
                    result["journeyEvidence"]["identity"]["ciAttempt"] = "2"
            passed_darwin_v2["evidence"] = preflight.verification_evidence.build(
                plan, passed_darwin_v2
            )

            for name, payload in (
                ("ci-checks-run-1-linux", linux_report),
                ("ci-checks-run-1-darwin", failed_darwin),
                ("ci-checks-run-2-darwin", passed_darwin_v2),
            ):
                slot_dir = root / name
                slot_dir.mkdir()
                (slot_dir / "report.json").write_text(json.dumps(payload))

            loaded, load_failures = gate.load_reports(root, ("run", "2"))
            self.assertEqual(load_failures, [])
            self.assertEqual(
                gate.validate(plan, loaded, scope.WORKFLOW_GROUPS["gui"], ("run", "2")), []
            )

            # attempt 2 失败不能被 attempt 1 的通过掩盖，且 attempt 2 目录整体覆盖 attempt 1（不会混用旧子报告）。
            failed_v2 = copy.deepcopy(passed_darwin_v2)
            failed_v2["status"] = "failed"
            failed_v2["results"][0]["status"] = "failed"
            failed_v2["results"][0]["exitCode"] = 1
            failed_v2["evidence"] = preflight.verification_evidence.build(plan, failed_v2)
            (root / "ci-checks-run-1-darwin" / "report.json").write_text(json.dumps(darwin_report))
            (root / "ci-checks-run-2-darwin" / "report.json").write_text(json.dumps(failed_v2))
            loaded, load_failures = gate.load_reports(root, ("run", "2"))
            self.assertEqual(load_failures, [])
            self.assertTrue(gate.validate(plan, loaded, scope.WORKFLOW_GROUPS["gui"], ("run", "2")))

            # 产物目录名声明 attempt 2 但报告体内仍是 attempt 1 必须拒绝。
            (root / "ci-checks-run-2-darwin" / "report.json").write_text(json.dumps(darwin_report))
            _loaded, load_failures = gate.load_reports(root, ("run", "2"))
            self.assertTrue(
                any("report artifact identity mismatch" in msg for msg in load_failures)
            )

    def test_preflight_dependencies_accept_same_run_earlier_attempt_and_reject_future_or_other_run(
        self,
    ):
        plan, _ = self.gate_fixture(("Makefile",), workflow="verify")
        item = next(row for row in plan["items"] if row["id"] == "format")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def dep_report(run_id, attempt):
                return {
                    "schemaVersion": 1,
                    "kind": "verification-report",
                    "status": "passed",
                    "platform": "linux",
                    "identity": {
                        "planHash": plan["planHash"],
                        **plan["source"],
                        "ciRunId": run_id,
                        "ciAttempt": attempt,
                    },
                    "results": [{"id": "verify-core-build", "status": "passed", "exitCode": 0}],
                }

            with patch.dict(os.environ, {"GITHUB_RUN_ID": "run-42", "GITHUB_RUN_ATTEMPT": "2"}):
                report = preflight.run_plan(
                    plan,
                    root,
                    [item],
                    root / "ok",
                    runner=lambda *a, **kw: subprocess.CompletedProcess(a[0], 0),
                    capability_probe=lambda *a, **kw: {"python3"},
                    input_probe=lambda: plan["source"]["inputHash"],
                    dependencies=[dep_report("run-42", "1")],
                    platform="linux",
                )
                self.assertEqual(report["status"], "passed")
                for bad_run, bad_attempt in (("run-42", "3"), ("run-99", "1"), ("run-42", "stale")):
                    with (
                        self.subTest(run=bad_run, attempt=bad_attempt),
                        self.assertRaisesRegex(
                            ValueError, "different source, plan, run or attempt"
                        ),
                    ):
                        preflight.run_plan(
                            plan,
                            root,
                            [item],
                            root / f"bad-{bad_run}-{bad_attempt}",
                            runner=lambda *a, **kw: subprocess.CompletedProcess(a[0], 0),
                            capability_probe=lambda *a, **kw: {"python3"},
                            input_probe=lambda: plan["source"]["inputHash"],
                            dependencies=[dep_report(bad_run, bad_attempt)],
                            platform="linux",
                        )

    def test_duplicate_unexpected_and_wrong_platform_receipts_fail(self):
        plan, original = self.gate_fixture()
        for operation in ("duplicate", "unexpected", "platform"):
            reports = copy.deepcopy(original)
            if operation == "duplicate":
                reports[0]["results"].append(reports[0]["results"][0])
            elif operation == "unexpected":
                reports[0]["results"].append(
                    {"id": "not-required", "status": "passed", "exitCode": 0}
                )
            else:
                reports[0]["platform"] = "win32"
            self.assertTrue(
                gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")), operation
            )

    def test_cli_diff_keeps_binary_consumers_and_their_build_inputs(self):
        # PR #331 的文件清单，含新增子命令、共享入口、集成测试与双语指南。
        paths = [
            "clients/cli/src/acp/backend.rs",
            "clients/cli/src/acp/mod.rs",
            "clients/cli/src/acp/protocol.rs",
            "clients/cli/src/acp/server.rs",
            "clients/cli/src/acp/session_ops.rs",
            "clients/cli/src/acp/tests.rs",
            "clients/cli/src/main.rs",
            "clients/cli/src/models.rs",
            "clients/cli/src/rpc.rs",
            "clients/cli/tests/acp_conformance.rs",
            "docs/guides/clients.en.md",
            "docs/guides/clients.md",
        ]
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        expected_smokes = {
            "smoke:" + entry["script"]
            for entry in manifest
            if entry.get("ciSmoke") and "core-binary" in entry["requires"]
        }
        full, _ = self.gate_fixture(["core/engine/src/lib.rs"])
        for diff in (paths, ["clients/cli/src/main.rs"], ["clients/cli/assets/help.txt"]):
            with self.subTest(diff=diff):
                plan, _ = self.gate_fixture(diff)
                self.assertTrue(scope.applicable("release", diff))
                self.assertTrue(scope.applicable("verify", diff))
                self.assertEqual(plan["affectedJourneys"], [])
                self.assertEqual(plan["fallbackPaths"], [])
                items = {item["id"]: item for item in plan["items"]}
                self.assertEqual(
                    {name for name in items if name.startswith("smoke:")}, expected_smokes
                )
                self.assertEqual(scope.browser_matrix(plan), {"include": []})
                self.assertEqual(
                    {item["group"] for item in plan["items"]} & scope.WORKFLOW_GROUPS["gui"],
                    {
                        "gui-portable-build",
                        "gui-web-core-build",
                        "gui-web-core",
                        "linux-core-contracts",
                        "relay",
                        "gui-build",
                        "smoke",
                    },
                )
                preserved = scope.WORKFLOW_GROUPS["verify"] | {
                    "gui-portable-build",
                    "linux-core-contracts",
                    "relay",
                }
                for item in full["items"]:
                    if item["group"] in preserved and item["id"] != "gate-delta":
                        self.assertEqual(items[item["id"]], {**item, "reasons": diff})
                self.assertEqual("gate-delta" in items, any(p.endswith(".rs") for p in diff))
                self.assertTrue(all(set(i["dependsOn"]) <= items.keys() for i in items.values()))

    def test_cli_mixed_and_fallback_plans_keep_full_gui(self):
        cli = "clients/cli/src/main.rs"
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        for other in (
            "core/host/src/client.rs",
            "runtime/daemon/src/main.rs",
            "schemas/example.json",
            "Cargo.toml",
            "Cargo.lock",
            "clients/cli/Cargo.toml",
            "clients/gui/package.json",
            "clients/gui/scripts/journey-manifest.json",
            "scripts/ci-scope.py",
            ".github/workflows/gui.yml",
            "unknown/file",
            "clients/cli/../gui/file",
        ):
            with self.subTest(other=other):
                plan, _ = self.gate_fixture([cli, other])
                self.assertTrue(
                    {"gui-health", "gui-unit", "gui-browser", "gui-portable", "gui-native-checks"}
                    <= {i["group"] for i in plan["items"]}
                )
                if other.startswith("core/host/"):
                    self.assertTrue(plan["affectedJourneys"])
                    self.assertIn("host-protocol", {i["id"] for i in plan["items"]})
                if Path(other).name in {"Cargo.toml", "Cargo.lock"}:
                    self.assertIn("dependency-audit", {i["id"] for i in plan["items"]})
        for mode in ("conservative-full", "error-fallback"):
            plan = scope.build_plan([cli], {"baseRevision": "base"}, manifest, selection_mode=mode)
            self.assertTrue(scope.browser_matrix(plan)["include"])

    def test_cli_scope_preserves_gui_checks_from_stale_event_base(self):
        owned = ["clients/cli/src/main.rs"]
        selection = [*owned, "scripts/ci-scope.py"]
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        source = {"baseRevision": "base"}
        plan = scope.build_plan(owned, source, manifest, safety_paths=selection)
        expected = scope.build_plan(selection, source, manifest)
        self.assertIn("gui-manifest-fast", {item["id"] for item in plan["items"]})
        self.assertEqual(plan["items"], expected["items"])

    def test_cli_event_scope_and_gui_gate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self._init_temp_repo(Path(directory) / "repo")
            base = scope.git(root, "rev-parse", "HEAD").decode().strip()
            path = root / "clients/cli/src/main.rs"
            path.parent.mkdir(parents=True)
            path.write_text("fn main() {}\n")
            scope.git(root, "add", ".")
            scope.git(root, "commit", "-qm", "cli")
            head = scope.git(root, "rev-parse", "HEAD").decode().strip()
            merge = self.merge_checkout(root, base, head)
            event = Path(directory) / "event.json"
            pr = {
                "pull_request": {
                    "number": 42,
                    "base": {"sha": base, "ref": "main", "repo": {"full_name": "owner/repo"}},
                    "head": {"sha": head},
                }
            }
            for name, payload, enabled, proof in (
                ("pull_request", pr, True, True),
                ("pull_request", pr, True, False),
                ("pull_request", pr, False, False),
                ("merge_group", {"merge_group": {"head_sha": merge, "base_sha": base}}, True, True),
                ("push", {"before": base, "after": merge}, True, True),
            ):
                event.write_text(json.dumps(payload))
                env = {**self.pr_environment(event, merge), "GITHUB_EVENT_NAME": name}
                if not proof:
                    env["MERGE_QUEUE_RULESET"] = ""
                with (
                    self.subTest(event=name, enabled=enabled, proof=proof),
                    patch.dict(os.environ, env),
                ):
                    plan = scope.repository_plan(root, merge_queue_all_macos=enabled)
                    if name == "pull_request":
                        comparison = plan["source"]["prComparison"]
                        self.assertEqual(comparison["parents"], [base, head])
                        self.assertFalse(comparison["fallbackReason"])
                    deferred = enabled and proof and name == "pull_request"
                    self.assertEqual(
                        plan["tiering"]["tier"], "pr-all-macos" if deferred else "full-native"
                    )
                    self.assertEqual(
                        {i["group"] for i in plan["items"] if i["executionTier"] == "merge-queue"},
                        {"native", "gui-build", "smoke"} if deferred else set(),
                    )
                    active = {
                        "scope",
                        "gui-linux-build",
                        "gui-linux-core-build",
                        "gui-web-core",
                        "linux-core-contracts",
                        "relay-contracts",
                    }
                    if not deferred:
                        active.update({"gui", "smoke"})
                    jobs = {
                        job: {"result": "success" if job in active else "skipped"}
                        for job in scope.JOB_GROUPS["gui"]
                    }
                    self.assertEqual(gate.validate_jobs(plan, "gui", jobs, event_name=name), [])
                    for job in active:
                        broken = {**jobs, job: {"result": "skipped"}}
                        self.assertTrue(gate.validate_jobs(plan, "gui", broken, event_name=name))
                    _, reports = self.gate_fixture(plan=plan)
                    groups = scope.WORKFLOW_GROUPS["gui"]
                    self.assertEqual(
                        gate.validate(plan, reports, groups, ("run", "2"), event_name=name), []
                    )
                    self.assertTrue(gate.validate(plan, [], groups, ("run", "2"), event_name=name))

    def test_non_gui_pr_selection_and_gate(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        source = {
            "baseRevision": "base",
            "sourceRevision": "merge",
            "headRevision": "head",
            "inputHash": "inputs",
        }
        relay = {"gui-portable-build", "gui-web-core-build", "relay", "linux-core-contracts"}
        full = scope.WORKFLOW_GROUPS["gui"] - scope.ALL_MACOS_GROUPS
        for path, expected in (
            ("services/remote-relay/package-lock.json", relay),
            ("services/remote-relay/src/server.mjs", relay),
            ("core/engine/tests/http_model.rs", set()),
            ("clients/cli/tests/host_lifecycle.rs", set()),
            ("PRODUCT.md", set()),
            (".agents/skills/design-principles/SKILL.md", set()),
            ("clients/gui/renderer/src/Composer.tsx", full),
            ("clients/gui/AGENTS.md", full),
            ("core/host/src/gateway/send.rs", full),
            ("runtime/client/tests/example.rs", full),
            ("core/engine/tests/nested/Cargo.toml", full),
            ("core/test-support/tests/helper.rs", full),
        ):
            with self.subTest(path=path):
                plan = scope.build_plan([path], source, manifest, trusted_pr=True)
                groups = {i["group"] for i in plan["items"]}
                self.assertEqual(groups & full, expected)
                items = {i["id"]: i for i in plan["items"]}
                self.assertTrue(all(set(i["dependsOn"]) <= items.keys() for i in items.values()))
                if path.startswith("services/remote-relay/"):
                    self.assertEqual(items["relay-contracts"]["command"][-1], "test:remote-relay")
                    self.assertIn("node-24.22.1", items["relay-contracts"]["requires"])
                    self.assertIn("openssl", items["relay-contracts"]["requires"])
                    self.assertEqual(
                        set(items["relay-contracts"]["dependsOn"]),
                        {"relay-install", "portable:renderer", "gui-linux-core-build"},
                    )
                    self.assertIn("relay-install", items)
                    self.assertEqual(
                        items["linux-core-contracts"]["expectedTests"]["linux"],
                        ["test:host-protocol-conformance"],
                    )
                    if path.endswith("package-lock.json"):
                        self.assertIn("dependency-audit", items)
                if path.endswith("http_model.rs"):
                    self.assertIn("rust-tests:engine-1", items)
                if not expected or expected == relay:
                    self.assertFalse(scope.browser_matrix(plan)["include"])
                    self.assertFalse(scope.web_core_shards(plan, manifest)["include"])
                    self.assertFalse(scope.linux_web_core_matrix(plan, manifest)["include"])
                jobs = {
                    name: {"result": "success" if not required or groups & required else "skipped"}
                    for name, required in scope.JOB_GROUPS["gui"].items()
                }
                self.assertEqual(
                    gate.validate_jobs(plan, "gui", jobs, event_name="pull_request"), []
                )
                for name, result in jobs.items():
                    if result["result"] == "success":
                        broken = {**jobs, name: {"result": "skipped"}}
                        self.assertTrue(
                            gate.validate_jobs(plan, "gui", broken, event_name="pull_request")
                        )

    def test_trusted_rust_pr_with_companion_docs_keeps_code_impact_and_full_evidence(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        case = "clients/cli/tests/host_lifecycle.rs"
        paths = [case, "docs/api/host.md", "docs/api/host.en.md"]

        def plan(**kw):
            return scope.build_plan(paths, {"baseRevision": "base"}, manifest, **kw)

        narrow = plan(trusted_pr=True, same_repo_pr=True)
        items = {i["id"]: i for i in narrow["items"]}
        self.assertEqual(narrow["paths"], paths)
        self.assertEqual(items["docs"]["reasons"], paths)
        for shard_id, partition in (
            ("rust-tests:host-1", "hash:1/2"),
            ("rust-tests:host-2", "hash:2/2"),
        ):
            cmd = items[shard_id]["command"]
            self.assertEqual(cmd[cmd.index("-E") + 1], "package(areal-cli)")
            self.assertEqual(cmd[-2:], ["--partition", partition])
        self.assertEqual(
            [i for i in items if i.startswith("rust-tests:")],
            ["rust-tests:host-1", "rust-tests:host-2"],
        )
        self.assertEqual(
            items["rust-lint"]["command"],
            [
                "cargo",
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
        fork_pr = plan(trusted_pr=True, same_repo_pr=False)
        self.assertEqual(
            {i["id"]: i["command"] for i in fork_pr["items"]}["rust-lint"], ["make", "lint"]
        )
        self.assertFalse({i["group"] for i in items.values()} & scope.WORKFLOW_GROUPS["gui"])
        self.assertIn(
            "missing required check rust-tests:host-1", gate.validate(narrow, [], {"verify-tests"})
        )
        self.assertIn(
            "missing required check rust-tests:host-2", gate.validate(narrow, [], {"verify-tests"})
        )
        for options in (
            {"trusted_pr": False},
            {"require_native": True},
            {"selection_mode": "error-fallback"},
            {"selection_mode": "conservative-full"},
            *(
                {"safety_paths": [*paths, p]}
                for p in (
                    "docs/guides/programmatic-tools.md",
                    "docs/api/../host.md",
                    "scripts/ci-scope.py",
                    "schemas/areal-host-protocol-v1.json",
                    "unknown/input",
                    "Cargo.lock",
                )
            ),
        ):
            with self.subTest(options=options):
                broad = plan(**{"trusted_pr": True, "same_repo_pr": True, **options})
                ids = {i["id"] for i in broad["items"]}
                by_id = {i["id"]: i for i in broad["items"]}
                self.assertIn("rust-tests:runtime", ids)
                self.assertIn("rust-tests:engine-1", ids)
                self.assertIn("portable:renderer", ids)
                self.assertEqual(by_id["rust-lint"]["command"], ["make", "lint"])

    def test_non_gui_pr_fails_closed(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        full = scope.WORKFLOW_GROUPS["gui"] - scope.ALL_MACOS_GROUPS
        for path in ("core/engine/tests/http_model.rs", "services/remote-relay/package.json"):
            for options in (
                {"trusted_pr": False},
                {"selection_mode": "conservative-full"},
                {"selection_mode": "error-fallback"},
                {"require_native": True},
                *(
                    {"safety_paths": [path, other]}
                    for other in (
                        "clients/gui/renderer/src/Composer.tsx",
                        "schemas/example.json",
                        "core/host/src/gateway/send.rs",
                        "runtime/client/tests/test.rs",
                        "Cargo.toml",
                        "Cargo.lock",
                        ".github/workflows/gui.yml",
                        "scripts/check-changed.py",
                        "services/remote-relay/../unknown",
                        "unknown/file",
                    )
                ),
            ):
                with self.subTest(path=path, options=options):
                    plan = scope.build_plan(
                        [path],
                        {"baseRevision": "base"},
                        manifest,
                        **{"trusted_pr": True, **options},
                    )
                    self.assertTrue(full <= {item["group"] for item in plan["items"]})

    def test_docs_only_skip_is_derived_from_an_empty_gui_projection(self):
        jobs = {
            name: {"result": "success" if name == "scope" else "skipped"}
            for name in scope.JOB_GROUPS["gui"]
        }
        for path in ("docs/features.md", "tests/perf/perf.py"):
            with self.subTest(path=path):
                plan, reports = self.gate_fixture([path])
                self.assertEqual(reports, [])
                self.assertEqual(
                    gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")), []
                )
                self.assertEqual(gate.validate_jobs(plan, "gui", jobs), [])
                missing_scope = {**jobs, "scope": {"result": "skipped"}}
                self.assertTrue(gate.validate_jobs(plan, "gui", missing_scope))

    def test_gui_plan_preserves_every_current_production_build_prerequisite(self):
        plan, _ = self.gate_fixture(("clients/gui/renderer/src/App.tsx",))
        config = (ROOT / "clients/gui/vite.config.mts").read_text()
        block = config.split('"build-suite": {', 1)[1].split('"design-build": {', 1)[0]
        dependencies = json.loads(re.search(r"dependsOn: (\[[^\]]+\])", block).group(1))
        tasks = {
            item.get("productionTask")
            for item in plan["items"]
            if item["group"] == "gui-portable-build"
        }
        self.assertTrue(set(dependencies) <= tasks)

    def test_native_dmg_contract_has_one_declared_mac_owner(self):
        plan, _ = self.gate_fixture()
        portable = next(item for item in plan["items"] if item["id"] == "gui-portable")
        self.assertNotIn("test:macos-dmg", portable["expectedTests"]["darwin"])
        self.assertEqual(sum(item["command"][-1] == "test:macos-dmg" for item in plan["items"]), 1)

    def test_container_plan_keeps_all_existing_native_security_and_ownership_checks(self):
        plan, _ = self.gate_fixture()
        names = {item["id"] for item in plan["items"] if item["group"] == "container"}
        self.assertTrue(
            {
                "container-native",
                "container-sandbox",
                "container-tools",
                "container-unified",
                "container-ownership",
            }
            <= names
        )

    def test_gui_inputs_and_inapplicable_docs(self):
        for path in (
            "clients/cli/src/main.rs",
            "clients/tui/src/lib.rs",
            "core/server/build.rs",
            "runtime/daemon/src/main.rs",
            "schemas/native-host-v2.json",
            "Makefile",
        ):
            with self.subTest(path=path):
                self.assertTrue(scope.applicable("gui", [path]))
        self.assertFalse(scope.applicable("gui", ["docs/features.md"]))

    def test_real_npm_scanner_error_in_isolated_lock_fixture_still_runs_next_scan(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("package.json", "package-lock.json"):
                shutil.copy2(ROOT / name, root / name)
            results = audit.scan_all(
                [
                    (
                        "offline-registry",
                        [
                            "npm",
                            "audit",
                            "--json",
                            "--registry",
                            "http://127.0.0.1:1",
                            "--fetch-retries=0",
                            "--fetch-timeout=1000",
                        ],
                        ".",
                    ),
                    (
                        "next-scan",
                        [
                            sys.executable,
                            "-c",
                            'print(\'{"metadata":{"vulnerabilities":{"total":0,"high":0}}}\')',
                        ],
                        ".",
                    ),
                ],
                root=root,
            )
            self.assertEqual([item["status"] for item in results], ["scan_error", "clean"])
            self.assertFalse(all(item["status"] == "clean" for item in results))

    def test_unexpected_skip_failure_cancel_or_missing_result_fails(self):
        for needed in (True, False):
            for result in ("success", "failure", "cancelled", "skipped", ""):
                self.assertEqual(
                    scope.require_result(needed, result),
                    result == ("success" if needed else "skipped"),
                )

    def test_all_scanners_run_despite_vulnerable_fixture_and_scan_error(self):
        calls = []

        def runner(command, **kwargs):
            calls.append(command[0])
            if command[0] == "rust":
                return subprocess.CompletedProcess(
                    command, 1, '{"vulnerabilities":{"list":[{"id":"fixture-only"}]}}', ""
                )
            if command[0] == "broken":
                return subprocess.CompletedProcess(
                    command, 1, '{"error":{"code":"registry-unavailable"}}', ""
                )
            return subprocess.CompletedProcess(
                command, 0, '{"metadata":{"vulnerabilities":{"total":0,"high":0}}}', ""
            )

        results = audit.scan_all(
            [(name, [name], ".") for name in ("rust", "broken", "npm", "pnpm")], run=runner
        )
        self.assertEqual(calls, ["rust", "broken", "npm", "pnpm"])
        self.assertEqual(
            [item["status"] for item in results],
            ["vulnerabilities", "scan_error", "clean", "clean"],
        )

    def test_scanner_retries_transient_scan_error_without_retrying_vulnerabilities(self):
        calls = []
        sleeps = []

        def runner(command, **kwargs):
            calls.append(command[0])
            if command[0] == "flaky" and calls.count("flaky") == 1:
                return subprocess.CompletedProcess(
                    command, 1, '{"error":{"code":"registry-unavailable"}}', ""
                )
            if command[0] == "vuln":
                return subprocess.CompletedProcess(
                    command, 1, '{"vulnerabilities":{"list":[{"id":"fixture-only"}]}}', ""
                )
            return subprocess.CompletedProcess(
                command, 0, '{"metadata":{"vulnerabilities":{"total":0,"high":0}}}', ""
            )

        results = audit.scan_all(
            [(name, [name], ".") for name in ("flaky", "vuln")],
            run=runner,
            retries=2,
            sleep=sleeps.append,
        )
        self.assertEqual(calls, ["flaky", "flaky", "vuln"])
        self.assertEqual(sleeps, [2])
        self.assertEqual([item["status"] for item in results], ["clean", "vulnerabilities"])

    def test_malformed_or_missing_scanner_results_cannot_pass(self):
        for report in (
            None,
            {},
            {"error": "failed"},
            {"metadata": None},
            {"metadata": []},
            {"metadata": "invalid"},
            {"metadata": {"vulnerabilities": None}},
            {"metadata": {"vulnerabilities": {"high": -1}}},
            {"metadata": {"vulnerabilities": {"high": "1"}}},
        ):
            self.assertEqual(audit.outcome(0, report), "scan_error")
        self.assertEqual(audit.outcome(1, {"vulnerabilities": {"list": []}}), "scan_error")

    def _init_temp_repo(self, directory):
        root = Path(directory).resolve()
        subprocess.run(["git", "init", "-q", "-b", "main", str(root)], check=True)
        subprocess.run(
            ["git", "config", "user.email", "ci-test@example.invalid"], cwd=root, check=True
        )
        subprocess.run(["git", "config", "user.name", "CI Test"], cwd=root, check=True)
        (root / "clients/gui/scripts").mkdir(parents=True)
        shutil.copy2(
            ROOT / "clients/gui/scripts/test-manifest.json",
            root / "clients/gui/scripts/test-manifest.json",
        )
        (root / "docs").mkdir(parents=True)
        (root / "docs/readme.md").write_text("base\n")
        (root / "core/engine/src").mkdir(parents=True)
        (root / "core/engine/src/lib.rs").write_text("pub fn v() -> u32 { 1 }\n")
        (root / "Cargo.toml").write_text("[workspace]\n")
        (root / "Makefile").write_text("# fixture\n")
        subprocess.run(["git", "add", "."], cwd=root, check=True)
        subprocess.run(["git", "commit", "-qm", "initial"], cwd=root, check=True)
        return root

    def test_push_diff_and_conservative_full_ancestor_semantics(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self._init_temp_repo(Path(directory) / "repo")
            c0 = scope.git(root, "rev-parse", "HEAD").decode().strip()
            # c1 改 docs 和 core/engine；c2 回滚 core/engine，验证净树差异只保留 docs/readme.md。
            (root / "docs/readme.md").write_text("changed\n")
            (root / "core/engine/src/lib.rs").write_text("pub fn v() -> u32 { 2 }\n")
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(["git", "commit", "-qm", "c1"], cwd=root, check=True)
            (root / "core/engine/src/lib.rs").write_text("pub fn v() -> u32 { 1 }\n")
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(["git", "commit", "-qm", "c2"], cwd=root, check=True)
            c2 = scope.git(root, "rev-parse", "HEAD").decode().strip()

            event_file = Path(directory) / "event.json"
            # (1) 正常 push：有效祖先 before..HEAD 走净树 diff，不再退化为全量 ls-files。
            event_file.write_text(json.dumps({"before": c0, "after": c2}))
            with patch.dict(
                os.environ, {"GITHUB_EVENT_PATH": str(event_file), "GITHUB_EVENT_NAME": "push"}
            ):
                push_plan = scope.repository_plan(root)
            self.assertEqual(push_plan["selectionMode"], "diff")
            self.assertNotIn("selectionFallback", push_plan)
            self.assertEqual(push_plan["comparisonBase"], c0)
            self.assertEqual(push_plan["paths"], ["docs/readme.md"])

            # (2) push event.after != HEAD 必须 fail-closed。
            event_file.write_text(json.dumps({"before": c0, "after": "a" * 40}))
            with (
                patch.dict(
                    os.environ, {"GITHUB_EVENT_PATH": str(event_file), "GITHUB_EVENT_NAME": "push"}
                ),
                self.assertRaisesRegex(ValueError, "event.after"),
            ):
                scope.repository_plan(root)

            # (3) 初始推送（before=000...）与强推/不可达 before 进入 conservative-full 且 comparisonBase=None：
            # 基点无关项正常执行，基点相关项绝不自比 HEAD，显式报 blocked(no-admissible-baseline-ancestor) 且门禁拒绝。
            for bad_before in ("0" * 40, "f" * 40):
                with self.subTest(bad_before=bad_before):
                    event_file.write_text(json.dumps({"before": bad_before, "after": c2}))
                    with patch.dict(
                        os.environ,
                        {"GITHUB_EVENT_PATH": str(event_file), "GITHUB_EVENT_NAME": "push"},
                    ):
                        full_plan = scope.repository_plan(root)
                    self.assertEqual(full_plan["selectionMode"], "conservative-full")
                    self.assertNotIn("selectionFallback", full_plan)
                    self.assertIsNone(full_plan["comparisonBase"])
                    self.assertIn("Cargo.toml", full_plan["paths"])

                    executed = []

                    def fake_runner(command, **kwargs):
                        executed.append((command, kwargs["env"].get("AREAL_DESIGN_BASE")))
                        return subprocess.CompletedProcess(command, 0)

                    selected = [
                        item
                        for item in full_plan["items"]
                        if item["id"] in {"host-protocol", "desktop-ipc-freeze", "gui-health"}
                    ]
                    out_dir = Path(directory) / f"out-{bad_before[:4]}"
                    with patch.dict(os.environ, {"GITHUB_RUN_ID": "r1", "GITHUB_RUN_ATTEMPT": "1"}):
                        report = preflight.run_plan(
                            full_plan,
                            root,
                            selected,
                            out_dir,
                            runner=fake_runner,
                            capability_probe=lambda *a, **kw: {"python3", "node-24.22.1"},
                            platform="linux",
                        )
                    self.assertEqual(len(executed), 1)
                    self.assertEqual(executed[0][0], ["make", "host-protocol-static"])
                    self.assertEqual(executed[0][1], "")
                    by_id = {row["id"]: row for row in report["results"]}
                    self.assertEqual(by_id["host-protocol"]["status"], "passed")
                    self.assertEqual(by_id["desktop-ipc-freeze"]["status"], "blocked")
                    self.assertEqual(
                        by_id["desktop-ipc-freeze"]["reason"], "no-admissible-baseline-ancestor"
                    )
                    self.assertEqual(by_id["gui-health"]["status"], "blocked")
                    self.assertEqual(
                        by_id["gui-health"]["reason"], "no-admissible-baseline-ancestor"
                    )
                    self.assertEqual(report["status"], "blocked")
                    failures = gate.validate(full_plan, [report], {"gui-health"}, ("r1", "1"))
                    self.assertTrue(any("no-admissible-baseline-ancestor" in f for f in failures))
                    self.assertIn("report is blocked", failures)

            # (4) Sub-case 4a：workflow_dispatch 在分支上存在可达可信祖先（origin/main merge-base），
            # 统一传入该单一祖先 SHA，所有基点相关检查正常通过。
            subprocess.run(
                ["git", "update-ref", "refs/remotes/origin/main", c0], cwd=root, check=True
            )
            event_file.write_text(json.dumps({"inputs": {}}))
            with patch.dict(
                os.environ,
                {"GITHUB_EVENT_PATH": str(event_file), "GITHUB_EVENT_NAME": "workflow_dispatch"},
            ):
                dispatch_plan = scope.repository_plan(root)
            self.assertEqual(dispatch_plan["selectionMode"], "conservative-full")
            self.assertNotIn("selectionFallback", dispatch_plan)
            self.assertEqual(dispatch_plan["comparisonBase"], c0)
            self.assertEqual(dispatch_plan["source"]["baseRevision"], c0)
            seen_bases = []

            def dispatch_runner(command, **kwargs):
                seen_bases.append((command, kwargs["env"].get("AREAL_DESIGN_BASE")))
                return subprocess.CompletedProcess(command, 0)

            health_item = next(
                item for item in dispatch_plan["items"] if item["id"] == "gui-health"
            )
            with patch.dict(os.environ, {"GITHUB_RUN_ID": "r2", "GITHUB_RUN_ATTEMPT": "1"}):
                dispatch_report = preflight.run_plan(
                    dispatch_plan,
                    root,
                    [health_item],
                    Path(directory) / "out-dispatch",
                    runner=dispatch_runner,
                    capability_probe=lambda *a, **kw: {"python3", "node-24.22.1"},
                    platform="linux",
                )
            self.assertEqual(dispatch_report["status"], "passed")
            self.assertEqual(seen_bases[0][1], c0)
            self.assertIn(f"CI_BASE={c0}", seen_bases[0][0])
            self.assertEqual(
                gate.validate(dispatch_plan, [dispatch_report], {"gui-health"}, ("r2", "1")), []
            )

    @patch.dict(os.environ, {"GITHUB_EVENT_PATH": "", "GITHUB_EVENT_NAME": ""})
    def test_shallow_authenticated_plan_identity_tamper_dirty_mutation_and_gate_recomputation(self):
        with tempfile.TemporaryDirectory() as directory:
            full_repo = self._init_temp_repo(Path(directory) / "full")
            base_sha = scope.git(full_repo, "rev-parse", "HEAD").decode().strip()
            (full_repo / "core/engine/src/lib.rs").write_text("pub fn v() -> u32 { 99 }\n")
            subprocess.run(["git", "add", "."], cwd=full_repo, check=True)
            subprocess.run(["git", "commit", "-qm", "pr change"], cwd=full_repo, check=True)
            head_sha = scope.git(full_repo, "rev-parse", "HEAD").decode().strip()

            full_plan = scope.repository_plan(full_repo, base_sha)
            expected_hash = full_plan["planHash"]
            plan_file = Path(directory) / "plan.json"
            plan_file.write_text(json.dumps(full_plan))

            # 真实 depth=1 浅克隆：base_sha 在浅克隆中不可达，但认证 plan 与独立 gate 重算仍保持三方一致。
            shallow_repo = Path(directory) / "shallow"
            subprocess.run(
                [
                    "git",
                    "clone",
                    "--quiet",
                    "--depth",
                    "1",
                    f"file://{full_repo}",
                    str(shallow_repo),
                ],
                check=True,
            )
            self.assertFalse(scope.commit_exists(shallow_repo, base_sha))
            self.assertEqual(
                scope.git(shallow_repo, "rev-parse", "HEAD").decode().strip(), head_sha
            )

            # (1) 正常浅克隆消费认证计划：原样保留 inputHash/planHash，终态就绪探针也通过，且完整仓 gate 独立重算一致。
            loaded = preflight.load_authenticated_plan(plan_file, expected_hash, shallow_repo)
            self.assertEqual(loaded["source"]["inputHash"], full_plan["source"]["inputHash"])
            clean_probe = preflight.make_clean_checkout_probe(shallow_repo, loaded)
            self.assertEqual(clean_probe(), full_plan["source"]["inputHash"])
            early_items = [item for item in loaded["items"] if item["group"] == "early"]
            with patch.dict(
                os.environ, {"GITHUB_RUN_ID": "run-shallow", "GITHUB_RUN_ATTEMPT": "1"}
            ):
                report = preflight.run_plan(
                    loaded,
                    shallow_repo,
                    early_items,
                    Path(directory) / "shallow-out",
                    runner=lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0),
                    capability_probe=lambda *a, **kw: {"python3"},
                    input_probe=clean_probe,
                    platform="linux",
                )
            self.assertEqual(report["status"], "passed")
            self.assertEqual(report["identity"]["inputHash"], full_plan["source"]["inputHash"])
            self.assertEqual(report["identity"]["planHash"], expected_hash)
            self.assertEqual(clean_probe(), full_plan["source"]["inputHash"])

            recomputed = scope.repository_plan(full_repo, base_sha)
            self.assertEqual(recomputed["planHash"], expected_hash)
            self.assertEqual(
                gate.validate(recomputed, [report], {"early"}, ("run-shallow", "1")), []
            )

            # (2) 篡改命令并重算自哈希：因 --expected-plan-hash 独立绑定而被拒绝。
            tampered = copy.deepcopy(full_plan)
            tampered["items"][0]["command"] = ["true"]
            tampered["planHash"] = scope.canonical_plan_hash(tampered)
            self.assertNotEqual(tampered["planHash"], expected_hash)
            tampered_file = Path(directory) / "tampered.json"
            tampered_file.write_text(json.dumps(tampered))
            with self.assertRaisesRegex(ValueError, "hash mismatch"):
                preflight.load_authenticated_plan(tampered_file, expected_hash, shallow_repo)

            # (3) 入口脏工作区必须被拒绝。
            (shallow_repo / "core/engine/src/lib.rs").write_text("pub fn v() -> u32 { 100 }\n")
            with self.assertRaisesRegex(ValueError, "dirty worktree or index"):
                preflight.load_authenticated_plan(plan_file, expected_hash, shallow_repo)
            subprocess.run(["git", "checkout", "--", "."], cwd=shallow_repo, check=True)

            # (4) 执行期间工作区被改动：当场 invalidated 且终态探针失败。
            def mutating_runner(command, **kwargs):
                (shallow_repo / "core/engine/src/lib.rs").write_text("pub fn v() -> u32 { 101 }\n")
                return subprocess.CompletedProcess(command, 0)

            with patch.dict(
                os.environ, {"GITHUB_RUN_ID": "run-shallow", "GITHUB_RUN_ATTEMPT": "1"}
            ):
                mutated_report = preflight.run_plan(
                    loaded,
                    shallow_repo,
                    early_items[:2],
                    Path(directory) / "shallow-mutated",
                    runner=mutating_runner,
                    capability_probe=lambda *a, **kw: {"python3"},
                    input_probe=preflight.make_clean_checkout_probe(shallow_repo, loaded),
                    platform="linux",
                )
            self.assertEqual(mutated_report["status"], "invalidated")
            self.assertTrue(
                all(row["status"] == "invalidated" for row in mutated_report["results"])
            )
            self.assertNotEqual(
                preflight.make_clean_checkout_probe(shallow_repo, loaded)(),
                loaded["source"]["inputHash"],
            )

    def test_narrow_path_gating_for_audit_and_host_protocol(self):
        # 纯前端和纯 Rust 引擎改动不触发 audit 与 host-protocol。
        for path in ("clients/gui/renderer/src/App.tsx", "core/engine/src/lib.rs"):
            with self.subTest(non_trigger=path):
                imp = scope.impact([path])
                self.assertFalse(imp["audit"])
                self.assertFalse(imp["host_protocol"])
                plan, _ = self.gate_fixture((path,), workflow="verify")
                groups = {item["group"] for item in plan["items"]}
                self.assertNotIn("audit", groups)
                self.assertNotIn("host-protocol", groups)

        # manifest / lockfile / 审计脚本与工作流触发 audit。
        for path in (
            "Cargo.toml",
            "Cargo.lock",
            "core/host/Cargo.toml",
            "package.json",
            "package-lock.json",
            "clients/gui/pnpm-lock.yaml",
            "uv.lock",
            "pyproject.toml",
            "scripts/dependency-audit.py",
            ".github/workflows/dependency-audit.yml",
        ):
            with self.subTest(audit_trigger=path):
                self.assertTrue(scope.impact([path])["audit"])
                plan, _ = self.gate_fixture((path,), workflow="verify")
                self.assertIn("dependency-audit", {item["id"] for item in plan["items"]})

        # host-protocol 覆盖生成脚本的全部输入/产物、desktop-build 依赖（含 browser-automation / browser-data）与未知路径。
        gen = load("generate-host-protocol")
        host_protocol_triggers = [
            str(gen.SCHEMA),
            "schemas/areal-core-v1.json",
            *(str(output) for output in gen.OUTPUTS),
            "core/host-protocol/Cargo.toml",
            "clients/gui/packages/client/generated/host-protocol.d.ts",
            "packages/browser-automation/src/index.ts",
            "clients/gui/packages/browser-data/src/index.ts",
            "clients/gui/scripts/check-desktop-ipc-freeze.cjs",
            "clients/gui/scripts/space-bootstrap.test.cjs",
            "clients/cli/src/host.rs",
            "core/host/src/lib.rs",
            "services/workbench/src/index.ts",
            "clients/gui/app/src/main.ts",
            "clients/gui/vite.config.mts",
            "Makefile",
            "unmapped/new-surface.ts",
        ]
        for path in host_protocol_triggers:
            with self.subTest(host_protocol_trigger=path):
                self.assertTrue(scope.impact([path])["host_protocol"])
                plan, _ = self.gate_fixture((path,), workflow="verify")
                ids = {item["id"] for item in plan["items"]}
                self.assertIn("host-protocol", ids)
                self.assertIn("desktop-ipc-freeze", ids)

    def test_portable_consumers_preserve_verified_ui_without_task_cache(self):
        plan, _ = self.gate_fixture(("clients/gui/renderer/src/App.tsx",))
        suites = {
            "portable:design-build": "design:build",
            "gui-design-contracts": "verify:design",
            "gui-types": "typecheck",
            "gui-public": "verify:ci",
        }
        names = [
            "gui-check",
            "gui-design-contracts",
            "gui-types",
            "gui-public",
            "gui-regressions",
            "portable:design-build",
        ]
        consumers = [item for item in plan["items"] if item["id"] in names]
        self.assertEqual([item["id"] for item in consumers], names)
        scripts = json.loads((ROOT / "clients/gui/package.json").read_text())["scripts"]
        for item in consumers:
            self.assertEqual(item["dependsOn"], ["portable:desktop", "portable:ui"])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for package in ("ui-web", "harness-ui", "ui-contracts", "ui-tokens"):
                path = (
                    root
                    / ("packages" if package == "ui-tokens" else "clients/gui/packages")
                    / package
                    / "dist/index.js"
                )
                path.parent.mkdir(parents=True)
                path.write_text("producer")
            design_out = root / "clients/gui/dist/design-system/design-system.html"
            design_out.parent.mkdir(parents=True)
            design_out.write_text("<html></html>")
            ui = preflight.artifacts({"id": "portable:ui"}, root)
            build = {
                "identity": preflight.verification_evidence.current_identity(plan),
                "results": [
                    {"id": "portable:desktop", "status": "passed"},
                    {"id": "portable:ui", "status": "passed", "artifacts": ui},
                ],
            }

            def run(command, **kwargs):
                # 本地脚本默认构建依赖。模拟无缓存时重建产生不同字节。
                if command[3:] in (["run", script] for script in suites.values()) or command[
                    3:
                ] in ([script] for script in suites.values()):
                    (root / next(iter(ui))).write_text("rebuilt")
                return subprocess.CompletedProcess(command, 0)

            report = preflight.run_plan(
                plan,
                root,
                consumers,
                root / "checks",
                runner=run,
                dependencies=[build],
                input_probe=lambda: plan["source"]["inputHash"],
                platform="linux",
            )
            self.assertEqual(report["status"], "passed", report["results"])
            self.assertEqual(preflight.artifacts({"id": "portable:ui"}, root), ui)
            for item in consumers:
                if item["id"] in suites:
                    local = scripts[suites[item["id"]]].split()
                    self.assertEqual(
                        item["command"][3:],
                        ["exec", *local[:2], "--ignore-depends-on", *local[2:]],
                    )

    def test_gui_unit_split_renderer_boundary_and_exact_once_regressions_coverage(self):
        plan, reports = self.gate_fixture(("clients/gui/renderer/src/App.tsx",))
        items = {item["id"]: item for item in plan["items"]}
        self.assertIn("gui-unit", items)
        self.assertEqual(items["gui-unit"]["group"], "gui-unit")
        self.assertEqual(
            items["gui-unit"]["command"], ["pnpm", "--dir", "clients/gui", "run", "test:unit"]
        )
        self.assertEqual(items["gui-unit"]["dependsOn"], ["portable:desktop", "portable:ui"])
        self.assertEqual(scope.CI_PLATFORMS["gui-unit"], "linux")

        portable = items["gui-portable"]
        self.assertIn("--concurrency=4", portable["command"])
        for platform in ("darwin", "linux"):
            self.assertNotIn("test:unit", portable["expectedTests"][platform])
            self.assertNotIn("test:regressions", portable["expectedTests"][platform])
        self.assertEqual(
            sum(item["command"][-1] == "test:regressions" for item in plan["items"]), 1
        )
        self.assertEqual(sum(item["command"][-1] == "test:unit" for item in plan["items"]), 1)

        boundary = items["gui-renderer-boundary"]
        self.assertEqual(boundary["group"], "gui-portable")
        self.assertEqual(boundary["phase"], "commit")
        boundary_cmd = " ".join(boundary["command"])
        self.assertIn("oxlint-plugin-areal/rules.test.ts", boundary_cmd)
        self.assertIn(
            'oxlint.renderer-boundary.json renderer packages/client packages/remote packages/remote-client packages/ui-web packages/harness-ui packages/ui-contracts "$PWD/packages/ui-tokens"',
            boundary_cmd,
        )
        self.assertEqual(
            gate.validate(plan, reports, scope.WORKFLOW_GROUPS["gui"], ("run", "2")), []
        )

    def test_workflows_enforce_canonical_plan_pins_pnpm_action_and_main_only_vite_cache(self):
        for name in ("gui.yml", "ci.yml", "dependency-audit.yml", "gui-daily-soak.yml"):
            text = (ROOT / ".github/workflows" / name).read_text()
            with self.subTest(workflow=name):
                self.assertNotIn("npm install --global pnpm@11.7.0", text)
                for match in re.finditer(r"uses:\s*(\S+)", text):
                    ref = match.group(1)
                    if ref.startswith("./"):
                        continue
                    self.assertRegex(
                        ref,
                        r"^[^@]+@[0-9a-f]{40}$",
                        f"{name}: unpinned action {ref}",
                    )
        for name in ("gui.yml", "ci.yml"):
            text = (ROOT / ".github/workflows" / name).read_text()
            self.assertIn("name: ci-plan-${{ github.run_id }}", text)
            for line in text.splitlines():
                if "scripts/ci-preflight.py" in line:
                    self.assertIn("--plan-file target/ci/plan.json", line)
                    self.assertIn("--expected-plan-hash", line)
        gui_text = (ROOT / ".github/workflows/gui.yml").read_text()
        linux_build = gui_text.split("  gui-linux-build:\n", 1)[1].split("  gui-portable:\n", 1)[0]
        self.assertIn("actions/cache/restore@", linux_build)
        self.assertIn("actions/cache/save@", linux_build)
        self.assertIn("github.ref == 'refs/heads/main'", linux_build)
        audit_text = (ROOT / ".github/workflows/dependency-audit.yml").read_text()
        self.assertIn(
            "fetch-depth: 1",
            audit_text,
        )

    def test_portable_artifact_finalization_and_post_finalization_ipc_tamper_rejected(self):
        import hashlib
        import io
        import tarfile

        with tempfile.TemporaryDirectory() as directory:
            producer_root = Path(directory) / "producer"
            consumer_root = Path(directory) / "consumer"
            producer_root.mkdir()
            consumer_root.mkdir()

            sample_files = {
                "clients/gui/renderer/dist/index.html": "<html>renderer</html>\n",
                "clients/gui/renderer/dist/bundle-analysis.json": '{"total":1}\n',
                "clients/gui/renderer/dist/assets/main.js": "console.log('renderer');\n",
                "clients/gui/renderer/dist/assets/main.css": "body{}\n",
                "clients/gui/dist/design-system/design-system.html": "<html>ds</html>\n",
                "clients/gui/dist/design-system/assets/ds.js": "console.log('ds');\n",
                "clients/gui/dist/design-system/assets/ds.css": ".ds{}\n",
                "clients/gui/packages/ui-web/dist/index.js": "export const ui = 1;\n",
                "clients/gui/packages/harness-ui/dist/index.js": "export const ui = 1;\n",
                "clients/gui/packages/ui-contracts/dist/index.js": "export const ui = 1;\n",
                "packages/ui-tokens/dist/index.js": "export const ui = 1;\n",
                "clients/gui/packages/client/dist/node/host-client.cjs": "module.exports = {};\n",
                "clients/gui/packages/workbench/dist/desktop-contract.js": "export const w = 1;\n",
                "packages/browser-automation/dist/index.cjs": "module.exports = {};\n",
                "clients/gui/packages/browser-data/dist/index.cjs": "module.exports = {};\n",
                "clients/gui/app/src/core/snapshots/build/DesktopSnapShots.cjs": "module.exports = {};\n",
                "clients/gui/app/src/ipc/generated/host-ticket.cjs": "module.exports = { ticket: 'clean' };\n",
                "clients/gui/app/src/core/generated/native-host-transport.cjs": "module.exports = {};\n",
            }
            for rel, content in sample_files.items():
                path = producer_root / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf-8")

            report_path = producer_root / "target/ci/checks/gui-linux-build/report.json"
            report_path.parent.mkdir(parents=True, exist_ok=True)
            build_report = {
                "schemaVersion": 1,
                "kind": "verification-report",
                "identity": {
                    "planHash": "plan-hash-1",
                    "sourceRevision": "rev-1",
                },
                "status": "passed",
                "results": [
                    {
                        "id": "portable:desktop",
                        "status": "passed",
                        "artifacts": preflight.artifacts({"id": "portable:desktop"}, producer_root),
                    },
                    {
                        "id": "portable:ui",
                        "status": "passed",
                        "artifacts": preflight.artifacts({"id": "portable:ui"}, producer_root),
                    },
                    {
                        "id": "portable:renderer",
                        "status": "passed",
                        "artifacts": preflight.artifacts(
                            {"id": "portable:renderer"}, producer_root
                        ),
                    },
                    {"id": "portable:bundle", "status": "passed", "artifacts": {}},
                    {
                        "id": "portable:design-build",
                        "status": "passed",
                        "artifacts": preflight.artifacts(
                            {"id": "portable:design-build"}, producer_root
                        ),
                    },
                ],
            }
            report_path.write_text(json.dumps(build_report, indent=2) + "\n", encoding="utf-8")

            archive_out = producer_root / "target/ci/gui/gui-browser-inputs.tar.gz"
            manifest_out = producer_root / "target/ci/gui/portable-inputs-manifest.json"
            finalized = preflight.finalize_portable_inputs(
                producer_root,
                archive_out=archive_out,
                manifest_out=manifest_out,
                plan_hash="plan-hash-1",
                source_revision="rev-1",
                ci_run_id="9001",
            )
            manifest = finalized["manifest"]
            self.assertEqual(manifest["schemaVersion"], 1)
            self.assertEqual(manifest["planHash"], "plan-hash-1")
            self.assertEqual(manifest["sourceRevision"], "rev-1")
            self.assertEqual(manifest["ciRunId"], "9001")
            self.assertEqual(manifest["archiveSha256"], preflight.digest(archive_out))
            for rel in sample_files:
                self.assertIn(rel, manifest["members"])
            self.assertIn("target/ci/checks/gui-linux-build/report.json", manifest["members"])

            # 1. 干净消费端校验与解包通过
            verified = preflight.verify_portable_inputs(
                consumer_root,
                archive_path=archive_out,
                manifest_path=manifest_out,
                expected_manifest_sha256=finalized["manifestSha256"],
                expected_plan_hash="plan-hash-1",
                expected_source_revision="rev-1",
                expected_ci_run_id="9001",
            )
            self.assertTrue(verified["passed"])
            self.assertEqual(
                (consumer_root / "clients/gui/app/src/ipc/generated/host-ticket.cjs").read_text(),
                "module.exports = { ticket: 'clean' };\n",
            )

            # 2. 封包后篡改 IPC 生成文件（仅替换归档内容）：解包前即被 archiveSha256 拒绝
            tampered_archive = Path(directory) / "gui-browser-inputs.tar.gz"
            with (
                tarfile.open(archive_out, "r:gz") as src_tar,
                tarfile.open(tampered_archive, "w:gz") as dst_tar,
            ):
                for member in src_tar.getmembers():
                    if member.name == "clients/gui/app/src/ipc/generated/host-ticket.cjs":
                        payload = b"module.exports = { ticket: 'tampered' };\n"
                        info = copy.copy(member)
                        info.size = len(payload)
                        dst_tar.addfile(info, io.BytesIO(payload))
                    else:
                        extracted = src_tar.extractfile(member)
                        dst_tar.addfile(member, extracted)
            with self.assertRaisesRegex(ValueError, "archive SHA-256 mismatch"):
                preflight.verify_portable_inputs(
                    consumer_root,
                    archive_path=tampered_archive,
                    manifest_path=manifest_out,
                    expected_manifest_sha256=finalized["manifestSha256"],
                    expected_plan_hash="plan-hash-1",
                    expected_source_revision="rev-1",
                    expected_ci_run_id="9001",
                )

            # 3. 封包后同时篡改 IPC 生成文件与 manifest 内容：被 producer 输出的 expected_manifest_sha256 拒绝
            tampered_manifest_path = Path(directory) / "portable-inputs-manifest.json"
            tampered_manifest = copy.deepcopy(manifest)
            tampered_manifest["archiveSha256"] = preflight.digest(tampered_archive)
            tampered_manifest["members"]["clients/gui/app/src/ipc/generated/host-ticket.cjs"][
                "sha256"
            ] = hashlib.sha256(b"module.exports = { ticket: 'tampered' };\n").hexdigest()
            tampered_manifest_path.write_text(json.dumps(tampered_manifest, indent=2) + "\n")
            with self.assertRaisesRegex(ValueError, "portable manifest SHA-256 mismatch"):
                preflight.verify_portable_inputs(
                    consumer_root,
                    archive_path=tampered_archive,
                    manifest_path=tampered_manifest_path,
                    expected_manifest_sha256=finalized["manifestSha256"],
                    expected_plan_hash="plan-hash-1",
                    expected_source_revision="rev-1",
                    expected_ci_run_id="9001",
                )

            # 4. 解包后磁盘上 IPC 生成文件被原地篡改：被成员 SHA-256 核验拒绝
            (consumer_root / "clients/gui/app/src/ipc/generated/host-ticket.cjs").write_text(
                "module.exports = { ticket: 'post-extract-tamper' };\n", encoding="utf-8"
            )
            with self.assertRaisesRegex(ValueError, "extracted portable member SHA-256 mismatch"):
                preflight.verify_portable_inputs(
                    consumer_root,
                    archive_path=archive_out,
                    manifest_path=manifest_out,
                    expected_manifest_sha256=finalized["manifestSha256"],
                    expected_plan_hash="plan-hash-1",
                    expected_source_revision="rev-1",
                    expected_ci_run_id="9001",
                    extract=False,
                )

            # 5. 写入项完成后、封包前 IPC 生成文件被篡改：finalizer 直接拒绝封包
            (producer_root / "clients/gui/app/src/ipc/generated/host-ticket.cjs").write_text(
                "module.exports = { ticket: 'pre-finalize-tamper' };\n", encoding="utf-8"
            )
            with self.assertRaisesRegex(ValueError, "portable writer output changed"):
                preflight.finalize_portable_inputs(
                    producer_root,
                    archive_out=archive_out,
                    manifest_out=manifest_out,
                    plan_hash="plan-hash-1",
                    source_revision="rev-1",
                    ci_run_id="9001",
                )

    def test_web_core_shards_cover_all_seven_required_scripts_exact_once_and_isolate_items(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        plan, _ = self.gate_fixture(("core/host/src/client.rs",))
        shards = scope.web_core_shards(plan, manifest, buckets=3)["include"]
        self.assertEqual(
            [shard["shard"] for shard in shards], ["web-core-1", "web-core-2", "web-core-3"]
        )

        by_shard = {shard["shard"]: shard["items"].split(",") for shard in shards}
        self.assertEqual(
            by_shard["web-core-1"],
            ["smoke:test:model-selection-core", "smoke:test:connection-recovery"],
        )
        self.assertEqual(
            by_shard["web-core-2"],
            ["smoke:test:model-selection-defaults", "smoke:test:conversation-derivation"],
        )
        self.assertEqual(
            by_shard["web-core-3"],
            ["smoke:test:web-journeys", "smoke:test:queue", "smoke:test:ux-journeys"],
        )
        assigned = [item_id for items in by_shard.values() for item_id in items]
        self.assertEqual(len(assigned), len(set(assigned)))
        self.assertCountEqual(
            {item_id.removeprefix("smoke:") for item_id in assigned},
            scope.QUALIFIED_LINUX_WEB_CORE_SCRIPTS,
        )

        # 多项 gui-web-core 分片内验证：item 1 失败时仍保留独立证据并隔离执行 item 2
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "repo"
            root.mkdir()
            core_bin = root / "target/debug/areal"
            core_bin.parent.mkdir(parents=True)
            core_bin.write_text("#!/bin/sh\nexit 0\n")
            core_bin.chmod(0o755)
            out_dir = Path(directory) / "out"
            shared_tmp = Path(directory) / "runner-tmp"
            shared_tmp.mkdir()

            synthetic_plan = {
                "schemaVersion": 1,
                "source": {
                    "baseRevision": "base",
                    "sourceRevision": "rev",
                    "headRevision": "rev",
                    "inputHash": "input-1",
                },
                "selectionMode": "diff",
                "comparisonBase": "base",
                "paths": ["core/host/src/client.rs"],
                "fallbackPaths": [],
                "affectedJourneys": [],
                "journeyAuthorities": {},
                "journeyChecks": {},
                "journeyEvidence": {},
                "items": [
                    {
                        "id": "smoke:test:model-selection-core",
                        "command": ["fake-item-1"],
                        "group": "gui-web-core",
                        "dependsOn": [],
                        "requires": [],
                        "phase": "full",
                        "platforms": ["linux"],
                        "reasons": ["core/host/src/client.rs"],
                    },
                    {
                        "id": "smoke:test:connection-recovery",
                        "command": ["fake-item-2"],
                        "group": "gui-web-core",
                        "dependsOn": [],
                        "requires": [],
                        "phase": "full",
                        "platforms": ["linux"],
                        "reasons": ["core/host/src/client.rs"],
                    },
                ],
            }
            synthetic_plan["planHash"] = scope.canonical_plan_hash(synthetic_plan)

            seen_envs = {}

            def fake_runner(command, cwd, env):
                if len(command) >= 3 and str(command[1]).endswith("scripts/verification.py"):
                    return subprocess.CompletedProcess(command, 0)
                key = command[0]
                seen_envs[key] = {
                    k: env.get(k)
                    for k in (
                        "TMPDIR",
                        "AREAL_CORE_HOME",
                        "AREAL_HARNESS_SERVICE_HOME",
                        "AREAL_HARNESS_HOME",
                        "AREAL_GUI_USER_DATA",
                    )
                }
                scratch = root / ".scratch/gui-evidence"
                scratch.mkdir(parents=True, exist_ok=True)
                if key == "fake-item-1":
                    (scratch / "item1-failure.log").write_text("item1 failed evidence\n")
                    return subprocess.CompletedProcess(command, 1)
                (scratch / "item2-success.log").write_text("item2 passed evidence\n")
                return subprocess.CompletedProcess(command, 0)

            with patch.dict(
                os.environ,
                {"TMPDIR": str(shared_tmp), "AREAL_CORE_BIN": str(core_bin)},
                clear=False,
            ):
                report = preflight.run_plan(
                    synthetic_plan,
                    root,
                    synthetic_plan["items"],
                    out_dir,
                    runner=fake_runner,
                    capability_probe=lambda *_: set(),
                    input_probe=lambda: "input-1",
                    platform="linux",
                )

            self.assertEqual(report["status"], "failed")
            by_id = {row["id"]: row for row in report["results"]}
            self.assertEqual(by_id["smoke:test:model-selection-core"]["status"], "failed")
            self.assertEqual(by_id["smoke:test:connection-recovery"]["status"], "passed")
            # 两项使用互不重叠的独立 TMPDIR 与 Host/Service 主目录
            for var in (
                "TMPDIR",
                "AREAL_CORE_HOME",
                "AREAL_HARNESS_SERVICE_HOME",
                "AREAL_HARNESS_HOME",
                "AREAL_GUI_USER_DATA",
            ):
                self.assertNotEqual(seen_envs["fake-item-1"][var], seen_envs["fake-item-2"][var])
            # item 1 失败后的证据在 item 2 运行后仍完整保存在专属证据目录
            item1_evidence = (
                out_dir
                / "evidence"
                / "smoke_test_model-selection-core"
                / "gui-evidence"
                / "item1-failure.log"
            )
            self.assertTrue(item1_evidence.is_file())
            self.assertIn("item1 failed evidence", item1_evidence.read_text())

    def test_thin_macos_producer_universal_manifest_verification_and_main_only_retention(self):
        gui_text = (ROOT / ".github/workflows/gui.yml").read_text()

        # 1. 不再存在旧的 macos-gui-smoke-inputs / portable-source.sha / linux-source.sha 校验路径
        self.assertNotIn("macos-gui-smoke-inputs-", gui_text)
        self.assertNotIn("portable-source.sha", gui_text)
        self.assertNotIn("linux-source.sha", gui_text)

        # 2. 薄 macOS Core 生产者不含任何 JS/Node/pnpm/Vite 构建步骤，Core 缓存仅精确键恢复、仅 main 保存
        gui_job = gui_text.split("  gui:\n", 1)[1].split("  core-contracts:\n", 1)[0]
        self.assertNotIn("pnpm/action-setup@", gui_job)
        self.assertNotIn("actions/setup-node@", gui_job)
        self.assertNotIn("gui-store-", gui_job)
        self.assertNotIn("vp build", gui_job)
        self.assertNotIn("Swatinem/rust-cache@", gui_job)
        self.assertIn("core-cache.py key --target-os macOS --target-arch ARM64", gui_job)
        self.assertIn("actions/cache/restore@", gui_job)
        mac_core_restore = gui_job.split("id: core-cache-restore\n", 1)[1].split(
            "      - name:", 1
        )[0]
        self.assertNotIn("restore-keys:", mac_core_restore)
        self.assertIn("macos-core-build-${{ github.run_id }}", gui_job)
        self.assertIn("macos-core-manifest.json", gui_job)
        self.assertIn("macos_core_manifest_sha256:", gui_job)
        self.assertIn("actions/cache/save@", gui_job)
        self.assertIn("github.ref == 'refs/heads/main'", gui_job)

        # 3. PR-3 后 gui.yml 的 Linux Core 作业切换为只读恢复（无 actions/cache/save），
        # 唯一 Linux core-prebuilt-v2 发布权已原子移交 ci.yml 的 linux-rust-build。
        linux_core_build = gui_text.split("  gui-linux-core-build:\n", 1)[1].split(
            "  # 已在 main 分支通过", 1
        )[0]
        self.assertIn("core-cache.py key --target-os Linux --target-arch X64", linux_core_build)
        self.assertIn("actions/cache/restore@", linux_core_build)
        linux_core_restore = linux_core_build.split("id: core-cache-restore\n", 1)[1].split(
            "      - name:", 1
        )[0]
        self.assertNotIn("restore-keys:", linux_core_restore)
        self.assertNotIn("actions/cache/save@", linux_core_build)
        self.assertNotIn("Swatinem/rust-cache@", linux_core_build)
        self.assertIn("linux_core_manifest_sha256:", linux_core_build)

        # 4. 所有下载 linux-gui-browser-inputs 的消费作业必须校验 portable_manifest_sha256
        job_blocks = {}
        matches = list(re.finditer(r"^  ([a-z0-9-]+):\n", gui_text, re.MULTILINE))
        for idx, match in enumerate(matches):
            start = match.end()
            end = matches[idx + 1].start() if idx + 1 < len(matches) else len(gui_text)
            job_blocks[match.group(1)] = gui_text[start:end]

        expected_portable_consumers = {
            "gui-portable",
            "gui-unit",
            "gui-browser",
            "gui-web-core",
            "gui-web-core-shadow",
            "linux-core-contracts",
            "relay-contracts",
            "smoke",
            "macos-baseline",
        }
        actual_portable_consumers = {
            name
            for name, block in job_blocks.items()
            if name != "gui-linux-build"
            and "name: linux-gui-browser-inputs-${{ github.run_id }}" in block
        }
        self.assertEqual(actual_portable_consumers, expected_portable_consumers)
        for name in sorted(expected_portable_consumers):
            with self.subTest(portable_consumer=name):
                block = job_blocks[name]
                self.assertIn("--verify-portable-inputs", block)
                self.assertIn(
                    '--expected-manifest-sha256 "${{ needs.gui-linux-build.outputs.portable_manifest_sha256 }}"',
                    block,
                )

        # 5. 所有 Darwin 消费者必须同时校验 portable 与 macOS Core 清单
        for name in ("smoke", "macos-baseline"):
            with self.subTest(darwin_consumer=name):
                block = job_blocks[name]
                self.assertIn("name: macos-core-build-${{ github.run_id }}", block)
                self.assertIn(
                    "core-cache.py verify-artifact --target-os macOS --target-arch ARM64", block
                )
                self.assertIn(
                    '--expected-manifest-sha256 "${{ needs.gui.outputs.macos_core_manifest_sha256 }}"',
                    block,
                )

        # 6. gate 在 refs/heads/main 保存缓存后执行串行配额裁剪
        gate_block = job_blocks["gate"]
        self.assertIn(
            "python3 scripts/ci-rust-tools.py prune-caches --max-bytes 8000000000", gate_block
        )
        self.assertIn("github.ref == 'refs/heads/main'", gate_block)

    def test_pr3_rust_verify_consolidation_sccache_mold_nextest_and_single_publisher(self):
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text()
        gui_text = (ROOT / ".github/workflows/gui.yml").read_text()
        release_text = (ROOT / ".github/workflows/release.yml").read_text()

        # 1. 工作流统一使用固定版本工具，只有 main 保存受管缓存。
        self.assertNotIn("Swatinem/rust-cache@", ci_text)
        self.assertNotIn("Swatinem/rust-cache@", gui_text)
        self.assertNotIn("Swatinem/rust-cache@", release_text)
        # ci.yml 的 host (Linux static and lint) 改用 clippy-target-v1 缓存，其余 3 个 Linux Rust 编译作业与 gui.yml 的 2 个 Linux 作业统一使用 2300M sccache，macOS 诊断作业统一使用 1200M sccache。
        for workflow, linux_count in ((ci_text, 3), (gui_text, 2)):
            self.assertEqual(workflow.count("SCCACHE_CACHE_SIZE=2300M"), linux_count)
            self.assertEqual(workflow.count("SCCACHE_CACHE_SIZE=1200M"), 1)
            self.assertIn("prune-caches --max-bytes 8000000000 --include-closed-prs", workflow)
            self.assertIn("pull-requests: read", workflow)
        soak_text = (ROOT / ".github/workflows/gui-daily-soak.yml").read_text()
        self.assertIn("size=1200M", soak_text)
        self.assertIn("size=2300M", soak_text)

        # 2. 不得在仓库 .cargo/config.toml 写死 mold；mold 仅限 CI Linux 作业配置
        self.assertFalse((ROOT / ".cargo/config.toml").exists())
        self.assertFalse((ROOT / ".cargo/config").exists())

        # 3. 切分 ci.yml 作业块核验单发布者、零编译下游与门禁裁剪
        job_blocks = {}
        matches = list(re.finditer(r"^  ([a-z0-9-]+):\n", ci_text, re.MULTILINE))
        for idx, match in enumerate(matches):
            start = match.end()
            end = matches[idx + 1].start() if idx + 1 < len(matches) else len(ci_text)
            job_blocks[match.group(1)] = ci_text[start:end]

        producer = job_blocks["linux-rust-build"]
        self.assertIn("python3 scripts/ci-rust-tools.py verify-linux-mold", producer)
        self.assertIn("SCCACHE_DIR=$RUNNER_TEMP/sccache", producer)
        self.assertIn("SCCACHE_CACHE_SIZE=2300M", producer)
        self.assertIn("CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=clang", producer)
        self.assertIn(
            "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS=-C link-arg=-fuse-ld=mold", producer
        )
        self.assertIn("compression-level: 0", producer)
        self.assertIn("actions/cache/save@", producer)
        self.assertIn("sccache --show-stats", producer)
        # 精确键恢复 core-prebuilt-v2 禁止 restore-keys
        core_restore = producer.split("id: core-cache-restore\n", 1)[1].split("      - ", 1)[0]
        self.assertNotIn("restore-keys:", core_restore)

        # 并行 nextest 归档与默认特性原生测试生产者（唯一 Linux sccache 发布者，按计划裁剪 -p 或保底 --workspace 并行校验分片）
        nextest_producer = job_blocks["linux-nextest-build"]
        self.assertIn("python3 scripts/ci-rust-tools.py build-nextest-archives", nextest_producer)
        self.assertIn("stage-native-tests", nextest_producer)
        self.assertIn("--group-set default", nextest_producer)
        self.assertIn("--workspace-reuse", nextest_producer)
        self.assertIn("name: linux-native-default-tests-${{ github.run_id }}", nextest_producer)
        self.assertIn("name: linux-nextest-engine-${{ github.run_id }}", nextest_producer)
        self.assertIn("name: linux-nextest-host-${{ github.run_id }}", nextest_producer)
        self.assertIn("name: linux-nextest-runtime-${{ github.run_id }}", nextest_producer)
        self.assertIn("nextest_need_engine", nextest_producer)
        self.assertIn("nextest_need_host", nextest_producer)
        self.assertIn("nextest_need_runtime", nextest_producer)
        self.assertIn("compression-level: 0", nextest_producer)
        self.assertIn("actions/cache/save@", nextest_producer)
        self.assertIn("sccache --show-stats", nextest_producer)
        self.assertIn(
            "Warm feature-gated schema and native-tests sccache entries on main", nextest_producer
        )

        # 同一检出在归档和分片校验后直接运行文档测试，报告仍须独立上传。
        self.assertIn(
            "verify_doc_tests: ${{ steps.plan.outputs.verify_doc_tests }}", job_blocks["plan"]
        )
        self.assertIn(
            "nextest_build_mode: ${{ steps.plan.outputs.nextest_build_mode }}", job_blocks["plan"]
        )
        self.assertIn(
            "needs.plan.outputs.verify_tests == 'true' || needs.plan.outputs.verify_doc_tests == 'true'",
            nextest_producer,
        )
        docs = "--groups verify-doc-tests --item rust-doc-tests"
        self.assertEqual(ci_text.count(docs), 1)
        self.assertLess(
            nextest_producer.index("build-nextest-archives"), nextest_producer.index(docs)
        )
        self.assertLess(nextest_producer.index("stage-native-tests"), nextest_producer.index(docs))
        self.assertNotIn("CARGO_TARGET_DIR", nextest_producer)
        self.assertIn("--expected-plan-hash", nextest_producer)
        self.assertIn(
            "name: ci-checks-${{ github.run_id }}-${{ github.run_attempt }}-linux-nextest-build",
            nextest_producer,
        )
        self.assertIn("if-no-files-found: error", nextest_producer.split(docs)[1])

        # host (Linux static and lint) 不再恢复 0% 命中的 sccache，改用主干裁剪写入的 clippy-target-v1 缓存。
        host_job = job_blocks["host"]
        self.assertNotIn("sccache", host_job)
        self.assertIn("clippy-target-v1-", host_job)
        self.assertIn("prune-clippy-target --target-dir target/debug", host_job)
        self.assertIn("actions/cache/restore@", host_job)
        self.assertIn("actions/cache/save@", host_job)
        self.assertIn("github.ref == 'refs/heads/main'", host_job)

        # 并行次级生产者仅负责预编译 schema 与特性门控原生/容器测试封包（只读 sccache）
        native_schema_producer = job_blocks["linux-native-schema-build"]
        self.assertIn("AREAL_SCHEMA_BIN_DIR=", native_schema_producer)
        self.assertIn("--groups verify-native-schema", native_schema_producer)
        self.assertIn("stage-native-tests", native_schema_producer)
        self.assertIn("--group-set feature-gated", native_schema_producer)
        self.assertNotIn("actions/cache/save@", native_schema_producer)

        # 下游零编译消费者
        rust_tests = job_blocks["rust-tests"]
        self.assertIn("name: linux-nextest-${{ matrix.archive }}-${{ github.run_id }}", rust_tests)
        self.assertIn("matrix.fault_matrix == 'host' && matrix.archive != 'host'", rust_tests)
        self.assertIn('echo "$HOST_SHA  target/ci/host-tests.tar.zst" | sha256sum -c -', rust_tests)
        self.assertIn("core-cache.py verify-artifact", rust_tests)
        self.assertIn("sha256sum -c -", rust_tests)
        self.assertNotIn("sccache", rust_tests)

        integration_extended = job_blocks["linux-integration-extended"]
        self.assertIn("needs: [plan, linux-rust-build]", integration_extended)
        self.assertIn("--item linux-integration:extended", integration_extended)
        self.assertNotIn("sccache", integration_extended)

        integration = job_blocks["linux-integration"]
        self.assertIn(
            "needs: [plan, linux-rust-build, linux-nextest-build, linux-native-schema-build]",
            integration,
        )
        self.assertIn("name: linux-native-tests-${{ github.run_id }}", integration)
        self.assertIn("name: linux-native-default-tests-${{ github.run_id }}", integration)
        self.assertIn("verify-native-tests", integration)
        self.assertIn("--group-set feature-gated", integration)
        self.assertIn("--default-archive target/ci/linux-native-default-tests.tar.gz", integration)
        self.assertIn(
            "AREAL_WORKGROUP_TEST_BIN: ${{ github.workspace }}/target/debug/deps/workgroup",
            integration,
        )
        self.assertIn(
            "AREAL_PREBUILT_NATIVE_TESTS_DIR: ${{ github.workspace }}/target/debug/deps",
            integration,
        )
        self.assertNotIn("sccache", integration)

        container = job_blocks["container"]
        self.assertIn("name: linux-native-tests-${{ github.run_id }}", container)
        self.assertIn("name: linux-native-default-tests-${{ github.run_id }}", container)
        self.assertIn("--group-set feature-gated", container)
        self.assertIn("--default-archive target/ci/linux-native-default-tests.tar.gz", container)
        self.assertIn("--prebuilt-tests-dir target/ci/native-tests", container)
        self.assertIn("--manifest target/ci/native-tests/container-manifest.json", container)
        self.assertNotIn("sccache", container)

        # macOS native 保持原生 Apple 链接器与严格 codesign 校验
        native_macos = job_blocks["native-macos"]
        self.assertIn("SCCACHE_CACHE_SIZE=1200M", native_macos)
        self.assertNotIn("fuse-ld=mold", native_macos)
        self.assertIn("/usr/bin/codesign --verify --strict", native_macos)
        self.assertIn("sccache --show-stats", native_macos)

        # ci.yml 独立 prune-caches 作业在 refs/heads/main 等待 Verify 与 GUI 全部缓存保存完成后裁剪一次，避免双门禁并发竞争。
        prune_job = job_blocks["prune-caches"]
        self.assertIn(
            "python3 scripts/ci-rust-tools.py prune-caches --max-bytes 8000000000", prune_job
        )
        self.assertIn("needs.host.result == 'success'", prune_job)
        self.assertIn("needs.gui-linux-build.outputs.cache_saved == 'true'", prune_job)
        self.assertIn("github.ref == 'refs/heads/main'", prune_job)

        # 4. 文档测试保留独立回执，schema 与反例同组，rust-tests 为 7 片三归档 nextest。
        plan, _ = self.gate_fixture(workflow="verify", paths=("core/engine/src/lib.rs",))
        by_id = {item["id"]: item for item in plan["items"]}
        self.assertEqual(by_id["schema"]["group"], "verify-native-schema")
        self.assertEqual(by_id["schema-rejection"]["group"], "verify-native-schema")
        self.assertEqual(by_id["rust-doc-tests"]["group"], "verify-doc-tests")
        self.assertEqual(
            by_id["verify-core-build"]["command"][:3],
            ["python3", "scripts/core-cache.py", "restore-or-build"],
        )
        self.assertEqual(by_id["rust-tests:engine-1"]["command"][:3], ["cargo", "nextest", "run"])
        self.assertIn("target/ci/engine-tests.tar.zst", by_id["rust-tests:engine-1"]["command"])
        self.assertIn("--partition", by_id["rust-tests:engine-1"]["command"])
        self.assertIn("hash:1/4", by_id["rust-tests:engine-1"]["command"])
        self.assertIn("target/ci/host-tests.tar.zst", by_id["rust-tests:host-1"]["command"])
        self.assertEqual(by_id["rust-tests:host-1"]["command"][-2:], ["--partition", "hash:1/2"])
        self.assertIn("target/ci/host-tests.tar.zst", by_id["rust-tests:host-2"]["command"])
        self.assertEqual(by_id["rust-tests:host-2"]["command"][-2:], ["--partition", "hash:2/2"])
        self.assertIn("target/ci/runtime-tests.tar.zst", by_id["rust-tests:runtime"]["command"])

    def test_wave2b_host_shard_fault_matrix_routing_and_scoped_clippy_fail_closed(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())

        # 1. 全量计划（如 merge_group / main / 非受限改动）中 fault-matrix (host) 落在 runtime 分片，
        # host-1 / host-2 仅跑各自 1/2 nextest 分片，engine-1 保留 fault-matrix (engine)。
        full_plan = scope.build_plan(
            ["core/protocol/src/lib.rs"], {"baseRevision": "base"}, manifest, trusted_pr=False
        )
        full_matrix = {
            entry["shard"]: entry for entry in scope.rust_test_matrix(full_plan)["include"]
        }
        self.assertEqual(
            set(full_matrix),
            {"engine-1", "engine-2", "engine-3", "engine-4", "host-1", "host-2", "runtime"},
        )
        self.assertEqual(full_matrix["engine-1"]["fault_matrix"], "engine")
        self.assertEqual(full_matrix["runtime"]["fault_matrix"], "host")
        self.assertEqual(full_matrix["host-1"]["fault_matrix"], "")
        self.assertEqual(full_matrix["host-2"]["fault_matrix"], "")
        self.assertEqual(
            {i["id"]: i["command"] for i in full_plan["items"]}["rust-lint"], ["make", "lint"]
        )

        # 2. 窄范围同仓受信任 PR 仅改动 host/cli 侧 .rs：runtime 未被调度时 fault-matrix (host) 回落至 host-1，
        # 且 rust-lint 使用反向依赖闭包的定向 cargo clippy --all-targets -- -D warnings。
        host_pr = scope.build_plan(
            ["core/host/src/lib.rs"],
            {"baseRevision": "base"},
            manifest,
            trusted_pr=True,
            same_repo_pr=True,
        )
        host_matrix = {
            entry["shard"]: entry for entry in scope.rust_test_matrix(host_pr)["include"]
        }
        self.assertEqual(set(host_matrix), {"host-1", "host-2"})
        self.assertEqual(host_matrix["host-1"]["fault_matrix"], "host")
        self.assertEqual(host_matrix["host-2"]["fault_matrix"], "")
        host_lint = {i["id"]: i["command"] for i in host_pr["items"]}["rust-lint"]
        self.assertEqual(host_lint[:3], ["cargo", "clippy", "--locked"])
        self.assertEqual(host_lint[-4:], ["--all-targets", "--", "-D", "warnings"])
        lint_pkgs = {host_lint[idx + 1] for idx, tok in enumerate(host_lint[:-1]) if tok == "-p"}
        self.assertTrue({"areal-host", "areal-cli"} <= lint_pkgs)
        self.assertNotIn("areal-engine", lint_pkgs)

        # 未确认同仓 head 归属时，即使 trusted_pr=True 也必须 fail-closed 回退全量 make lint。
        unverified_head_pr = scope.build_plan(
            ["core/host/src/lib.rs"], {"baseRevision": "base"}, manifest, trusted_pr=True
        )
        self.assertEqual(
            {i["id"]: i["command"] for i in unverified_head_pr["items"]}["rust-lint"],
            ["make", "lint"],
        )

        # 3. 仅调度 runtime 分片（无 host-1/host-2）时不附加 fault-matrix (host)。
        rt_pr = scope.build_plan(
            ["runtime/fs-helper/src/lib.rs"],
            {"baseRevision": "base"},
            manifest,
            trusted_pr=True,
            same_repo_pr=True,
            rust_packages={"areal-runtime-fs"},
        )
        rt_matrix = {entry["shard"]: entry for entry in scope.rust_test_matrix(rt_pr)["include"]}
        self.assertEqual(set(rt_matrix), {"runtime"})
        self.assertEqual(rt_matrix["runtime"]["fault_matrix"], "")

        # 3b. Wave 2C: nextest_build_plan 对窄范围分片按 -p 仅选活跃归档，对全量/回退/主干保底 --workspace。
        rt_nextest = scope.nextest_build_plan(rt_pr)
        self.assertEqual(rt_nextest["mode"], "scoped")
        self.assertEqual(rt_nextest["archives"], ["runtime"])
        self.assertEqual(rt_nextest["packages"], ["areal-runtime-fs"])
        self.assertFalse(rt_nextest["needEngine"])
        self.assertFalse(rt_nextest["needHost"])
        self.assertTrue(rt_nextest["needRuntime"])

        cli_pr = scope.build_plan(
            ["clients/cli/src/main.rs"],
            {"baseRevision": "base"},
            manifest,
            trusted_pr=True,
            same_repo_pr=True,
            rust_packages={"areal-cli"},
        )
        cli_nextest = scope.nextest_build_plan(cli_pr)
        self.assertEqual(cli_nextest["mode"], "scoped")
        self.assertEqual(cli_nextest["archives"], ["host"])
        self.assertEqual(cli_nextest["selectedPackages"], ["areal-cli"])
        self.assertEqual(cli_nextest["packages"], ["areal-host", "areal-cli"])
        self.assertEqual(cli_nextest["faultMatrixPackages"], {"host": "areal-host"})
        self.assertFalse(cli_nextest["needEngine"])
        self.assertTrue(cli_nextest["needHost"])
        self.assertFalse(cli_nextest["needRuntime"])

        full_nextest = scope.nextest_build_plan(full_plan)
        self.assertEqual(full_nextest["mode"], "workspace")
        self.assertEqual(full_nextest["archives"], ["engine", "host", "runtime"])
        self.assertTrue(full_nextest["needEngine"])
        self.assertTrue(full_nextest["needHost"])
        self.assertTrue(full_nextest["needRuntime"])

        # 回退计划或非 diff 选择模式即使仅命中少量分片也必须 fail-closed 回落 --workspace。
        fallback_narrow = dict(rt_pr, selectionFallback="comparison unavailable")
        self.assertEqual(scope.nextest_build_plan(fallback_narrow)["mode"], "workspace")
        non_diff_narrow = dict(rt_pr, selectionMode="conservative-full")
        self.assertEqual(scope.nextest_build_plan(non_diff_narrow)["mode"], "workspace")

        # main-cache-warm 模式不执行 verify-tests 归档，mode=none（由主干预热步骤跑全工作区 cargo test --no-run）。
        main_warm = {
            **full_plan,
            "tiering": {"enabled": True, "tier": "main-cache-warm"},
            "items": [
                {
                    **item,
                    "executionTier": (
                        "pr-push"
                        if scope.is_main_cache_warm_item(item)
                        else "verified-by-merge-queue"
                    ),
                }
                for item in full_plan["items"]
            ],
        }
        self.assertEqual(scope.nextest_build_plan(main_warm)["mode"], "none")

        # 4. 任一非 .rs、Cargo/toolchain/clippy 配置或跨层改动必须 fail-closed 回退到全量 make lint。
        for extra in (
            "core/host/Cargo.toml",
            "Cargo.toml",
            "Cargo.lock",
            "clippy.toml",
            "rust-toolchain.toml",
            "core/host/assets/template.json",
            "scripts/check-docs.py",
        ):
            with self.subTest(extra=extra):
                fallback_plan = scope.build_plan(
                    ["core/host/src/lib.rs", extra],
                    {"baseRevision": "base"},
                    manifest,
                    trusted_pr=True,
                    same_repo_pr=True,
                )
                lint_cmd = {i["id"]: i["command"] for i in fallback_plan["items"]}["rust-lint"]
                self.assertEqual(lint_cmd, ["make", "lint"])

    def test_pr_scoped_clippy_requires_same_repository_head_and_fails_closed_for_forks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self._init_temp_repo(Path(directory) / "repo")
            shutil.copy2(ROOT / "Cargo.toml", root / "Cargo.toml")
            workspace_members = tomllib.loads((ROOT / "Cargo.toml").read_text(encoding="utf-8"))[
                "workspace"
            ]["members"]
            for pattern in workspace_members:
                directories = (
                    ROOT.glob(pattern) if any(c in pattern for c in "*?[") else [ROOT / pattern]
                )
                for member_dir in directories:
                    manifest_src = member_dir / "Cargo.toml"
                    if not manifest_src.is_file():
                        continue
                    rel = member_dir.relative_to(ROOT)
                    (root / rel).mkdir(parents=True, exist_ok=True)
                    shutil.copy2(manifest_src, root / rel / "Cargo.toml")
            (root / "clients/cli/src").mkdir(parents=True, exist_ok=True)
            (root / "clients/cli/src/models.rs").write_text("pub struct M;\n", encoding="utf-8")
            scope.git(root, "add", ".")
            scope.git(root, "commit", "-qm", "workspace crates")
            base = scope.git(root, "rev-parse", "HEAD").decode().strip()

            scope.git(root, "checkout", "-qb", "topic")
            (root / "clients/cli/src/models.rs").write_text(
                "pub struct M { pub v: u32 }\n", encoding="utf-8"
            )
            scope.git(root, "add", "clients/cli/src/models.rs")
            scope.git(root, "commit", "-qm", "touch cli models")
            head = scope.git(root, "rev-parse", "HEAD").decode().strip()

            scope.git(root, "checkout", "-q", "main")
            scope.git(root, "merge", "--no-ff", "-qm", "pr merge", head)
            merge = scope.git(root, "rev-parse", "HEAD").decode().strip()

            event = Path(directory) / "event.json"
            env = self.pr_environment(event, merge)

            def plan_for(head_payload):
                payload = {
                    "pull_request": {
                        "number": 42,
                        "base": {
                            "sha": base,
                            "ref": "main",
                            "repo": {"id": 100, "full_name": "owner/repo", "fork": False},
                        },
                        "head": head_payload,
                    }
                }
                event.write_text(json.dumps(payload), encoding="utf-8")
                with patch.dict(os.environ, env):
                    return scope.repository_plan(root, local_macos=True)

            # 1. 同仓受信任 PR 仅改单 crate .rs 文件 -> 定向 cargo clippy -p areal-cli。
            same_repo_plan = plan_for(
                {
                    "sha": head,
                    "repo": {"id": 100, "full_name": "owner/repo", "fork": False},
                }
            )
            self.assertIsNone(same_repo_plan["source"]["prComparison"]["fallbackReason"])
            self.assertTrue(same_repo_plan["source"]["prComparison"]["sameRepoHead"])
            self.assertEqual(
                {i["id"]: i["command"] for i in same_repo_plan["items"]}["rust-lint"],
                [
                    "cargo",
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

            # 2. Fork PR / 伪造同仓但 fork=True / repo.id 不一致 / 缺失或 null head.repo -> fail-closed 到全量 make lint。
            for label, head_payload in (
                (
                    "fork-pr",
                    {"sha": head, "repo": {"id": 200, "full_name": "other/fork", "fork": True}},
                ),
                (
                    "same-name-fork-flag",
                    {"sha": head, "repo": {"id": 100, "full_name": "owner/repo", "fork": True}},
                ),
                (
                    "mismatched-repo-id",
                    {"sha": head, "repo": {"id": 200, "full_name": "owner/repo", "fork": False}},
                ),
                ("missing-head-repo", {"sha": head}),
                ("null-head-repo", {"sha": head, "repo": None}),
            ):
                with self.subTest(case=label):
                    untrusted_head_plan = plan_for(head_payload)
                    self.assertIsNone(
                        untrusted_head_plan["source"]["prComparison"]["fallbackReason"]
                    )
                    self.assertFalse(untrusted_head_plan["source"]["prComparison"]["sameRepoHead"])
                    self.assertEqual(
                        {i["id"]: i["command"] for i in untrusted_head_plan["items"]}["rust-lint"],
                        ["make", "lint"],
                    )

    def test_preflight_prebuilt_native_tests_override_and_fail_closed(self):
        plan, _ = self.gate_fixture(workflow="verify", paths=("core/engine/src/lib.rs",))
        selected = [
            item
            for item in plan["items"]
            if item["id"] in {"native-replay", "legacy-native-access"}
        ]
        dep_report = {
            "status": "passed",
            "identity": preflight.verification_evidence.current_identity(plan),
            "results": [{"id": "verify-core-build", "status": "passed", "exitCode": 0}],
        }
        with tempfile.TemporaryDirectory(prefix="areal-prebuilt-native-") as tmp_str:
            tmp = Path(tmp_str)
            native_dir = tmp / "native"
            native_dir.mkdir()
            for name in ("provider_replay", "side_workspace_read"):
                p = native_dir / name
                p.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                p.chmod(0o755)

            seen_cmds: list[list[str]] = []

            def fake_runner(cmd, **kwargs):
                seen_cmds.append(list(cmd))
                return subprocess.CompletedProcess(cmd, 0)

            with patch.dict(
                os.environ, {"AREAL_PREBUILT_NATIVE_TESTS_DIR": str(native_dir)}, clear=False
            ):
                report = preflight.run_plan(
                    plan,
                    ROOT,
                    selected,
                    tmp / "out-ok",
                    runner=fake_runner,
                    capability_probe=lambda *a, **k: {"native-runtime", "python3"},
                    input_probe=lambda: plan["source"]["inputHash"],
                    dependencies=[dep_report],
                    platform="linux",
                )
            self.assertEqual(report["status"], "passed")
            self.assertEqual(
                seen_cmds,
                [
                    [str((native_dir / "provider_replay").resolve())],
                    [str((native_dir / "side_workspace_read").resolve()), "--ignored"],
                ],
            )

            # 缺失预编译二进制时必须 fail-closed
            (native_dir / "side_workspace_read").unlink()
            with patch.dict(
                os.environ, {"AREAL_PREBUILT_NATIVE_TESTS_DIR": str(native_dir)}, clear=False
            ):
                report_bad = preflight.run_plan(
                    plan,
                    ROOT,
                    selected,
                    tmp / "out-bad",
                    runner=fake_runner,
                    capability_probe=lambda *a, **k: {"native-runtime", "python3"},
                    input_probe=lambda: plan["source"]["inputHash"],
                    dependencies=[dep_report],
                    platform="linux",
                )
            self.assertEqual(report_bad["status"], "failed")
            failed = {r["id"]: r for r in report_bad["results"]}
            self.assertEqual(failed["legacy-native-access"]["status"], "failed")
            self.assertIn(
                "prebuilt native test binary missing", failed["legacy-native-access"]["reason"]
            )

    def test_pr4_merge_group_workflows_concurrency_and_release_contracts(self):
        # 1. 三个自动化必需工作流（ci.yml 同时提供 `Linux checks and container Runtime` 与 `GUI gate`）
        # 全部无 paths 过滤地声明 merge_group (checks_requested)，且并发策略绝不取消 merge_group。
        for filename in ("ci.yml", "workflow-lint.yml", "release.yml"):
            text = (ROOT / ".github/workflows" / filename).read_text()
            on_block = text.split("on:\n", 1)[1].split("\npermissions:", 1)[0]
            concurrency = text.split("concurrency:\n", 1)[1].split("\njobs:", 1)[0]
            with self.subTest(workflow=filename):
                self.assertIn("merge_group:\n    types: [checks_requested]", on_block)
                self.assertNotIn("paths:", on_block)
                self.assertNotIn("paths-ignore:", on_block)
                if filename in ("workflow-lint.yml", "release.yml"):
                    self.assertIn(
                        "cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
                        concurrency,
                    )
                if filename != "release.yml":
                    self.assertIn("format('run-{0}', github.run_id)", concurrency)
                for match in re.finditer(r"uses:\s*(\S+)", text):
                    ref = match.group(1)
                    if ref.startswith("./"):
                        continue
                    self.assertRegex(ref, r"^[^@]+@[0-9a-f]{40}$", f"{filename}: unpinned {ref}")

        # 2. release.yml 在 merge_group 上运行本地 release 契约单测，但发布/打包/上传仍严格限定 workflow_dispatch/tag。
        release_text = (ROOT / ".github/workflows/release.yml").read_text()
        bundle_block = release_text.split("  bundle:\n", 1)[1].split("  linux_homebrew:\n", 1)[0]
        homebrew_block = release_text.split("  linux_homebrew:\n", 1)[1].split("  draft:\n", 1)[0]
        draft_block = release_text.split("  draft:\n", 1)[1].split("  gate:\n", 1)[0]
        gate_block = release_text.split("  gate:\n", 1)[1]
        self.assertIn("github.event_name == 'workflow_dispatch'", bundle_block)
        self.assertNotIn("merge_group", bundle_block)
        self.assertIn("github.event_name == 'workflow_dispatch'", homebrew_block)
        self.assertNotIn("merge_group", homebrew_block)
        self.assertIn("startsWith(github.ref, 'refs/tags/v')", draft_block)
        self.assertNotIn("merge_group", draft_block)
        self.assertIn("if: always()", gate_block)
        self.assertIn(
            "if: github.event_name == 'pull_request' || github.event_name == 'merge_group'",
            gate_block,
        )
        self.assertIn("test_release.py", gate_block)

        # 3. ci.yml 统一执行 PR/merge_group 的 GUI gate，并将 tiering_enabled 显式透传给 gate 独立重算；不引入 Draft PR 推迟。
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text()
        gui_text = (ROOT / ".github/workflows/gui.yml").read_text()
        self.assertNotIn("pull_request.draft", ci_text)
        self.assertNotIn("pull_request.draft", gui_text)
        plan_block = ci_text.split("  plan:\n", 1)[1].split("  host-protocol:\n", 1)[0]
        self.assertIn(
            "ENABLE_MERGE_QUEUE_TIERING: ${{ github.event_name == 'pull_request' && vars.ENABLE_MERGE_QUEUE_TIERING == 'true' }}",
            plan_block,
        )
        self.assertIn("tiering_enabled: ${{ steps.plan.outputs.tiering_enabled }}", plan_block)
        ci_gui_gate_block = ci_text.split("  gate:\n", 1)[1].split("  prune-caches:\n", 1)[0]
        self.assertIn(
            "TIERING_ENABLED: ${{ needs.plan.outputs.tiering_enabled }}", ci_gui_gate_block
        )
        self.assertIn("--plan-file target/ci/plan.json", ci_gui_gate_block)
        self.assertIn("--workflow gui --unified-ci", ci_gui_gate_block)
        gui_gate_block = gui_text.split("  gate:\n", 1)[1]
        self.assertIn("--plan-file target/ci/plan.json", gui_gate_block)
        self.assertIn("core-contracts, smoke", gui_gate_block)

    def queue_rules(self):
        rules = [
            {"type": "pull_request"},
            {"type": "deletion"},
            {"type": "non_fast_forward"},
            {"type": "merge_queue", "parameters": {"grouping_strategy": "ALLGREEN"}},
            {
                "type": "required_status_checks",
                "parameters": {
                    "required_status_checks": [
                        {"context": name, "integration_id": 15368}
                        for name in (
                            "GUI gate",
                            "Linux checks and container Runtime",
                            "Validate workflow definitions",
                            "Release gate",
                        )
                    ]
                },
            },
        ]
        return [
            dict(
                rule, ruleset_source_type="Repository", ruleset_source="owner/repo", ruleset_id=123
            )
            for rule in rules
        ]

    def queue_detail(self):
        return {
            "id": 123,
            "source_type": "Repository",
            "source": "owner/repo",
            "target": "branch",
            "enforcement": "active",
            "conditions": {"ref_name": {"include": ["refs/heads/main"], "exclude": []}},
            "bypass_actors": [],
            "rules": [
                {k: v for k, v in rule.items() if k in ("type", "parameters")}
                for rule in self.queue_rules()
            ],
        }

    def merge_checkout(self, root, *parents):
        args = [arg for parent in parents for arg in ("-p", parent)]
        merge = scope.git(root, "commit-tree", "HEAD^{tree}", *args, "-m", "merge").decode().strip()
        scope.git(root, "checkout", "--quiet", "--detach", merge)
        return merge

    def pr_environment(self, event, merge):
        return {
            "GITHUB_EVENT_PATH": str(event),
            "GITHUB_EVENT_NAME": "pull_request",
            "GITHUB_REPOSITORY": "owner/repo",
            "GITHUB_SERVER_URL": "https://github.com",
            "GITHUB_REF": "refs/pull/42/merge",
            "GITHUB_SHA": merge,
            "MERGE_QUEUE_RULES": json.dumps(self.queue_rules()),
            "MERGE_QUEUE_RULESET": json.dumps(self.queue_detail()),
        }

    def test_stale_pr_base_uses_trusted_first_parent_and_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self._init_temp_repo(Path(directory) / "repo")
            event = Path(directory) / "event.json"
            base = scope.git(root, "rev-parse", "HEAD").decode().strip()
            scope.git(root, "checkout", "-qb", "topic")
            scope.git(root, "mv", "core/engine/src/lib.rs", "core/engine/src/renamed.rs")
            scope.git(root, "commit", "-qm", "rename")
            head = scope.git(root, "rev-parse", "HEAD").decode().strip()
            scope.git(root, "checkout", "-q", "main")
            (root / "clients/gui/pnpm-lock.yaml").write_text("lockfileVersion: 9\n")
            scope.git(root, "add", ".")
            scope.git(root, "commit", "-qm", "main lock update")
            first = scope.git(root, "rev-parse", "HEAD").decode().strip()
            scope.git(root, "remote", "add", "origin", "https://github.com/owner/repo.git")
            scope.git(root, "update-ref", "refs/remotes/origin/main", first)
            scope.git(root, "merge", "--no-ff", "-qm", "test merge", head)
            merge = scope.git(root, "rev-parse", "HEAD").decode().strip()
            env = self.pr_environment(event, merge)

            def plan(event_base=base, **overrides):
                pr = {
                    "number": 42,
                    "base": {"sha": event_base, "ref": "main", "repo": {"full_name": "owner/repo"}},
                    "head": {"sha": head},
                }
                event.write_text(json.dumps({"pull_request": pr}))
                with patch.dict(os.environ, {**env, **overrides}):
                    return scope.repository_plan(root, merge_queue_all_macos=True)

            actual = plan()
            self.assertEqual(actual["comparisonBase"], first)
            self.assertEqual(actual["source"]["baseRevision"], first)
            self.assertEqual(actual["source"]["prComparison"]["eventBase"], base)
            self.assertEqual(actual["source"]["prComparison"]["parents"], [first, head])
            self.assertEqual(
                actual["paths"], ["core/engine/src/lib.rs", "core/engine/src/renamed.rs"]
            )
            self.assertNotIn("safetyPaths", actual)
            self.assertEqual(actual["tiering"]["tier"], "pr-all-macos")
            self.assertNotIn("dependency-audit", {i["id"] for i in actual["items"]})
            self.assertEqual(actual["tiering"]["reason"], "pr-all-macos")
            self.assertTrue(gate.tiering_permitted(actual, event_name="pull_request"))
            hidden = self.queue_detail()
            del hidden["bypass_actors"]
            full = plan(MERGE_QUEUE_RULESET=json.dumps(hidden))
            self.assertEqual(full["tiering"]["fallbackReason"], "bypass-not-visible")
            self.assertEqual(full["tiering"]["tier"], "full-native")
            self.assertEqual(full["paths"], actual["paths"])
            self.assertNotEqual(full["planHash"], actual["planHash"])
            self.assertNotIn("dependency-audit", {i["id"] for i in full["items"]})
            # 全量回退的 gate 不带分层参数，也必须重建同一计划。
            with patch.dict(os.environ, {**env, "MERGE_QUEUE_RULESET": json.dumps(hidden)}):
                self.assertEqual(scope.repository_plan(root), full)
            # main 可继续前进，比较基点与旧 head 的证据不能因此漂移。
            later = (
                scope.git(root, "commit-tree", f"{first}^{{tree}}", "-p", first, "-m", "next")
                .decode()
                .strip()
            )
            scope.git(root, "update-ref", "refs/remotes/origin/main", later)
            self.assertEqual(plan(), actual)
            normal = plan(first)
            self.assertEqual(normal["tiering"]["tier"], "pr-all-macos")
            self.assertNotEqual(actual["source"]["inputHash"], normal["source"]["inputHash"])
            self.assertNotEqual(actual["planHash"], normal["planHash"])
            self.assertEqual(actual["planHash"], scope.canonical_plan_hash(actual))

            def denied(value, reason):
                self.assertEqual(value["tiering"]["tier"], "full-native")
                self.assertEqual(value["tiering"]["fallbackReason"], reason)
                self.assertTrue(all(i["executionTier"] == "pr-push" for i in value["items"]))
                self.assertIn("native", {i["group"] for i in value["items"]})
                self.assertTrue(scope.plan_requires_full_container(value, "pull_request"))

            denied(plan(GITHUB_REF="refs/pull/99/merge"), "pr-ref-mismatch")
            denied(plan(GITHUB_SHA=head), "checkout-mismatch")
            denied(plan("f" * 40), "comparison-unavailable")
            denied(plan(head), "event-base-not-ancestor")
            (root / "dirty").touch()
            denied(plan(), "dirty-checkout")
            (root / "dirty").unlink()
            scope.git(root, "remote", "set-url", "origin", "https://github.com/fork/repo")
            denied(plan(), "untrusted-main")
            scope.git(root, "remote", "set-url", "origin", "https://github.com/owner/repo")
            scope.git(root, "update-ref", "refs/remotes/origin/main", base)
            denied(plan(), "untrusted-main")
            scope.git(root, "update-ref", "-d", "refs/remotes/origin/main")
            scope.git(root, "tag", "origin/main", first)
            denied(plan(), "untrusted-main")
            scope.git(root, "update-ref", "refs/remotes/origin/main", first)
            for name, payload in (
                ("push", {"before": first, "after": merge}),
                ("merge_group", {"merge_group": {"base_sha": first, "head_sha": merge}}),
            ):
                event.write_text(json.dumps(payload))
                with patch.dict(os.environ, {**env, "GITHUB_EVENT_NAME": name}):
                    native = scope.repository_plan(
                        root, merge_queue_all_macos=True, merge_queue_tiering=True
                    )
                self.assertEqual(native["tiering"]["tier"], "full-native")
                self.assertTrue(all(i["executionTier"] == "pr-push" for i in native["items"]))
                self.assertIn("native", {i["group"] for i in native["items"]})
                self.assertIn("smoke:test:browser-navigation", {i["id"] for i in native["items"]})
            for parents in ((head, first), (first, base, head), (first,)):
                revision = self.merge_checkout(root, *parents)
                denied(plan(GITHUB_SHA=revision), "pr-parents-mismatch")

    def test_stale_pr_base_non_rust_pr_avoids_rust_and_container_inflation(self):
        rust_container_groups = {
            "verify-build",
            "verify-tests",
            "verify-native-schema",
            "verify-doc-tests",
            "verify-integration",
            "container",
        }
        cases = (
            ("nsh-only", "clients/nsh/App.tsx", {"nsh-typecheck"}, False),
            (
                "gui-only",
                "clients/gui/renderer/src/App.tsx",
                {"gui-unit", "gui-browser", "gui-portable"},
                True,
            ),
        )
        for label, pr_path, expected_groups, expects_gui in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as directory:
                root = self._init_temp_repo(Path(directory) / "repo")
                event = Path(directory) / "event.json"
                base = scope.git(root, "rev-parse", "HEAD").decode().strip()

                # PR 分支只修改非 Rust 文件（NSH 或 GUI）。
                scope.git(root, "checkout", "-qb", "topic")
                target = root / pr_path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("export const changed = true;\n")
                scope.git(root, "add", pr_path)
                scope.git(root, "commit", "-qm", label)
                head = scope.git(root, "rev-parse", "HEAD").decode().strip()

                # main 在 PR 分叉后推进了一个无关的 Rust 提交。
                scope.git(root, "checkout", "-q", "main")
                (root / "core/engine/src/lib.rs").write_text("pub fn main_advance() {}\n")
                scope.git(root, "add", "core/engine/src/lib.rs")
                scope.git(root, "commit", "-qm", "unrelated main rust commit")
                first = scope.git(root, "rev-parse", "HEAD").decode().strip()
                scope.git(root, "remote", "add", "origin", "https://github.com/owner/repo.git")
                scope.git(root, "update-ref", "refs/remotes/origin/main", first)

                # GitHub 为 PR 构造测试合并提交 refs/pull/42/merge，parents=[first, head]，
                # 但 event payload 中的 base.sha 仍是陈旧的 base。
                scope.git(root, "merge", "--no-ff", "-qm", "test merge", head)
                merge = scope.git(root, "rev-parse", "HEAD").decode().strip()
                env = self.pr_environment(event, merge)
                pr_payload = {
                    "pull_request": {
                        "number": 42,
                        "base": {"sha": base, "ref": "main", "repo": {"full_name": "owner/repo"}},
                        "head": {"sha": head},
                    }
                }
                event.write_text(json.dumps(pr_payload))
                with patch.dict(os.environ, env):
                    pr_plan = scope.repository_plan(root, local_macos=True)

                pr_groups = {item["group"] for item in pr_plan["items"]}
                self.assertEqual(pr_plan["selectionMode"], "diff")
                self.assertEqual(pr_plan["comparisonBase"], first)
                self.assertEqual(pr_plan["paths"], [pr_path])
                self.assertNotIn("safetyPaths", pr_plan)
                self.assertTrue(expected_groups <= pr_groups)
                self.assertFalse(rust_container_groups & pr_groups)
                self.assertEqual(bool(scope.WORKFLOW_GROUPS["gui"] & pr_groups), expects_gui)

                # merge_group 严格按精确 base_sha..head_sha 判定：包含 Rust 提交时必须触发完整 Rust/容器。
                event.write_text(json.dumps({"merge_group": {"base_sha": base, "head_sha": merge}}))
                with patch.dict(os.environ, {**env, "GITHUB_EVENT_NAME": "merge_group"}):
                    mq_with_rust = scope.repository_plan(root, local_macos=True)
                self.assertTrue(
                    rust_container_groups <= {item["group"] for item in mq_with_rust["items"]}
                )
                self.assertEqual(mq_with_rust["paths"], sorted([pr_path, "core/engine/src/lib.rs"]))

                # merge_group 精确范围为 first..merge（仅非 Rust 改动）时同样不触发 Rust/容器。
                event.write_text(
                    json.dumps({"merge_group": {"base_sha": first, "head_sha": merge}})
                )
                with patch.dict(os.environ, {**env, "GITHUB_EVENT_NAME": "merge_group"}):
                    mq_non_rust = scope.repository_plan(root, local_macos=True)
                self.assertFalse(
                    rust_container_groups & {item["group"] for item in mq_non_rust["items"]}
                )
                self.assertEqual(mq_non_rust["paths"], [pr_path])

                # firstParent 不可用或非两父合并提交时必须 fail-closed 到全量检查。
                event.write_text(json.dumps(pr_payload))
                real_changed_paths = scope.changed_paths
                calls = []

                def fail_first_parent_diff(repo_root, ref):
                    calls.append(ref)
                    if ref == first:
                        raise subprocess.CalledProcessError(128, ["git", "diff", ref])
                    return real_changed_paths(repo_root, ref)

                with (
                    patch.dict(os.environ, env),
                    patch.object(scope, "changed_paths", side_effect=fail_first_parent_diff),
                ):
                    missing_parent_plan = scope.repository_plan(root, local_macos=True)
                self.assertEqual(missing_parent_plan["selectionMode"], "error-fallback")
                self.assertIn("selectionFallback", missing_parent_plan)
                self.assertEqual(
                    missing_parent_plan["source"]["prComparison"]["fallbackReason"],
                    "comparison-unavailable",
                )
                self.assertTrue(
                    rust_container_groups
                    <= {item["group"] for item in missing_parent_plan["items"]}
                )

                # 单父非合并检出（缺少第一父合并基线）同样 fail-closed。
                scope.git(root, "checkout", "--quiet", "--detach", head)
                with patch.dict(os.environ, {**env, "GITHUB_SHA": head}):
                    unmerged_plan = scope.repository_plan(root, local_macos=True)
                self.assertEqual(unmerged_plan["selectionMode"], "conservative-full")
                self.assertEqual(
                    unmerged_plan["source"]["prComparison"]["fallbackReason"],
                    "pr-parents-mismatch",
                )
                self.assertTrue(
                    rust_container_groups <= {item["group"] for item in unmerged_plan["items"]}
                )

        # PR 自身修改工作流/安全检查文件时，即使基线陈旧也必须保留完整门禁与 gate-change 阻断。
        with tempfile.TemporaryDirectory() as directory:
            root = self._init_temp_repo(Path(directory) / "repo")
            event = Path(directory) / "event.json"
            base = scope.git(root, "rev-parse", "HEAD").decode().strip()
            scope.git(root, "checkout", "-qb", "wf-change")
            wf = root / ".github/workflows/ci.yml"
            wf.parent.mkdir(parents=True, exist_ok=True)
            wf.write_text("name: Verify\n")
            scope.git(root, "add", ".github/workflows/ci.yml")
            scope.git(root, "commit", "-qm", "edit workflow")
            head = scope.git(root, "rev-parse", "HEAD").decode().strip()
            scope.git(root, "checkout", "-q", "main")
            (root / "docs/features.md").parent.mkdir(parents=True, exist_ok=True)
            (root / "docs/features.md").write_text("# Docs\n")
            scope.git(root, "add", "docs/features.md")
            scope.git(root, "commit", "-qm", "main docs")
            first = scope.git(root, "rev-parse", "HEAD").decode().strip()
            scope.git(root, "remote", "add", "origin", "https://github.com/owner/repo.git")
            scope.git(root, "update-ref", "refs/remotes/origin/main", first)
            scope.git(root, "merge", "--no-ff", "-qm", "test merge", head)
            merge = scope.git(root, "rev-parse", "HEAD").decode().strip()
            event.write_text(
                json.dumps(
                    {
                        "pull_request": {
                            "number": 42,
                            "base": {
                                "sha": base,
                                "ref": "main",
                                "repo": {"full_name": "owner/repo"},
                            },
                            "head": {"sha": head},
                        }
                    }
                )
            )
            with patch.dict(os.environ, self.pr_environment(event, merge)):
                wf_plan = scope.repository_plan(root, merge_queue_all_macos=True)
            self.assertEqual(wf_plan["paths"], [".github/workflows/ci.yml"])
            self.assertEqual(wf_plan["tiering"]["fallbackReason"], "gate-change")
            self.assertTrue(rust_container_groups <= {item["group"] for item in wf_plan["items"]})

    def test_queue_detail_must_explicitly_prove_no_bypass_for_exact_main(self):
        raw = json.dumps(self.queue_rules())
        self.assertIsNone(scope.queue_ruleset("owner/repo", raw))
        for update, reason in (
            ({"bypass_actors": None}, "bypass-not-visible"),
            ({"bypass_actors": [{"actor_type": "RepositoryRole"}]}, "bypass-actors-present"),
            (
                {"conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}}},
                "not-exact-main",
            ),
            (
                {"conditions": {"ref_name": {"include": ["refs/heads/main"], "exclude": ["x"]}}},
                "not-exact-main",
            ),
            ({"id": 321}, "ruleset-mismatch"),
            ({"source": "fork/repo"}, "ruleset-mismatch"),
            ({"enforcement": "disabled"}, "ruleset-mismatch"),
            ({"rules": []}, "ruleset-mismatch"),
        ):
            with self.subTest(update=update):
                detail = json.dumps({**self.queue_detail(), **update})
                self.assertIsNone(scope.queue_ruleset("owner/repo", raw, detail))
                self.assertEqual(scope.queue_proof("owner/repo", raw, detail)["reason"], reason)
        detail = self.queue_detail()
        del detail["bypass_actors"]
        hidden = scope.queue_proof("owner/repo", raw, json.dumps(detail))
        self.assertEqual(hidden["bypassVisibility"], "unknown")
        self.assertIsNone(hidden["bypassActorsPresent"])
        self.assertTrue(hidden["exactMainRef"])
        self.assertEqual(hidden["reason"], "bypass-not-visible")

    def test_verify_and_gui_use_identical_eligibility_and_recheck_live_rules_before_checkout(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        rules = workflow.split("      - &read-queue-rules\n", 1)[1].split("      - uses:", 1)[0]
        self.assertIn("github.event_name == 'pull_request' && github.base_ref == 'main'", rules)
        self.assertIn("vars.ENABLE_MERGE_QUEUE_ALL_MACOS == 'true'", rules)
        self.assertIn("repos/${GITHUB_REPOSITORY}/rules/branches/main?per_page=100", rules)
        self.assertIn("repos/${GITHUB_REPOSITORY}/rulesets/", rules)
        self.assertIn('has("bypass_actors")', rules)
        # plan、linux 门禁与 GUI gate 三处均在 checkout 前独立读取并校验实时队列规则。
        self.assertEqual(
            workflow.count("MERGE_QUEUE_RULES: ${{ steps.queue-rules.outputs.rules }}"), 3
        )
        self.assertEqual(
            workflow.count("MERGE_QUEUE_RULESET: ${{ steps.queue-rules.outputs.detail }}"), 3
        )
        self.assertEqual(workflow.count("args+=(--merge-queue-all-macos)"), 3)
        self.assertIn(
            "ENABLE_MERGE_QUEUE_ALL_MACOS: ${{ github.event_name == 'pull_request' && vars.ENABLE_MERGE_QUEUE_ALL_MACOS == 'true' }}",
            workflow,
        )
        self.assertIn("selected_tier: ${{ steps.plan.outputs.selected_tier }}", workflow)
        plan_job = workflow.split("  plan:\n", 1)[1].split("  host-protocol:\n", 1)[0]
        linux_gate = workflow.split("  linux:\n", 1)[1].split("  gui-health:\n", 1)[0]
        gui_gate = workflow.split("  gate:\n", 1)[1].split("  prune-caches:\n", 1)[0]
        for gate_job in (linux_gate, gui_gate):
            self.assertLess(
                gate_job.index("- *read-queue-rules"), gate_job.index("actions/checkout@")
            )
            self.assertIn("SELECTED_TIER: ${{ needs.plan.outputs.selected_tier }}", gate_job)
            self.assertIn('if [ "$SELECTED_TIER" = "pr-all-macos" ]', gate_job)
        for job in (plan_job, linux_gate, gui_gate):
            checkout = job.split("actions/checkout@", 1)[1].split("      - ", 1)[0]
            self.assertIn("fetch-depth: 0", checkout)
            self.assertIn("persist-credentials: false", checkout)
            self.assertNotIn("repository:", checkout)
            self.assertNotIn("ref:", checkout)

    def test_all_macos_keeps_gates_unknown_paths_and_fallback_plans_native(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        source = {
            "baseRevision": "base",
            "headRevision": "head",
            "sourceRevision": "merge",
            "inputHash": "input",
        }
        proof = scope.queue_proof(
            "owner/repo", json.dumps(self.queue_rules()), json.dumps(self.queue_detail())
        )
        renderer = "clients/gui/renderer/src/Messages.tsx"

        def classify(paths, mode="diff"):
            return scope.build_plan(
                paths, source, manifest, queue_governance=proof, selection_mode=mode
            )

        for path in (
            "scripts/ci-scope.py",
            "scripts/verification-evidence.py",
            "scripts/ci-gate.py",
            ".github/workflows/ci.yml",
            ".github/workflows/gui.yml",
            ".github/actions/another/action.yml",
            ".githooks/pre-push",
            "Makefile",
            "clients/gui/scripts/journey-manifest.json",
            "clients/gui/scripts/test-manifest.json",
            "clients/gui/bundle-budget.json",
            "clients/gui/package.json",
            "unknown/new.rs",
            "clients/gui/../evil",
        ):
            plan = classify([renderer, path])
            self.assertEqual(plan["tiering"]["tier"], "full-native", path)
            self.assertTrue(all(i["executionTier"] == "pr-push" for i in plan["items"]))
        for mode in ("error-fallback", "conservative-full"):
            self.assertEqual(classify([renderer], mode)["tiering"]["tier"], "full-native")
        self.assertEqual(classify(["docs/features.md"])["tiering"]["tier"], "full-native")
        self.assertEqual(classify(["core/engine/src/lib.rs"])["tiering"]["tier"], "pr-all-macos")
        self.assertEqual(classify([renderer])["tiering"]["tier"], "pr-all-macos")
        for path in (
            "clients/gui/renderer/src/App.tsx",
            "clients/gui/app/main.ts",
            "runtime/exec-native/src/lib.rs",
        ):
            plan = classify([path])
            self.assertEqual(plan["tiering"]["tier"], "full-native")
            self.assertTrue(all(i["executionTier"] == "pr-push" for i in plan["items"]))
            if path.startswith("runtime/"):
                self.assertTrue(scope.plan_requires_full_container(plan, "pull_request"))
                self.assertEqual(
                    sum(
                        item["group"] == "container" and item["executionTier"] == "pr-push"
                        for item in plan["items"]
                    ),
                    6,
                )
        forged = classify(["core/engine/src/lib.rs"])
        next(i for i in forged["items"] if i["group"] == "container")["executionTier"] = (
            "merge-queue"
        )
        self.assertFalse(gate.tiering_permitted(forged, event_name="pull_request"))

    def test_timing_attributes_only_explicit_tiers_and_counts_queue_minutes_separately(self):
        run = {
            "id": 1,
            "event": "pull_request",
            "name": "Verify",
            "head_sha": "shared",
            "status": "completed",
            "conclusion": "success",
            "created_at": "2026-01-01T00:00:00Z",
        }

        def summary(tier):
            return {
                "id": 2,
                "name": "Linux checks and container Runtime",
                "completed_at": "2026-01-01T00:02:00Z",
                "steps": [
                    {"name": f"Require every planned check ({tier})", "conclusion": "success"}
                ],
            }

        native = {
            "id": 1,
            "name": "macOS native Harness",
            "labels": ["macos-15"],
            "started_at": run["created_at"],
            "completed_at": "2026-01-01T00:01:00Z",
            "conclusion": "success",
        }
        result = timing.analyze(
            [
                {"run": run, "jobs": [summary("pr-all-macos")]},
                {
                    "run": {**run, "id": 2, "event": "merge_group"},
                    "jobs": [native, summary("full-native")],
                },
            ]
        )
        self.assertEqual(
            [(r["planned_tiers"], r["macos_runner_minutes"]) for r in result["clocks"]],
            [(["pr-all-macos"], 0), (["full-native"], 1)],
        )
        self.assertEqual(timing.planned_tier([native]), "unknown")
        self.assertEqual(timing.planned_tier([summary("pr-linux")]), "pr-linux")
        self.assertEqual(timing.planned_tier([summary("local-macos")]), "local-macos")
        self.assertEqual(timing.planned_tier([summary("main-cache-warm")]), "main-cache-warm")

    def test_all_macos_requires_live_queue_and_required_actions_from_same_ruleset(self):
        rules = self.queue_rules()
        detail = json.dumps(self.queue_detail())
        self.assertEqual(scope.queue_ruleset("owner/repo", json.dumps(rules), detail), 123)
        for raw in ("", "null", "{}", "[null]", "bad", "[]"):
            self.assertIsNone(scope.queue_ruleset("owner/repo", raw, detail))
        self.assertIsNone(scope.queue_ruleset("different/repo", json.dumps(rules), detail))
        for i in range(len(rules)):
            self.assertIsNone(
                scope.queue_ruleset("owner/repo", json.dumps(rules[:i] + rules[i + 1 :]), detail)
            )
        for change in (
            lambda r: r[3].update(enforcement="disabled"),
            lambda r: r[3].update(bypass_actors=[{"actor_type": "RepositoryRole"}]),
            lambda r: r[3].update(ruleset_id=7),
            lambda r: r[3].update(ruleset_source_type="Organization"),
            lambda r: r[3]["parameters"].update(grouping_strategy="UNKNOWN"),
            lambda r: r[4]["parameters"]["required_status_checks"].pop(),
            lambda r: r[4]["parameters"]["required_status_checks"][0].update(integration_id=999),
            lambda r: r[4].update(parameters=None),
            lambda r: r[4].update(parameters={"required_status_checks": [None]}),
        ):
            invalid = copy.deepcopy(rules)
            change(invalid)
            self.assertIsNone(scope.queue_ruleset("owner/repo", json.dumps(invalid), detail))
        # HEADGREEN 与管理员角色（RepositoryRole actor_id=5）绕过同时满足时通过校验。
        headgreen_rules = copy.deepcopy(rules)
        headgreen_rules[3]["parameters"]["grouping_strategy"] = "HEADGREEN"
        headgreen_detail = {
            **self.queue_detail(),
            "bypass_actors": [
                {"actor_type": "RepositoryRole", "actor_id": 5, "bypass_mode": "always"}
            ],
            "rules": [
                {k: v for k, v in r.items() if k in ("type", "parameters")} for r in headgreen_rules
            ],
        }
        self.assertEqual(
            scope.queue_ruleset(
                "owner/repo", json.dumps(headgreen_rules), json.dumps(headgreen_detail)
            ),
            123,
        )

    def test_all_macos_pr_prioritizes_full_coverage_over_untrusted_diff_or_missing_proof(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self._init_temp_repo(Path(directory) / "repo")
            base = scope.git(root, "rev-parse", "HEAD").decode().strip()
            path = root / "core/engine/src/lib.rs"
            path.write_text("pub fn v() -> u32 { 2 }\n")
            scope.git(root, "commit", "-qam", "engine")
            head = scope.git(root, "rev-parse", "HEAD").decode().strip()
            event = Path(directory) / "event.json"
            pr = {
                "number": 42,
                "base": {"sha": base, "ref": "main", "repo": {"full_name": "owner/repo"}},
                "head": {"sha": head},
            }
            event.write_text(json.dumps({"pull_request": pr}))
            merge = self.merge_checkout(root, base, head)
            env = self.pr_environment(event, merge)

            def plan(**overrides):
                with patch.dict(os.environ, {**env, **overrides}):
                    return scope.repository_plan(
                        root, merge_queue_all_macos=True, merge_queue_tiering=True
                    )

            def assert_full(value):
                self.assertEqual(value["tiering"]["tier"], "full-native")
                self.assertTrue(all(item["executionTier"] == "pr-push" for item in value["items"]))

            with patch.dict(os.environ, env):
                original = scope.repository_plan(root)
                assert_full(original)
                assert_full(scope.repository_plan(root, base, merge_queue_all_macos=True))
            fast = plan()
            self.assertEqual(fast["tiering"]["tier"], "pr-all-macos")
            self.assertNotEqual(fast["planHash"], original["planHash"])
            self.assertEqual(
                set(fast["tiering"]["deferredGroups"]),
                {"native", "gui-build", "core-contracts", "gui-native-checks", "smoke"},
            )
            self.assertEqual(scope.macos_partitions(fast), [])
            for item, full in zip(fast["items"], original["items"], strict=True):
                self.assertEqual({**item, "executionTier": "pr-push"}, full)
                self.assertEqual(
                    item["executionTier"] == "merge-queue",
                    scope.CI_PLATFORMS[item["group"]] == "darwin",
                )
            self.assertEqual(
                len([item for item in fast["items"] if item["group"] == "container"]), 6
            )
            self.assertTrue(any(item["group"] == "native" for item in fast["items"]))
            # 两个 gate 都从事件和独立读取的规则重算，不可用旧 planHash 掩盖规则失效。
            plan_file = Path(directory) / "plan.json"
            plan_file.write_text(json.dumps(fast))
            for workflow in ("verify", "gui"):
                _, reports = self.gate_fixture(workflow=workflow, plan=fast)
                reports_dir = Path(directory) / workflow
                reports_dir.mkdir()
                (linux,) = reports
                (reports_dir / "report.json").write_text(json.dumps(linux))
                required = scope.WORKFLOW_GROUPS[workflow]
                active = {i["group"] for i in fast["items"] if i["executionTier"] == "pr-push"}
                needs = {
                    job: {
                        "result": "success"
                        if groups is None or (groups & active and job != "container-full")
                        else "skipped"
                    }
                    for job, groups in scope.JOB_GROUPS[workflow].items()
                }
                summary = reports_dir / "summary.md"

                def execute(rules, detail=env["MERGE_QUEUE_RULESET"]):
                    environment = {
                        **env,
                        "MERGE_QUEUE_RULES": rules,
                        "MERGE_QUEUE_RULESET": detail,
                        "GITHUB_RUN_ID": "run",
                        "GITHUB_RUN_ATTEMPT": "2",
                        "NEEDS_JSON": json.dumps(needs),
                        "GITHUB_STEP_SUMMARY": str(summary),
                    }
                    args = [
                        "ci-gate.py",
                        "--workflow",
                        workflow,
                        "--plan-file",
                        str(plan_file),
                        "--expected-plan-hash",
                        fast["planHash"],
                        "--merge-queue-all-macos",
                        "--reports",
                        str(reports_dir),
                    ]
                    output = io.StringIO()
                    with (
                        patch.dict(os.environ, environment),
                        patch.object(gate, "ROOT", root),
                        patch.object(sys, "argv", args),
                        contextlib.redirect_stdout(output),
                    ):
                        code = gate.main()
                    return code, json.loads(output.getvalue())

                code, payload = execute(env["MERGE_QUEUE_RULES"])
                self.assertEqual(code, 0, payload["failures"])
                ids = {
                    i["id"]
                    for i in fast["items"]
                    if i["group"] in required and i["executionTier"] == "merge-queue"
                }
                self.assertTrue(ids)
                self.assertCountEqual([row["id"] for row in payload["deferredToMergeQueue"]], ids)
                for item_id in ids:
                    self.assertIn(f"`{item_id}`", summary.read_text())
                self.assertEqual(summary.read_text().count("`deferred-to-merge-queue`"), len(ids))
                self.assertIn("bypassVisibility", summary.read_text())
                self.assertIn("exactMainRef", summary.read_text())
                code, payload = execute(env["MERGE_QUEUE_RULES"], "{}")
                self.assertEqual(code, 1)
                self.assertTrue(any("live queue proof" in error for error in payload["failures"]))
                code, payload = execute("[]")
                self.assertEqual(code, 1)
                self.assertTrue(any("live queue proof" in error for error in payload["failures"]))
                self.assertEqual(payload["deferredToMergeQueue"], [])
                for job, state in needs.items():
                    if state["result"] == "success":
                        broken = copy.deepcopy(needs)
                        broken[job]["result"] = "skipped"
                        self.assertTrue(
                            gate.validate_jobs(fast, workflow, broken, event_name="pull_request"),
                            job,
                        )
                for denied in ("merge_group", "push", "schedule", "workflow_dispatch", None):
                    self.assertTrue(
                        gate.validate(fast, reports, required, ("run", "2"), event_name=denied)
                    )
                    self.assertTrue(gate.validate_jobs(fast, workflow, needs, event_name=denied))
                for job in (
                    ("native-macos",)
                    if workflow == "verify"
                    else ("gui", "smoke", "core-contracts")
                ):
                    for state in ("success", "cancelled", "failure"):
                        broken = copy.deepcopy(needs)
                        broken[job]["result"] = state
                        self.assertTrue(
                            gate.validate_jobs(fast, workflow, broken, event_name="pull_request")
                        )
            for changes in (
                {"MERGE_QUEUE_RULES": ""},
                {"MERGE_QUEUE_RULESET": ""},
                {"MERGE_QUEUE_RULESET": json.dumps({**self.queue_detail(), "bypass_actors": [{}]})},
                {"GITHUB_REPOSITORY": "other/repo"},
                {"GITHUB_SHA": "b" * 40},
                {"GITHUB_EVENT_NAME": "push"},
                {"GITHUB_EVENT_NAME": "schedule"},
                {"GITHUB_EVENT_NAME": "workflow_dispatch"},
            ):
                assert_full(plan(**changes))
            for key, value in (("ref", "release"), ("sha", "f" * 40), ("sha", head), ("repo", {})):
                other = copy.deepcopy(pr)
                other["base"][key] = value
                event.write_text(json.dumps({"pull_request": other}))
                assert_full(plan())
            event.write_text(json.dumps({"pull_request": pr}))
            path.write_text("dirty\n")
            assert_full(plan())
            scope.git(root, "restore", "core/engine/src/lib.rs")
            with patch.dict(os.environ, env):
                self.assertEqual(scope.repository_plan(root), original)
            self.assertEqual(plan(GITHUB_SHA=merge)["tiering"]["tier"], "pr-all-macos")
            pr["head"]["sha"] = "a" * 40
            event.write_text(json.dumps({"pull_request": pr}))
            assert_full(plan(GITHUB_SHA=merge))

    def test_merge_group_cannot_override_base_shrink_unknowns_or_defer(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self._init_temp_repo(Path(directory) / "repo")
            base = scope.git(root, "rev-parse", "HEAD").decode().strip()
            (root / "new-unknown.probe").write_text("fixture")
            scope.git(root, "add", ".")
            scope.git(root, "commit", "-qm", "unknown")
            head = scope.git(root, "rev-parse", "HEAD").decode().strip()
            event = Path(directory) / "event.json"
            env = {
                "GITHUB_EVENT_NAME": "merge_group",
                "GITHUB_EVENT_PATH": str(event),
                "MERGE_QUEUE_RULES": json.dumps(self.queue_rules()),
            }

            def plan(base_sha, head_sha):
                event.write_text(
                    json.dumps(
                        {
                            "action": "checks_requested",
                            "merge_group": {"base_sha": base_sha, "head_sha": head_sha},
                        }
                    )
                )
                with patch.dict(os.environ, env):
                    return scope.repository_plan(
                        root, head, merge_queue_tiering=True, merge_queue_all_macos=True
                    )

            result = plan(base, head)
            self.assertEqual(result["selectionMode"], "conservative-full")
            self.assertEqual(result["comparisonBase"], base)
            self.assertEqual(result["source"]["headRevision"], head)
            self.assertIn("new-unknown.probe", result["fallbackPaths"])
            self.assertIn("Makefile", result["paths"])
            self.assertTrue(scope.plan_requires_full_container(result, "merge_group"))
            self.assertTrue(
                {"container", "native", "gui-build", "smoke"}
                <= {item["group"] for item in result["items"]}
            )
            self.assertTrue(all(item["executionTier"] == "pr-push" for item in result["items"]))
            for bad_base, bad_head in (
                (None, head),
                (head, head),
                ("f" * 40, head),
                (base, None),
                (base, base),
            ):
                with self.assertRaisesRegex(ValueError, "merge_group"):
                    plan(bad_base, bad_head)

    def test_pr4_tiering_default_off_and_strict_fail_closed_allowlist(self):
        source = {
            "baseRevision": "base",
            "sourceRevision": "head",
            "headRevision": "head",
            "inputHash": "inputs",
        }
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())

        # 1. 默认未开启 tiering（ENABLE_MERGE_QUEUE_TIERING 未设置）-> 零推迟，完全等价既有行为。
        default_plan = scope.build_plan(["clients/gui/renderer/src/Messages.tsx"], source, manifest)
        self.assertEqual(
            default_plan["tiering"],
            {"enabled": False, "tier": "full-native", "deferredGroups": []},
        )
        self.assertTrue(
            all(item["executionTier"] == "pr-push" for item in default_plan["items"]),
            "default plan must not defer any item",
        )

        # 2. 白名单内所有纯 Renderer / UI / Design-System / 基线路径均命中 pr-fast-renderer。
        allowed_cases = [
            ["clients/gui/renderer/src/Messages.tsx"],
            ["clients/gui/renderer/index.html"],
            ["clients/gui/packages/ui-web/src/Button.tsx"],
            ["clients/gui/design-system/tokens-preview.json"],
            ["clients/gui/bundle-budget.json"],
            ["clients/gui/health-baseline.json"],
            ["clients/gui/design-system-baseline.json"],
            ["docs/features.md", "clients/gui/renderer/src/Messages.tsx"],
        ]
        for paths in allowed_cases:
            with self.subTest(allowed=paths):
                plan = scope.build_plan(paths, source, manifest, merge_queue_tiering=True)
                self.assertEqual(
                    plan["tiering"],
                    {
                        "enabled": True,
                        "tier": "pr-fast-renderer",
                        "deferredGroups": [
                            "core-contracts",
                            "gui-build",
                            "gui-native-checks",
                            "smoke",
                        ],
                    },
                )
                linux_gui_groups = scope.WORKFLOW_GROUPS["gui"] - scope.DEFERRED_MACOS_GROUPS
                for item in plan["items"]:
                    if item["group"] in scope.DEFERRED_MACOS_GROUPS:
                        self.assertEqual(item["executionTier"], "merge-queue", item["id"])
                    else:
                        self.assertEqual(item["executionTier"], "pr-push", item["id"])
                present_linux_groups = {
                    item["group"] for item in plan["items"] if item["group"] in linux_gui_groups
                }
                self.assertEqual(present_linux_groups, linux_gui_groups)

        # 3. 任何白名单外路径（含 app/、非 ui 包、脚本、锁文件、构建配置、Core、未知路径、纯文档、非 diff 模式）闭环回落 full-native。
        disallowed_cases = [
            ["docs/features.md", "clients/gui/renderer/src/App.tsx"],
            ["clients/gui/app/src/core/main.cjs"],
            ["packages/browser-automation/src/index.ts"],
            ["clients/gui/packages/browser-data/src/index.ts"],
            ["clients/gui/packages/workbench/src/index.ts"],
            ["clients/gui/packages/client/src/index.ts"],
            ["clients/gui/packages/runtime-client/src/index.ts"],
            ["clients/gui/packages/remote/src/index.ts"],
            ["clients/gui/packages/remote-client/src/index.ts"],
            ["clients/gui/scripts/gui-health.mjs"],
            ["clients/gui/package.json"],
            ["clients/gui/pnpm-lock.yaml"],
            ["clients/gui/vite.config.mts"],
            ["clients/gui/oxlint.renderer-boundary.json"],
            ["design/tokens/color.json"],
            ["core/host/src/lib.rs"],
            ["runtime/daemon/src/lib.rs"],
            ["schemas/areal-host-protocol-v1.json"],
            ["scripts/ci-scope.py"],
            [".github/workflows/gui.yml"],
            ["Makefile"],
            ["clients/gui/renderer/src/Messages.tsx", "clients/gui/scripts/gui-health.mjs"],
            ["clients/gui/renderer/src/Messages.tsx", "unrecognized/unknown-file.txt"],
            ["docs/features.md"],
        ]
        for paths in disallowed_cases:
            with self.subTest(disallowed=paths):
                plan = scope.build_plan(paths, source, manifest, merge_queue_tiering=True)
                self.assertEqual(plan["tiering"]["tier"], "full-native")
                self.assertEqual(plan["tiering"]["deferredGroups"], [])
                self.assertTrue(
                    all(item["executionTier"] == "pr-push" for item in plan["items"]),
                    f"unexpected deferred item for {paths}",
                )

        # 4. 非 diff 模式（conservative-full / error-fallback）即使命中白名单路径也必须回落 full-native。
        for mode in ("conservative-full", "error-fallback"):
            plan = scope.build_plan(
                ["clients/gui/renderer/src/Messages.tsx"],
                source,
                manifest,
                selection_mode=mode,
                merge_queue_tiering=True,
            )
            self.assertEqual(plan["tiering"]["tier"], "full-native")
            self.assertEqual(plan["tiering"]["deferredGroups"], [])

    def test_pr4_tiered_pr_mixed_depth_producers_partial_rerun_and_gate_honesty(self):
        with tempfile.TemporaryDirectory() as directory:
            root_dir = Path(directory)
            full_repo = self._init_temp_repo(root_dir / "full")
            renderer_file = full_repo / "clients/gui/renderer/src/Messages.tsx"
            renderer_file.parent.mkdir(parents=True, exist_ok=True)
            renderer_file.write_text("export const v = 1;\n")
            subprocess.run(["git", "add", "."], cwd=full_repo, check=True)
            subprocess.run(["git", "commit", "-qm", "base renderer"], cwd=full_repo, check=True)
            base_sha = scope.git(full_repo, "rev-parse", "HEAD").decode().strip()

            renderer_file.write_text("export const v = 2;\n")
            subprocess.run(["git", "add", "."], cwd=full_repo, check=True)
            subprocess.run(["git", "commit", "-qm", "pr renderer"], cwd=full_repo, check=True)
            head_sha = scope.git(full_repo, "rev-parse", "HEAD").decode().strip()

            merge = self.merge_checkout(full_repo, base_sha, head_sha)
            shallow_repo = root_dir / "shallow"
            subprocess.run(
                [
                    "git",
                    "clone",
                    "--quiet",
                    "--depth",
                    "1",
                    f"file://{full_repo}",
                    str(shallow_repo),
                ],
                check=True,
            )
            self.assertFalse(scope.commit_exists(shallow_repo, base_sha))

            event_file = root_dir / "pr-event.json"
            event_file.write_text(
                json.dumps(
                    {
                        "pull_request": {
                            "number": 42,
                            "base": {
                                "sha": base_sha,
                                "ref": "main",
                                "repo": {"full_name": "owner/repo"},
                            },
                            "head": {"sha": head_sha},
                        }
                    }
                )
            )
            with patch.dict(
                os.environ,
                self.pr_environment(event_file, merge),
            ):
                tiered_plan = scope.repository_plan(full_repo, merge_queue_tiering=True)
                untiered_plan = scope.repository_plan(full_repo, merge_queue_tiering=False)
            with patch.dict(
                os.environ, {**self.pr_environment(event_file, merge), "MERGE_QUEUE_RULESET": ""}
            ):
                hidden_plan = scope.repository_plan(full_repo, merge_queue_tiering=True)
            self.assertEqual(hidden_plan["tiering"]["tier"], "full-native")
            self.assertEqual(tiered_plan["tiering"]["tier"], "pr-fast-renderer")
            self.assertNotEqual(tiered_plan["planHash"], untiered_plan["planHash"])

            plan_file = root_dir / "plan.json"
            plan_file.write_text(json.dumps(tiered_plan))

            # 混合深度生产者：full-depth（gui-health, gui-portable）+ shallow depth=1（其余 Linux 组）共享同一认证 plan。
            loaded_full = preflight.load_authenticated_plan(
                plan_file, tiered_plan["planHash"], full_repo
            )
            loaded_shallow = preflight.load_authenticated_plan(
                plan_file, tiered_plan["planHash"], shallow_repo
            )
            self.assertEqual(loaded_full["planHash"], loaded_shallow["planHash"])

            checks_dir = root_dir / "checks"
            linux_groups = sorted(scope.WORKFLOW_GROUPS["gui"] - scope.DEFERRED_MACOS_GROUPS)
            full_depth_groups = {"gui-health", "gui-portable"}
            for group in linux_groups:
                items = [
                    item
                    for item in tiered_plan["items"]
                    if item["group"] == group and item["executionTier"] == "pr-push"
                ]
                if not items:
                    continue
                # 模拟部分重跑：gui-browser 在 attempt 2 重跑，其余保持 attempt 1。
                attempt = "2" if group == "gui-browser" else "1"
                slot_dir = checks_dir / f"ci-checks-run-pr4-{attempt}-{group}"
                slot_dir.mkdir(parents=True, exist_ok=True)
                producer_plan = loaded_full if group in full_depth_groups else loaded_shallow
                report_identity = {
                    "planHash": producer_plan["planHash"],
                    **producer_plan["source"],
                    "ciRunId": "run-pr4",
                    "ciAttempt": attempt,
                }
                results = []
                for item in items:
                    row = {"id": item["id"], "status": "passed", "exitCode": 0}
                    if "expectedTests" in item:
                        row["tests"] = [
                            {
                                "script": name,
                                "status": "passed",
                                "passed": True,
                                "exitCode": 0,
                            }
                            for name in item["expectedTests"]["linux"]
                        ]
                    if "journeyEvidence" in item:
                        contract = item["journeyEvidence"]
                        ev_dir = slot_dir / item["id"].replace(":", "_")
                        ev_dir.mkdir(parents=True, exist_ok=True)
                        (ev_dir / "observation.json").write_text('{"fixture": true}')
                        ev_path = ev_dir / "journey-report.json"
                        ev_path.write_text(
                            json.dumps(
                                {
                                    "schemaVersion": 1,
                                    "journeyId": contract["journeyId"],
                                    "identity": report_identity,
                                    "status": "passed",
                                    "facts": [
                                        {
                                            "id": fact_name,
                                            "status": "passed",
                                            "evidence": ["observation.json"],
                                        }
                                        for fact_name in contract["terminalFacts"]
                                    ],
                                    "firstFailure": None,
                                    "reached": ["fixture"],
                                    "unreached": [],
                                    "cleanup": {
                                        "status": "passed",
                                        "evidence": ["observation.json"],
                                    },
                                }
                            )
                        )
                        row["journeyEvidence"] = gate.evidence.read_journey_report(
                            ev_path, contract, report_identity
                        )
                    results.append(row)
                report = {
                    "schemaVersion": 1,
                    "kind": "verification-report",
                    "status": "passed",
                    "platform": "linux",
                    "identity": report_identity,
                    "results": results,
                }
                report["evidence"] = gate.evidence.build(producer_plan, report)
                (slot_dir / "report.json").write_text(json.dumps(report))

            deferred_jobs = {"gui", "core-contracts", "smoke"}
            needs = {
                job: {"result": "skipped" if job in deferred_jobs else "success"}
                for job in scope.JOB_GROUPS["gui"]
            }
            summary_file = root_dir / "summary.md"
            # 即使运行中途仓库变量已被翻回 false（ENABLE_MERGE_QUEUE_TIERING=false），
            # gate 仍按 scope 记录的 --merge-queue-tiering 独立重算并保持三方一致。
            gate_env = {
                **self.pr_environment(event_file, merge),
                "GITHUB_RUN_ID": "run-pr4",
                "GITHUB_RUN_ATTEMPT": "2",
                "NEEDS_JSON": json.dumps(needs),
                "GITHUB_STEP_SUMMARY": str(summary_file),
                "ENABLE_MERGE_QUEUE_TIERING": "false",
            }
            with (
                patch.dict(os.environ, gate_env),
                patch.object(gate, "ROOT", full_repo),
                patch.object(
                    sys,
                    "argv",
                    [
                        "ci-gate.py",
                        "--workflow",
                        "gui",
                        "--plan-file",
                        str(plan_file),
                        "--expected-plan-hash",
                        tiered_plan["planHash"],
                        "--merge-queue-tiering",
                        "--reports",
                        str(checks_dir),
                    ],
                ),
                patch("sys.stdout", new_callable=io.StringIO) as stdout,
            ):
                rc = gate.main()
            payload = json.loads(stdout.getvalue())
            self.assertEqual(rc, 0, payload["failures"])
            self.assertTrue(payload["passed"])
            self.assertEqual(payload["planHash"], tiered_plan["planHash"])
            self.assertEqual(payload["tiering"]["tier"], "pr-fast-renderer")
            deferred_ids = {entry["id"] for entry in payload["deferredToMergeQueue"]}
            self.assertIn("gui-core-build", deferred_ids)
            self.assertIn("macos-process", deferred_ids)
            self.assertTrue(any(item_id.startswith("smoke:") for item_id in deferred_ids))
            self.assertTrue(
                all(
                    entry["status"] == "deferred-to-merge-queue"
                    for entry in payload["deferredToMergeQueue"]
                )
            )
            # unknown-receipt-recovery 旅程因 Messages.tsx 触发：Linux 检查已过，但 macOS 证据推迟，绝不能报 passed。
            recovery_journey = next(
                j for j in payload["journeys"] if j["id"] == "unknown-receipt-recovery"
            )
            self.assertEqual(recovery_journey["status"], "deferred-to-merge-queue")
            self.assertIn(
                "smoke:test:conversation-reading:cold", recovery_journey["observedChecks"]
            )
            self.assertIn("smoke:test:service-reopen", recovery_journey["deferredChecks"])
            self.assertTrue(
                all(
                    fact["status"] == "deferred-to-merge-queue"
                    for fact in recovery_journey["facts"]
                )
            )
            summary_text = summary_file.read_text()
            self.assertIn("deferredToMergeQueue", summary_text)
            self.assertIn("deferred-to-merge-queue", summary_text)

            # 3 个推迟的 macOS job（含 core-contracts 聚合）均不得为 failure/cancelled/success。
            for mac_job in ("gui", "core-contracts", "smoke"):
                for bad_result in ("failure", "cancelled", "success"):
                    bad_needs = copy.deepcopy(needs)
                    bad_needs[mac_job]["result"] = bad_result
                    job_failures = gate.validate_jobs(
                        tiered_plan, "gui", bad_needs, event_name="pull_request"
                    )
                    self.assertTrue(
                        job_failures, f"{mac_job}={bad_result} must fail tiered PR gate"
                    )

            # 任何推迟的检查在非 pull_request 事件（merge_group / push / workflow_dispatch）下必须直接拒绝。
            for forbidden_event in ("merge_group", "push", "workflow_dispatch"):
                self.assertTrue(
                    gate.validate(
                        tiered_plan,
                        [],
                        scope.WORKFLOW_GROUPS["gui"],
                        ("run-pr4", "2"),
                        event_name=forbidden_event,
                    )
                )
                self.assertTrue(
                    gate.validate_jobs(tiered_plan, "gui", needs, event_name=forbidden_event)
                )

    def test_pr4_merge_group_docs_only_mixed_union_and_zero_deferral(self):
        with tempfile.TemporaryDirectory() as directory:
            root_dir = Path(directory)
            repo = self._init_temp_repo(root_dir / "repo")
            renderer_file = repo / "clients/gui/renderer/src/Messages.tsx"
            renderer_file.parent.mkdir(parents=True, exist_ok=True)
            renderer_file.write_text("export const v = 1;\n")
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-qm", "base"], cwd=repo, check=True)
            c0 = scope.git(repo, "rev-parse", "HEAD").decode().strip()

            # (1) docs-only merge_group：保留非适用跳过语义，4 个必需门禁全部通过。
            (repo / "docs/readme.md").write_text("docs only in queue\n")
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-qm", "docs pr"], cwd=repo, check=True)
            c_docs = scope.git(repo, "rev-parse", "HEAD").decode().strip()

            mg_event = root_dir / "mg-event.json"
            mg_event.write_text(json.dumps({"merge_group": {"base_sha": c0, "head_sha": c_docs}}))
            with patch.dict(
                os.environ,
                {"GITHUB_EVENT_PATH": str(mg_event), "GITHUB_EVENT_NAME": "merge_group"},
            ):
                docs_plan = scope.repository_plan(repo, merge_queue_tiering=True)
            self.assertEqual(docs_plan["selectionMode"], "diff")
            self.assertEqual(docs_plan["comparisonBase"], c0)
            self.assertEqual(docs_plan["paths"], ["docs/readme.md"])
            self.assertEqual(
                docs_plan["tiering"],
                {"enabled": False, "tier": "full-native", "deferredGroups": []},
            )
            docs_gui_needs = {
                job: {"result": "success" if job == "scope" else "skipped"}
                for job in scope.JOB_GROUPS["gui"]
            }
            self.assertEqual(
                gate.validate(
                    docs_plan,
                    [],
                    scope.WORKFLOW_GROUPS["gui"],
                    ("mg-1", "1"),
                    event_name="merge_group",
                ),
                [],
            )
            self.assertEqual(
                gate.validate_jobs(docs_plan, "gui", docs_gui_needs, event_name="merge_group"),
                [],
            )
            # Release gate 在 merge_group 下同样以 NEEDED=false + skipped bundle/homebrew 通过。
            with (
                patch.dict(
                    os.environ,
                    {
                        "GATE_KIND": "release",
                        "NEEDED": "false",
                        "SCOPE_RESULT": "success",
                        "WORK_RESULT": "skipped",
                        "HOMEBREW_RESULT": "skipped",
                        "AUDIT_RESULT": "skipped",
                    },
                ),
                patch.object(sys, "argv", ["ci-gate.py", "--workflow", "release"]),
                patch("sys.stdout", new_callable=io.StringIO) as rel_out,
            ):
                self.assertEqual(gate.main(), 0)
            self.assertTrue(json.loads(rel_out.getvalue())["passed"])

            # (2) 纯 Renderer merge_group：即使显式传入 merge_queue_tiering=True 也强制 full-native（零推迟），
            # 且 ci-gate.py 在 merge_group 下收到 --merge-queue-tiering 或缺失 macOS 检查时必须失败。
            renderer_file.write_text("export const v = 2;\n")
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-qm", "pr1 renderer"], cwd=repo, check=True)
            c1 = scope.git(repo, "rev-parse", "HEAD").decode().strip()

            mg_event.write_text(json.dumps({"merge_group": {"base_sha": c_docs, "head_sha": c1}}))
            with patch.dict(
                os.environ,
                {"GITHUB_EVENT_PATH": str(mg_event), "GITHUB_EVENT_NAME": "merge_group"},
            ):
                mg_renderer_plan = scope.repository_plan(repo, merge_queue_tiering=True)
            self.assertEqual(
                mg_renderer_plan["tiering"],
                {"enabled": False, "tier": "full-native", "deferredGroups": []},
            )
            self.assertTrue(
                all(item["executionTier"] == "pr-push" for item in mg_renderer_plan["items"])
            )
            with (
                patch.dict(
                    os.environ,
                    {
                        "GITHUB_EVENT_PATH": str(mg_event),
                        "GITHUB_EVENT_NAME": "merge_group",
                        "GITHUB_RUN_ID": "mg-2",
                        "GITHUB_RUN_ATTEMPT": "1",
                        "NEEDS_JSON": json.dumps(
                            {job: {"result": "skipped"} for job in scope.JOB_GROUPS["gui"]}
                        ),
                    },
                ),
                patch.object(gate, "ROOT", repo),
                patch.object(
                    sys,
                    "argv",
                    [
                        "ci-gate.py",
                        "--workflow",
                        "gui",
                        "--merge-queue-tiering",
                        "--reports",
                        str(root_dir / "empty-reports"),
                    ],
                ),
                patch("sys.stdout", new_callable=io.StringIO) as mg_out,
            ):
                self.assertEqual(gate.main(), 1)
            mg_payload = json.loads(mg_out.getvalue())
            self.assertFalse(mg_payload["passed"])
            self.assertEqual(mg_payload["deferredToMergeQueue"], [])
            self.assertTrue(
                any("forbidden on merge_group" in msg for msg in mg_payload["failures"]),
                mg_payload["failures"],
            )

            # (3) 多 PR 合并组（c_docs -> c1 renderer -> c2 core/host）：
            # 精确捕获 c_docs..c2 全部 PR 并集，绝不回退 HEAD^ (c1)，且把 c_docs 一致传入基点敏感检查。
            host_file = repo / "core/host/src/lib.rs"
            host_file.parent.mkdir(parents=True, exist_ok=True)
            host_file.write_text("pub fn mg() -> u32 { 2 }\n")
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-qm", "pr2 host"], cwd=repo, check=True)
            c2 = scope.git(repo, "rev-parse", "HEAD").decode().strip()

            mg_event.write_text(json.dumps({"merge_group": {"base_sha": c_docs, "head_sha": c2}}))
            with patch.dict(
                os.environ,
                {"GITHUB_EVENT_PATH": str(mg_event), "GITHUB_EVENT_NAME": "merge_group"},
            ):
                mixed_mg_plan = scope.repository_plan(repo)
            self.assertEqual(mixed_mg_plan["selectionMode"], "diff")
            self.assertEqual(mixed_mg_plan["comparisonBase"], c_docs)
            self.assertEqual(mixed_mg_plan["source"]["baseRevision"], c_docs)
            self.assertEqual(
                mixed_mg_plan["paths"],
                ["clients/gui/renderer/src/Messages.tsx", "core/host/src/lib.rs"],
            )
            by_id = {item["id"]: item for item in mixed_mg_plan["items"]}
            self.assertIn(f"CI_BASE={c_docs}", by_id["gui-health"]["command"])
            self.assertIn(c_docs, by_id["desktop-ipc-freeze"]["command"])
            env_design = preflight.environment(
                {
                    **by_id["gui-design-contracts"],
                    "comparisonBase": mixed_mg_plan["comparisonBase"],
                },
                repo,
            )
            self.assertEqual(env_design["AREAL_DESIGN_BASE"], c_docs)

            # (4) merge_group.head_sha != HEAD 必须 fail-closed。
            mg_event.write_text(
                json.dumps({"merge_group": {"base_sha": c_docs, "head_sha": "b" * 40}})
            )
            with (
                patch.dict(
                    os.environ,
                    {"GITHUB_EVENT_PATH": str(mg_event), "GITHUB_EVENT_NAME": "merge_group"},
                ),
                self.assertRaisesRegex(ValueError, "merge_group.head_sha"),
            ):
                scope.repository_plan(repo)

    def test_prebuilt_core_packaging_scripts_pass_reuse_core_only_for_debug(self):
        # CI Verify 在 core-prebuilt-v2 命中 main 缓存时（inputHash 相同、sourceRevision 为 main 提交），
        # 必须仅在 AREAL_PREBUILT_CORE=1 的 debug 打包路径显式传 --reuse-core，保持 release 严格同提交校验。
        soak = (ROOT / "scripts/release-soak.mjs").read_text()
        packaged = (ROOT / "scripts/suites/packaged-workgroup.suite.mjs").read_text()
        self.assertIn('profile === "debug" && process.env.AREAL_PREBUILT_CORE === "1"', soak)
        self.assertIn('packageArgs.push("--reuse-core")', soak)
        self.assertIn('process.env.AREAL_PREBUILT_CORE === "1"', packaged)
        self.assertIn('packageArgs.push("--reuse-core")', packaged)

    def test_wave1c_linux_pr_tiering_fail_closed_and_slim_main_push(self):
        with tempfile.TemporaryDirectory() as directory:
            root_dir = Path(directory)
            repo = self._init_temp_repo(root_dir / "repo")
            base = scope.git(repo, "rev-parse", "HEAD").decode().strip()

            def commit_change(rel_path, content, branch=None):
                if branch:
                    scope.git(repo, "checkout", "-qb", branch, base)
                target = repo / rel_path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content)
                scope.git(repo, "add", rel_path)
                scope.git(repo, "commit", "-qm", rel_path)
                return scope.git(repo, "rev-parse", "HEAD").decode().strip()

            # 构造 HEADGREEN 规则集：测试“只读 GITHUB_TOKEN 缺省 bypass_actors”与“可见仅 Admin actor_id=5”两种场景。
            headgreen_rules = copy.deepcopy(self.queue_rules())
            headgreen_rules[3]["parameters"]["grouping_strategy"] = "HEADGREEN"
            base_detail = {
                **self.queue_detail(),
                "rules": [
                    {k: v for k, v in r.items() if k in ("type", "parameters")}
                    for r in headgreen_rules
                ],
            }
            admin_detail = {
                **base_detail,
                "bypass_actors": [
                    {"actor_type": "RepositoryRole", "actor_id": 5, "bypass_mode": "always"}
                ],
            }
            unknown_bypass_detail = {k: v for k, v in base_detail.items() if k != "bypass_actors"}
            untrusted_detail = {
                **base_detail,
                "bypass_actors": [
                    {"actor_type": "Team", "actor_id": None, "bypass_mode": "always"}
                ],
            }

            def make_pr_payload(base_sha, head_sha, *, same_repo=True, fork=False, head_id=101):
                head_repo = (
                    {"full_name": "owner/repo", "id": 101, "fork": fork}
                    if same_repo
                    else {"full_name": "fork/repo", "id": head_id, "fork": True}
                )
                return {
                    "pull_request": {
                        "number": 42,
                        "base": {
                            "sha": base_sha,
                            "ref": "main",
                            "repo": {"full_name": "owner/repo", "id": 101},
                        },
                        "head": {"sha": head_sha, "repo": head_repo},
                    }
                }

            # --- 1. 可信同仓 Rust PR：Verify 与 GUI 均启用 pr-linux 快门禁 ---
            rust_head = commit_change(
                "core/engine/src/lib.rs", "pub fn tiered() -> u32 { 7 }\n", branch="rust-pr"
            )
            rust_merge = self.merge_checkout(repo, base, rust_head)
            event_file = root_dir / "event.json"
            event_file.write_text(json.dumps(make_pr_payload(base, rust_head)))

            for label, detail_payload in (
                ("admin-bypass-visible", admin_detail),
                ("readonly-token-unknown-bypass", unknown_bypass_detail),
            ):
                env = {
                    **self.pr_environment(event_file, rust_merge),
                    "MERGE_QUEUE_RULES": json.dumps(headgreen_rules),
                    "MERGE_QUEUE_RULESET": json.dumps(detail_payload),
                }
                with self.subTest(rust_pr_proof=label), patch.dict(os.environ, env):
                    plan = scope.repository_plan(
                        repo, local_macos=True, merge_queue_linux_tiering=True
                    )
                    self.assertEqual(plan["tiering"]["tier"], "pr-linux")
                    self.assertTrue(plan["tiering"]["enabled"])
                    self.assertIsNone(plan["tiering"]["fallbackReason"])
                    by_id = {item["id"]: item for item in plan["items"]}
                    # Verify 快门禁保留：early + rust-lint + sdk + scripts + cordis
                    self.assertEqual(by_id["rust-lint"]["executionTier"], "pr-push")
                    self.assertEqual(by_id["sdk"]["executionTier"], "pr-push")
                    self.assertEqual(by_id["scripts"]["executionTier"], "pr-push")
                    # 在完整工作区清单下，同仓 PR 仍启用定向 clippy（与 Wave 2B 衔接）。
                    real_manifest = json.loads(
                        (ROOT / "clients/gui/scripts/test-manifest.json").read_text()
                    )
                    scoped_plan = scope.build_plan(
                        ["clients/cli/src/main.rs"],
                        {"baseRevision": "base"},
                        real_manifest,
                        root=ROOT,
                        trusted_pr=True,
                        same_repo_pr=True,
                    )
                    scoped_lint = next(
                        item for item in scoped_plan["items"] if item["id"] == "rust-lint"
                    )
                    self.assertEqual(
                        scoped_lint["command"][:5],
                        ["cargo", "clippy", "--locked", "-p", "areal-cli"],
                    )
                    # Verify 重型项全部推迟至 merge-queue
                    for deferred_id in (
                        "verify-core-build",
                        "rust-doc-tests",
                        "rust-tests:engine-1",
                        "schema",
                        "schema-rejection",
                        "linux-integration:core",
                        "linux-integration:extended",
                        "native-replay",
                        "container-native",
                    ):
                        self.assertEqual(
                            by_id[deferred_id]["executionTier"], "merge-queue", deferred_id
                        )
                    # 纯 Rust PR 未触及 GUI/设计工作区或根 npm 锁文件：全部 GUI 项推迟至 merge-queue，
                    # 避免在纯 Rust PR 上重复安装 pnpm 并构建/单测前端；GUI gate 仍独立核验实时规则并放行。
                    for deferred_gui in (
                        "gui-health",
                        "portable:desktop",
                        "portable:ui",
                        "portable:renderer",
                        "gui-check",
                        "gui-types",
                        "gui-unit",
                        "gui-portable",
                        "gui-linux-core-build",
                        "linux-core-contracts",
                        "relay-contracts",
                    ):
                        self.assertEqual(
                            by_id[deferred_gui]["executionTier"], "merge-queue", deferred_gui
                        )
                    self.assertTrue(
                        all(
                            item["executionTier"] == "merge-queue"
                            for item in plan["items"]
                            if item["group"] in scope.WORKFLOW_GROUPS["gui"]
                        )
                    )
                    # 矩阵生成器只输出活跃项：纯 Rust PR 下 portable 与全部重型矩阵均为空。
                    manifest = json.loads(
                        (repo / "clients/gui/scripts/test-manifest.json").read_text()
                    )
                    self.assertEqual(scope.portable_matrix(plan)["include"], [])
                    self.assertEqual(scope.rust_test_matrix(plan)["include"], [])
                    self.assertEqual(scope.browser_matrix(plan)["include"], [])
                    self.assertEqual(scope.web_core_shards(plan, manifest)["include"], [])
                    self.assertEqual(scope.linux_web_core_matrix(plan, manifest)["include"], [])

                    # 端到端运行 ci-gate.py（verify 与 gui），验证门禁通过且摘要记录 deferred-to-merge-queue。
                    plan_file = root_dir / f"plan-{label}.json"
                    plan_file.write_text(json.dumps(plan))
                    for workflow in ("verify", "gui"):
                        _, reports = self.gate_fixture(workflow=workflow, plan=plan)
                        reports_dir = root_dir / f"reports-{label}-{workflow}"
                        reports_dir.mkdir()
                        for idx, report in enumerate(reports):
                            (reports_dir / f"r-{idx}").mkdir()
                            (reports_dir / f"r-{idx}/report.json").write_text(json.dumps(report))
                        active_groups = {
                            i["group"] for i in plan["items"] if i["executionTier"] == "pr-push"
                        }
                        needs = {
                            job: {
                                "result": "success"
                                if groups is None or (groups & active_groups)
                                else "skipped"
                            }
                            for job, groups in scope.JOB_GROUPS[workflow].items()
                        }
                        summary = reports_dir / "summary.md"
                        gate_env = {
                            **env,
                            "GITHUB_RUN_ID": "run",
                            "GITHUB_RUN_ATTEMPT": "2",
                            "NEEDS_JSON": json.dumps(needs),
                            "GITHUB_STEP_SUMMARY": str(summary),
                        }
                        out = io.StringIO()
                        with (
                            patch.dict(os.environ, gate_env),
                            patch.object(gate, "ROOT", repo),
                            patch.object(
                                sys,
                                "argv",
                                [
                                    "ci-gate.py",
                                    "--local-macos",
                                    "--workflow",
                                    workflow,
                                    "--plan-file",
                                    str(plan_file),
                                    "--expected-plan-hash",
                                    plan["planHash"],
                                    "--merge-queue-linux-tiering",
                                    "--reports",
                                    str(reports_dir),
                                ],
                            ),
                            contextlib.redirect_stdout(out),
                        ):
                            rc = gate.main()
                        payload = json.loads(out.getvalue())
                        self.assertEqual(rc, 0, payload["failures"])
                        self.assertTrue(payload["deferredToMergeQueue"])
                        self.assertIn("deferred-to-merge-queue", summary.read_text())
                        # 门禁复读规则失效时必须阻断。
                        out_lost = io.StringIO()
                        with (
                            patch.dict(os.environ, {**gate_env, "MERGE_QUEUE_RULESET": "{}"}),
                            patch.object(gate, "ROOT", repo),
                            patch.object(
                                sys,
                                "argv",
                                [
                                    "ci-gate.py",
                                    "--local-macos",
                                    "--workflow",
                                    workflow,
                                    "--plan-file",
                                    str(plan_file),
                                    "--expected-plan-hash",
                                    plan["planHash"],
                                    "--merge-queue-linux-tiering",
                                    "--reports",
                                    str(reports_dir),
                                ],
                            ),
                            contextlib.redirect_stdout(out_lost),
                        ):
                            self.assertEqual(gate.main(), 1)
                        self.assertTrue(
                            any(
                                "live queue proof" in err
                                for err in json.loads(out_lost.getvalue())["failures"]
                            )
                        )

            # --- 2. 可信同仓 GUI PR 同样走 pr-linux ---
            gui_head = commit_change(
                "clients/gui/renderer/src/Messages.tsx",
                "export const msg = 2;\n",
                branch="gui-pr",
            )
            gui_merge = self.merge_checkout(repo, base, gui_head)
            event_file.write_text(json.dumps(make_pr_payload(base, gui_head)))
            gui_env = {
                **self.pr_environment(event_file, gui_merge),
                "MERGE_QUEUE_RULES": json.dumps(headgreen_rules),
                "MERGE_QUEUE_RULESET": json.dumps(unknown_bypass_detail),
            }
            with patch.dict(os.environ, gui_env):
                gui_plan = scope.repository_plan(
                    repo, local_macos=True, merge_queue_linux_tiering=True
                )
            self.assertEqual(gui_plan["tiering"]["tier"], "pr-linux")
            gui_by_id = {item["id"]: item for item in gui_plan["items"]}
            for active_gui in (
                "gui-health",
                "portable:desktop",
                "portable:ui",
                "portable:renderer",
                "gui-check",
                "gui-types",
                "gui-unit",
            ):
                self.assertEqual(gui_by_id[active_gui]["executionTier"], "pr-push", active_gui)
            for deferred_gui in (
                "gui-portable",
                "gui-linux-core-build",
                "linux-core-contracts",
                "relay-contracts",
            ):
                self.assertEqual(
                    gui_by_id[deferred_gui]["executionTier"], "merge-queue", deferred_gui
                )
            self.assertEqual(
                [row["shard"] for row in scope.portable_matrix(gui_plan)["include"]], ["static"]
            )
            self.assertEqual(scope.browser_matrix(gui_plan)["include"], [])

            # --- 3. Fail-Closed：fork PR / 非管理员绕过 / 缺失规则集 / kill-switch / gate-change 全部回落全量 ---
            event_file.write_text(json.dumps(make_pr_payload(base, rust_head, same_repo=False)))
            scope.git(repo, "checkout", "--quiet", "--detach", rust_merge)
            base_pr_env = {
                **self.pr_environment(event_file, rust_merge),
                "MERGE_QUEUE_RULES": json.dumps(headgreen_rules),
                "MERGE_QUEUE_RULESET": json.dumps(admin_detail),
            }
            with patch.dict(os.environ, base_pr_env):
                fork_plan = scope.repository_plan(
                    repo, local_macos=True, merge_queue_linux_tiering=True
                )
                fork_gate_plan = scope.repository_plan(repo, local_macos=True)
            self.assertEqual(fork_plan["tiering"]["tier"], "local-macos")
            self.assertEqual(fork_plan["tiering"]["fallbackReason"], "fork-pr")
            self.assertEqual(fork_plan["planHash"], fork_gate_plan["planHash"])
            self.assertTrue(all(i["executionTier"] == "pr-push" for i in fork_plan["items"]))

            event_file.write_text(json.dumps(make_pr_payload(base, rust_head)))
            for overrides, expected_reason, flag in (
                (
                    {"MERGE_QUEUE_RULESET": json.dumps(untrusted_detail)},
                    "bypass-actors-present",
                    True,
                ),
                ({"MERGE_QUEUE_RULES": "[]"}, "queue-rules-unavailable", True),
                ({}, "tiering-disabled", False),
            ):
                with (
                    self.subTest(fallback=expected_reason),
                    patch.dict(os.environ, {**base_pr_env, **overrides}),
                ):
                    fb = scope.repository_plan(
                        repo, local_macos=True, merge_queue_linux_tiering=flag
                    )
                    fb_gate = scope.repository_plan(repo, local_macos=True)
                    self.assertEqual(fb["tiering"]["tier"], "local-macos")
                    self.assertEqual(fb["tiering"]["fallbackReason"], expected_reason)
                    self.assertEqual(fb["planHash"], fb_gate["planHash"])
                    self.assertTrue(all(i["executionTier"] == "pr-push" for i in fb["items"]))

            gate_head = commit_change(
                ".github/workflows/ci.yml", "name: Verify\n", branch="gate-change-pr"
            )
            gate_merge = self.merge_checkout(repo, base, gate_head)
            event_file.write_text(json.dumps(make_pr_payload(base, gate_head)))
            with patch.dict(
                os.environ,
                {
                    **self.pr_environment(event_file, gate_merge),
                    "MERGE_QUEUE_RULES": json.dumps(headgreen_rules),
                    "MERGE_QUEUE_RULESET": json.dumps(admin_detail),
                },
            ):
                gc_plan = scope.repository_plan(
                    repo, local_macos=True, merge_queue_linux_tiering=True
                )
                gc_gate_plan = scope.repository_plan(repo, local_macos=True)
            self.assertEqual(gc_plan["tiering"]["tier"], "local-macos")
            self.assertEqual(gc_plan["tiering"]["fallbackReason"], "gate-change")
            self.assertEqual(gc_plan["planHash"], gc_gate_plan["planHash"])
            self.assertTrue(all(i["executionTier"] == "pr-push" for i in gc_plan["items"]))

            # --- 4. merge_group 与 schedule 永不推迟 ---
            scope.git(repo, "checkout", "--quiet", "--detach", rust_merge)
            for ev_name, ev_payload in (
                ("merge_group", {"merge_group": {"base_sha": base, "head_sha": rust_merge}}),
                ("schedule", {}),
                ("workflow_dispatch", {}),
            ):
                event_file.write_text(json.dumps(ev_payload))
                with (
                    self.subTest(never_defer=ev_name),
                    patch.dict(
                        os.environ,
                        {
                            **base_pr_env,
                            "GITHUB_EVENT_NAME": ev_name,
                            "GITHUB_REF": "refs/heads/main",
                        },
                    ),
                ):
                    full_plan = scope.repository_plan(
                        repo,
                        local_macos=True,
                        merge_queue_linux_tiering=True,
                        slim_main_push=True,
                    )
                    self.assertEqual(full_plan["tiering"]["tier"], "local-macos")
                    self.assertTrue(
                        all(i["executionTier"] == "pr-push" for i in full_plan["items"])
                    )
                    self.assertTrue(scope.rust_test_matrix(full_plan)["include"])

            # --- 5. push(main) 瘦身缓存预热模式（main-cache-warm）及端到端 gate 校验 ---
            event_file.write_text(json.dumps({"before": base, "after": rust_merge}))
            push_env = {
                "GITHUB_EVENT_PATH": str(event_file),
                "GITHUB_EVENT_NAME": "push",
                "GITHUB_REPOSITORY": "owner/repo",
                "GITHUB_REF": "refs/heads/main",
                "GITHUB_SHA": rust_merge,
                "MERGE_QUEUE_RULES": json.dumps(headgreen_rules),
                "MERGE_QUEUE_RULESET": json.dumps(unknown_bypass_detail),
            }
            with patch.dict(os.environ, push_env):
                push_plan = scope.repository_plan(repo, local_macos=True, slim_main_push=True)
            self.assertEqual(push_plan["tiering"]["tier"], "main-cache-warm")
            self.assertTrue(push_plan["tiering"]["enabled"])
            active_push_ids = {
                i["id"] for i in push_plan["items"] if i["executionTier"] == "pr-push"
            }
            self.assertEqual(
                active_push_ids,
                {
                    "rust-lint",
                    "verify-core-build",
                    "rust-doc-tests",
                    "portable:desktop",
                    "portable:ui",
                    "portable:renderer",
                    "portable:bundle",
                    "portable:design-build",
                },
            )
            self.assertTrue(
                all(
                    i["executionTier"] == "verified-by-merge-queue"
                    for i in push_plan["items"]
                    if i["id"] not in active_push_ids
                )
            )
            manifest = json.loads((repo / "clients/gui/scripts/test-manifest.json").read_text())
            self.assertEqual(scope.rust_test_matrix(push_plan)["include"], [])
            self.assertEqual(scope.browser_matrix(push_plan)["include"], [])
            self.assertEqual(scope.portable_matrix(push_plan)["include"], [])
            self.assertEqual(scope.web_core_shards(push_plan, manifest)["include"], [])
            self.assertEqual(scope.linux_web_core_matrix(push_plan, manifest)["include"], [])

            push_plan_file = root_dir / "push-plan.json"
            push_plan_file.write_text(json.dumps(push_plan))
            for workflow, expected_success_jobs in (
                ("verify", {"plan", "host", "linux-rust-build", "linux-nextest-build"}),
                ("gui", {"scope", "gui-linux-build"}),
            ):
                _, reports = self.gate_fixture(workflow=workflow, plan=push_plan)
                reports_dir = root_dir / f"push-reports-{workflow}"
                reports_dir.mkdir()
                for idx, report in enumerate(reports):
                    (reports_dir / f"r-{idx}").mkdir()
                    (reports_dir / f"r-{idx}/report.json").write_text(json.dumps(report))
                needs = {
                    job: {"result": "success" if job in expected_success_jobs else "skipped"}
                    for job in scope.JOB_GROUPS[workflow]
                }
                summary = reports_dir / "summary.md"
                gate_env = {
                    **push_env,
                    "GITHUB_RUN_ID": "run",
                    "GITHUB_RUN_ATTEMPT": "2",
                    "NEEDS_JSON": json.dumps(needs),
                    "GITHUB_STEP_SUMMARY": str(summary),
                }
                out = io.StringIO()
                with (
                    patch.dict(os.environ, gate_env),
                    patch.object(gate, "ROOT", repo),
                    patch.object(
                        sys,
                        "argv",
                        [
                            "ci-gate.py",
                            "--local-macos",
                            "--workflow",
                            workflow,
                            "--plan-file",
                            str(push_plan_file),
                            "--expected-plan-hash",
                            push_plan["planHash"],
                            "--slim-main-push",
                            "--reports",
                            str(reports_dir),
                        ],
                    ),
                    contextlib.redirect_stdout(out),
                ):
                    rc = gate.main()
                payload = json.loads(out.getvalue())
                self.assertEqual(rc, 0, payload["failures"])
                self.assertTrue(payload["verifiedByMergeQueue"])
                self.assertIn("verified-by-merge-queue", summary.read_text())

            # push(main) 在规则缺失、非管理员绕过、强推（before=000..）或非 main 分支时均 fail-closed 到全量。
            for label, overrides, ev_override in (
                ("untrusted-bypass", {"MERGE_QUEUE_RULESET": json.dumps(untrusted_detail)}, None),
                ("non-main-ref", {"GITHUB_REF": "refs/heads/release"}, None),
                ("initial-push", {}, {"before": "0" * 40, "after": rust_merge}),
            ):
                if ev_override is not None:
                    event_file.write_text(json.dumps(ev_override))
                else:
                    event_file.write_text(json.dumps({"before": base, "after": rust_merge}))
                with (
                    self.subTest(push_fallback=label),
                    patch.dict(os.environ, {**push_env, **overrides}),
                ):
                    fb_push = scope.repository_plan(repo, local_macos=True, slim_main_push=True)
                    fb_push_gate = scope.repository_plan(repo, local_macos=True)
                    self.assertEqual(fb_push["tiering"]["tier"], "local-macos")
                    self.assertEqual(fb_push["planHash"], fb_push_gate["planHash"])
                    self.assertTrue(all(i["executionTier"] == "pr-push" for i in fb_push["items"]))

            # 工作流契约：ci.yml 默认开启 Linux 分层与 push(main) 瘦身（覆盖 Verify 与 GUI 双门禁），并保留 kill-switch。
            ci_text = (ROOT / ".github/workflows/ci.yml").read_text()
            self.assertIn("DISABLE_MERGE_QUEUE_TIERING", ci_text)
            self.assertIn("--merge-queue-linux-tiering", ci_text)
            self.assertIn("--slim-main-push", ci_text)
            self.assertIn('actor_type == "RepositoryRole"', ci_text)
            self.assertIn(
                "cargo test --no-run --locked --workspace --exclude areal-runtime-exec-native",
                ci_text,
            )
            self.assertIn("needs.plan.outputs.host_matrix != '{\"include\":[]}'", ci_text)

            # GUI-only push(main) 在 Verify 零活跃检查（host 跳过），GUI 仅运行 gui-linux-build。
            scope.git(repo, "checkout", "--quiet", "--detach", gui_merge)
            event_file.write_text(json.dumps({"before": base, "after": gui_merge}))
            gui_push_env = {**push_env, "GITHUB_SHA": gui_merge}
            with patch.dict(os.environ, gui_push_env):
                gui_push_plan = scope.repository_plan(repo, local_macos=True, slim_main_push=True)
            self.assertEqual(gui_push_plan["tiering"]["tier"], "main-cache-warm")
            verify_active = [
                i
                for i in gui_push_plan["items"]
                if i["group"] in scope.WORKFLOW_GROUPS["verify"] and i["executionTier"] == "pr-push"
            ]
            self.assertEqual(verify_active, [])
            gui_active = {
                i["id"]
                for i in gui_push_plan["items"]
                if i["group"] in scope.WORKFLOW_GROUPS["gui"] and i["executionTier"] == "pr-push"
            }
            self.assertTrue({"portable:desktop", "portable:ui", "portable:renderer"} <= gui_active)
            verify_needs_gui_push = {
                job: {"result": "success" if job == "plan" else "skipped"}
                for job in scope.JOB_GROUPS["verify"]
            }
            self.assertEqual(
                gate.validate_jobs(
                    gui_push_plan, "verify", verify_needs_gui_push, event_name="push"
                ),
                [],
            )

            # ci-gate.py 在 merge_group 下收到 --merge-queue-linux-tiering 或 --slim-main-push 必须拒绝。
            scope.git(repo, "checkout", "--quiet", "--detach", rust_merge)
            event_file.write_text(
                json.dumps({"merge_group": {"base_sha": base, "head_sha": rust_merge}})
            )
            for forbidden_flag in ("--merge-queue-linux-tiering", "--slim-main-push"):
                out_mg = io.StringIO()
                with (
                    patch.dict(
                        os.environ,
                        {
                            **push_env,
                            "GITHUB_EVENT_NAME": "merge_group",
                            "GITHUB_RUN_ID": "run",
                            "GITHUB_RUN_ATTEMPT": "1",
                            "NEEDS_JSON": json.dumps(
                                {job: {"result": "skipped"} for job in scope.JOB_GROUPS["verify"]}
                            ),
                        },
                    ),
                    patch.object(gate, "ROOT", repo),
                    patch.object(
                        sys,
                        "argv",
                        [
                            "ci-gate.py",
                            "--local-macos",
                            "--workflow",
                            "verify",
                            forbidden_flag,
                            "--reports",
                            str(root_dir / "empty-mg"),
                        ],
                    ),
                    contextlib.redirect_stdout(out_mg),
                ):
                    self.assertEqual(gate.main(), 1)
                self.assertTrue(
                    any("forbidden" in err for err in json.loads(out_mg.getvalue())["failures"])
                )

    def test_wave1c_pr_deferred_checks_never_disappear_from_merge_group(self):
        with tempfile.TemporaryDirectory() as directory:
            root_dir = Path(directory)
            repo = self._init_temp_repo(root_dir / "repo")
            base = scope.git(repo, "rev-parse", "HEAD").decode().strip()

            headgreen_rules = copy.deepcopy(self.queue_rules())
            headgreen_rules[3]["parameters"]["grouping_strategy"] = "HEADGREEN"
            unknown_bypass_detail = {
                k: v
                for k, v in {
                    **self.queue_detail(),
                    "rules": [
                        {k: v for k, v in r.items() if k in ("type", "parameters")}
                        for r in headgreen_rules
                    ],
                }.items()
                if k != "bypass_actors"
            }

            def commit_files(branch, files):
                scope.git(repo, "checkout", "-qb", branch, base)
                for rel_path, content in files.items():
                    target = repo / rel_path
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(content)
                    scope.git(repo, "add", rel_path)
                scope.git(repo, "commit", "-qm", branch)
                return scope.git(repo, "rev-parse", "HEAD").decode().strip()

            def active_ids(plan):
                return {
                    item["id"]
                    for item in plan["items"]
                    if item.get("executionTier", "pr-push") == "pr-push"
                }

            def deferred_ids(plan):
                return {
                    item["id"]
                    for item in plan["items"]
                    if item.get("executionTier") == "merge-queue"
                }

            def paired_plans(branch, files, *, labels=()):
                head = commit_files(branch, files)
                merge = self.merge_checkout(repo, base, head)
                event_file = root_dir / f"event-{branch}.json"
                pr_payload = {
                    "pull_request": {
                        "number": 42,
                        "labels": [{"name": name} for name in labels],
                        "base": {
                            "sha": base,
                            "ref": "main",
                            "repo": {"full_name": "owner/repo", "id": 101},
                        },
                        "head": {
                            "sha": head,
                            "repo": {"full_name": "owner/repo", "id": 101, "fork": False},
                        },
                    }
                }
                event_file.write_text(json.dumps(pr_payload))
                pr_env = {
                    **self.pr_environment(event_file, merge),
                    "MERGE_QUEUE_RULES": json.dumps(headgreen_rules),
                    "MERGE_QUEUE_RULESET": json.dumps(unknown_bypass_detail),
                }
                with patch.dict(os.environ, pr_env):
                    base_pr = scope.repository_plan(repo, local_macos=True)
                    head_pr = scope.repository_plan(
                        repo, local_macos=True, merge_queue_linux_tiering=True
                    )
                mg_event_file = root_dir / f"mg-{branch}.json"
                mg_event_file.write_text(
                    json.dumps({"merge_group": {"base_sha": base, "head_sha": merge}})
                )
                mg_env = {
                    **pr_env,
                    "GITHUB_EVENT_PATH": str(mg_event_file),
                    "GITHUB_EVENT_NAME": "merge_group",
                    "GITHUB_REF": "refs/heads/gh-readonly-queue/main/pr-77",
                }
                with patch.dict(os.environ, mg_env):
                    mq = scope.repository_plan(
                        repo, local_macos=True, merge_queue_linux_tiering=True
                    )
                return base_pr, head_pr, mq

            # 1. ActivityIcon.tsx + run-macos 标签：PR 独有扩展不得推迟，零检查消失。
            base_pr, head_pr, mq = paired_plans(
                "gui-run-macos",
                {"clients/gui/renderer/src/ActivityIcon.tsx": "export const icon = 1;\n"},
                labels=("run-macos",),
            )
            self.assertEqual(head_pr["tiering"]["tier"], "local-macos")
            self.assertFalse(head_pr["tiering"]["enabled"])
            self.assertEqual(head_pr["tiering"]["fallbackReason"], "pr-expanded-checks")
            self.assertEqual(deferred_ids(head_pr), set())
            self.assertLessEqual(active_ids(base_pr), active_ids(head_pr) | active_ids(mq))
            self.assertTrue(active_ids(base_pr) - active_ids(mq))
            # 即使伪造 pr-linux 计划，ci-gate.tiering_permitted 也必须拒绝（推迟项不在 MQ 中）。
            crafted = copy.deepcopy(head_pr)
            for item in crafted["items"]:
                if scope.is_linux_deferred_item(item):
                    item["executionTier"] = "merge-queue"
            crafted_deferred = [i for i in crafted["items"] if scope.is_linux_deferred_item(i)]
            crafted["tiering"] = {
                "enabled": True,
                "tier": "pr-linux",
                "deferredGroups": sorted({i["group"] for i in crafted_deferred}),
                "deferredItems": sorted(
                    i["id"] for i in crafted_deferred if i["id"] in scope.DEFERRED_LINUX_ITEM_IDS
                ),
                "reason": "pr-linux",
                "fallbackReason": None,
                "governanceProof": head_pr["tiering"]["governanceProof"],
            }
            with patch.object(gate, "ROOT", repo):
                self.assertFalse(gate.tiering_permitted(crafted, event_name="pull_request"))

            # 2. 无标签 actions.ts + clients/gui/design-system/README.md：PR-only GUI 扩展不得推迟，零检查消失。
            base_pr, head_pr, mq = paired_plans(
                "nsh-plus-gui-readme",
                {
                    "clients/nsh/app-shell/actions.ts": "export const action = 1;\n",
                    "clients/gui/design-system/README.md": "# Design System\n",
                },
            )
            self.assertEqual(head_pr["tiering"]["tier"], "local-macos")
            self.assertFalse(head_pr["tiering"]["enabled"])
            self.assertEqual(head_pr["tiering"]["fallbackReason"], "pr-only-deferred-checks")
            self.assertEqual(deferred_ids(head_pr), set())
            self.assertLessEqual(active_ids(base_pr), active_ids(head_pr) | active_ids(mq))
            self.assertTrue(
                {"gui-portable", "linux-core-contracts", "relay-contracts"} <= active_ids(head_pr)
            )
            self.assertTrue(active_ids(base_pr) - active_ids(mq))
            crafted_gui = copy.deepcopy(head_pr)
            for item in crafted_gui["items"]:
                if scope.is_linux_deferred_item(item):
                    item["executionTier"] = "merge-queue"
            crafted_gui_def = [i for i in crafted_gui["items"] if scope.is_linux_deferred_item(i)]
            crafted_gui["tiering"] = {
                "enabled": True,
                "tier": "pr-linux",
                "deferredGroups": sorted({i["group"] for i in crafted_gui_def}),
                "deferredItems": sorted(
                    i["id"] for i in crafted_gui_def if i["id"] in scope.DEFERRED_LINUX_ITEM_IDS
                ),
                "reason": "pr-linux",
                "fallbackReason": None,
                "governanceProof": head_pr["tiering"]["governanceProof"],
            }
            with patch.object(gate, "ROOT", repo):
                self.assertFalse(gate.tiering_permitted(crafted_gui, event_name="pull_request"))

            # 3. 普通同仓 Rust / GUI PR 仍正常启用 pr-linux，且每个推迟 ID 均被 MQ 活跃集覆盖。
            for branch, files in (
                ("ordinary-rust", {"core/engine/src/lib.rs": "pub fn ok() -> u32 { 1 }\n"}),
                (
                    "ordinary-gui",
                    {"clients/gui/renderer/src/ActivityIcon.tsx": "export const icon = 2;\n"},
                ),
            ):
                with self.subTest(ordinary_pr=branch):
                    base_pr, head_pr, mq = paired_plans(branch, files)
                    self.assertEqual(head_pr["tiering"]["tier"], "pr-linux")
                    self.assertTrue(head_pr["tiering"]["enabled"])
                    self.assertTrue(deferred_ids(head_pr))
                    self.assertLessEqual(deferred_ids(head_pr), active_ids(mq))
                    self.assertLessEqual(active_ids(base_pr), active_ids(head_pr) | active_ids(mq))
                    with patch.object(gate, "ROOT", repo):
                        self.assertTrue(gate.tiering_permitted(head_pr, event_name="pull_request"))

            # 4. 普通纯 NSH PR 无可推迟重型项，同样零检查消失。
            base_pr, head_pr, mq = paired_plans(
                "ordinary-nsh",
                {"clients/nsh/app-shell/actions.ts": "export const action = 2;\n"},
            )
            self.assertEqual(head_pr["tiering"]["tier"], "local-macos")
            self.assertEqual(head_pr["tiering"]["fallbackReason"], "no-deferrable-linux-checks")
            self.assertEqual(deferred_ids(head_pr), set())
            self.assertLessEqual(active_ids(base_pr), active_ids(head_pr) | active_ids(mq))

    def test_wave1c_transient_ruleset_outage_full_fallback_vs_reduced_fail_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            root_dir = Path(directory)
            repo = self._init_temp_repo(root_dir / "repo")
            base = scope.git(repo, "rev-parse", "HEAD").decode().strip()

            scope.git(repo, "checkout", "-qb", "rust-change", base)
            target = repo / "core/engine/src/lib.rs"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("pub fn resilient() -> u32 { 42 }\n")
            scope.git(repo, "add", "core/engine/src/lib.rs")
            scope.git(repo, "commit", "-qm", "rust change")
            rust_head = scope.git(repo, "rev-parse", "HEAD").decode().strip()
            rust_merge = self.merge_checkout(repo, base, rust_head)

            headgreen_rules = copy.deepcopy(self.queue_rules())
            headgreen_rules[3]["parameters"]["grouping_strategy"] = "HEADGREEN"
            base_detail = {
                **self.queue_detail(),
                "rules": [
                    {k: v for k, v in r.items() if k in ("type", "parameters")}
                    for r in headgreen_rules
                ],
            }
            unknown_bypass_detail = {k: v for k, v in base_detail.items() if k != "bypass_actors"}

            pr_event = root_dir / "pr-event.json"
            pr_event.write_text(
                json.dumps(
                    {
                        "pull_request": {
                            "number": 42,
                            "base": {
                                "sha": base,
                                "ref": "main",
                                "repo": {"full_name": "owner/repo", "id": 101},
                            },
                            "head": {
                                "sha": rust_head,
                                "repo": {"full_name": "owner/repo", "id": 101, "fork": False},
                            },
                        }
                    }
                )
            )
            push_event = root_dir / "push-event.json"
            push_event.write_text(json.dumps({"before": base, "after": rust_merge}))

            pr_base_env = {
                **self.pr_environment(pr_event, rust_merge),
                "MERGE_QUEUE_RULES": json.dumps(headgreen_rules),
                "MERGE_QUEUE_RULESET": json.dumps(unknown_bypass_detail),
            }
            push_base_env = {
                "GITHUB_EVENT_PATH": str(push_event),
                "GITHUB_EVENT_NAME": "push",
                "GITHUB_REPOSITORY": "owner/repo",
                "GITHUB_REF": "refs/heads/main",
                "GITHUB_SHA": rust_merge,
                "MERGE_QUEUE_RULES": json.dumps(headgreen_rules),
                "MERGE_QUEUE_RULESET": json.dumps(unknown_bypass_detail),
            }

            def run_gate(plan, workflow, env, *, plan_file, extra_args, reports_dir):
                active_groups = {
                    i["group"]
                    for i in plan["items"]
                    if i.get("executionTier", "pr-push") == "pr-push"
                }
                full_container = scope.plan_requires_full_container(
                    plan, env.get("GITHUB_EVENT_NAME")
                )
                needs = {}
                for job, groups in scope.JOB_GROUPS[workflow].items():
                    if job in {"container", "container-full"}:
                        selected = bool(groups & active_groups) and (
                            (job == "container-full") == full_container
                        )
                    else:
                        selected = groups is None or bool(groups & active_groups)
                    needs[job] = {"result": "success" if selected else "skipped"}
                gate_env = {
                    **env,
                    "GITHUB_RUN_ID": "run",
                    "GITHUB_RUN_ATTEMPT": "2",
                    "NEEDS_JSON": json.dumps(needs),
                }
                out = io.StringIO()
                with (
                    patch.dict(os.environ, gate_env),
                    patch.object(gate, "ROOT", repo),
                    patch.object(
                        sys,
                        "argv",
                        [
                            "ci-gate.py",
                            "--local-macos",
                            "--workflow",
                            workflow,
                            "--plan-file",
                            str(plan_file),
                            "--expected-plan-hash",
                            plan["planHash"],
                            *extra_args,
                            "--reports",
                            str(reports_dir),
                        ],
                    ),
                    contextlib.redirect_stdout(out),
                ):
                    rc = gate.main()
                return rc, json.loads(out.getvalue())

            def write_reports(plan, workflow, tag):
                _, reports = self.gate_fixture(workflow=workflow, plan=plan)
                reports_dir = root_dir / f"reports-{tag}-{workflow}"
                reports_dir.mkdir()
                for idx, report in enumerate(reports):
                    (reports_dir / f"r-{idx}").mkdir()
                    (reports_dir / f"r-{idx}/report.json").write_text(json.dumps(report))
                return reports_dir

            # 方向 1：plan 时 Rulesets detail API 瞬断（全量回落）-> gate 时 API 恢复，PR 与 push(main) 双门禁均须通过。
            for label, healthy_env in (("pull_request", pr_base_env), ("push_main", push_base_env)):
                outage_env = {**healthy_env, "MERGE_QUEUE_RULESET": "{}"}
                with patch.dict(os.environ, outage_env):
                    full_plan = scope.repository_plan(
                        repo,
                        local_macos=True,
                        merge_queue_linux_tiering=True,
                        slim_main_push=True,
                    )
                self.assertEqual(full_plan["tiering"]["tier"], "local-macos")
                self.assertFalse(full_plan["tiering"]["enabled"])
                self.assertEqual(full_plan["tiering"]["fallbackReason"], "ruleset-unavailable")
                self.assertTrue(all(i["executionTier"] == "pr-push" for i in full_plan["items"]))

                # 确认 API 恢复后独立重算出的原始哈希确实不同（复现原 P1-2 条件）。
                with patch.dict(os.environ, healthy_env):
                    recovered_plan = scope.repository_plan(repo, local_macos=True)
                self.assertNotEqual(full_plan["planHash"], recovered_plan["planHash"])

                plan_file = root_dir / f"full-{label}.json"
                plan_file.write_text(json.dumps(full_plan))
                for workflow in ("verify", "gui"):
                    reports_dir = write_reports(full_plan, workflow, f"full-{label}")
                    with self.subTest(
                        direction="outage-to-recovery", event=label, workflow=workflow
                    ):
                        rc, payload = run_gate(
                            full_plan,
                            workflow,
                            healthy_env,
                            plan_file=plan_file,
                            extra_args=(),
                            reports_dir=reports_dir,
                        )
                        self.assertEqual(rc, 0, payload["failures"])
                        self.assertEqual(payload["planHash"], full_plan["planHash"])

                    # 篡改全量计划中的任何检查项（即使重算嵌入 planHash）仍必须 fail-closed。
                    tampered = copy.deepcopy(full_plan)
                    tampered["items"] = [i for i in tampered["items"] if i["id"] != "format"]
                    tampered["planHash"] = scope.canonical_plan_hash(tampered)
                    tampered_file = root_dir / f"tampered-{label}-{workflow}.json"
                    tampered_file.write_text(json.dumps(tampered))
                    rc_tampered, payload_tampered = run_gate(
                        tampered,
                        workflow,
                        healthy_env,
                        plan_file=tampered_file,
                        extra_args=(),
                        reports_dir=reports_dir,
                    )
                    self.assertEqual(rc_tampered, 1)
                    self.assertTrue(
                        any(
                            "differs from recomputed planHash" in f
                            for f in payload_tampered["failures"]
                        )
                    )

            # 方向 2：plan 时健康（缩减计划 pr-linux / main-cache-warm）-> gate 时 API 故障/证明丢失，双门禁均须 fail-closed。
            for label, healthy_env, expected_tier, gate_flag in (
                ("pull_request", pr_base_env, "pr-linux", "--merge-queue-linux-tiering"),
                ("push_main", push_base_env, "main-cache-warm", "--slim-main-push"),
            ):
                with patch.dict(os.environ, healthy_env):
                    reduced_plan = scope.repository_plan(
                        repo,
                        local_macos=True,
                        merge_queue_linux_tiering=(label == "pull_request"),
                        slim_main_push=(label == "push_main"),
                    )
                self.assertEqual(reduced_plan["tiering"]["tier"], expected_tier)
                self.assertTrue(reduced_plan["tiering"]["enabled"])
                plan_file = root_dir / f"reduced-{label}.json"
                plan_file.write_text(json.dumps(reduced_plan))
                outage_env = {**healthy_env, "MERGE_QUEUE_RULESET": "{}"}
                for workflow in ("verify", "gui"):
                    reports_dir = write_reports(reduced_plan, workflow, f"reduced-{label}")
                    with self.subTest(
                        direction="reduced-to-outage", event=label, workflow=workflow
                    ):
                        rc, payload = run_gate(
                            reduced_plan,
                            workflow,
                            outage_env,
                            plan_file=plan_file,
                            extra_args=(gate_flag,),
                            reports_dir=reports_dir,
                        )
                        self.assertEqual(rc, 1)
                        self.assertTrue(
                            any("live queue proof" in err for err in payload["failures"])
                        )
                        # 即使省去缩减参数，缩减计划也绝不能走全量诊断宽容路径。
                        rc_no_flag, payload_no_flag = run_gate(
                            reduced_plan,
                            workflow,
                            outage_env,
                            plan_file=plan_file,
                            extra_args=(),
                            reports_dir=reports_dir,
                        )
                        self.assertEqual(rc_no_flag, 1)
                        self.assertTrue(
                            any(
                                "differs from recomputed planHash" in err
                                for err in payload_no_flag["failures"]
                            )
                        )

    def test_wave2a_unified_linux_core_build_sharing_and_top_level_gui_gate(self):
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text()
        gui_text = (ROOT / ".github/workflows/gui.yml").read_text()

        # 1. ci.yml 顶层同时声明 Ruleset 29554267 所需的精确检查名 `Linux checks and container Runtime` 与 `GUI gate`，
        #    不经 workflow_call 包装 GUI gate（防止被加上 `<caller> / <callee>` 前缀破坏规则集）。
        job_blocks = {}
        matches = list(re.finditer(r"^  ([a-z0-9-]+):\n", ci_text, re.MULTILINE))
        for idx, match in enumerate(matches):
            start = match.end()
            end = matches[idx + 1].start() if idx + 1 < len(matches) else len(ci_text)
            job_blocks[match.group(1)] = ci_text[start:end]

        self.assertIn("name: Linux checks and container Runtime\n", job_blocks["linux"])
        self.assertIn("name: GUI gate\n", job_blocks["gate"])
        self.assertNotIn("uses:", job_blocks["gate"].split("steps:", 1)[0])
        self.assertNotIn("gui-linux-core-build", job_blocks)

        # 2. 唯一 Linux Core 生产者：ci.yml 中只有 linux-rust-build 产出 linux-core-build-${run_id}，
        #    Verify 与 GUI 全部 Linux Core 消费者（含 domain-relay-contracts）均复用同一产物并校验 linux_core_manifest_sha256。
        self.assertEqual(ci_text.count("name: linux-core-build-${{ github.run_id }}"), 10)
        self.assertNotIn("linux-gui-core-build-", ci_text)
        producer = job_blocks["linux-rust-build"]
        self.assertIn(
            "needs.plan.outputs.verify_build == 'true' || needs.plan.outputs.gui_web_core_build == 'true'",
            producer,
        )
        self.assertIn("--groups verify-build --item verify-core-build", producer)
        self.assertIn(
            '--groups gui-web-core-build "${preflight_args[@]}" --output target/ci/checks/gui-linux-core-build',
            producer,
        )
        # Verify 已在同一 job 构建/恢复 Core 时，GUI 回执步骤必须向 ci-preflight 传入 --core-cache-verify-only，
        # 严禁因归档校验失败或 build-info 超时静默回退触发第二次 make build；GUI-only 路径保留 fallback。
        gui_core_step = producer.split("id: build-gui-core\n", 1)[1].split(
            "id: finalize-linux-core\n", 1
        )[0]
        self.assertIn("VERIFY_BUILD: ${{ needs.plan.outputs.verify_build }}", gui_core_step)
        self.assertIn('if [ "$VERIFY_BUILD" = "true" ]; then', gui_core_step)
        self.assertIn("preflight_args+=(--core-cache-verify-only)", gui_core_step)

        # 验证 ci-preflight.run_plan 在 core_cache_verify_only=True 时自动追加 --verify-only，False 时保持 fallback。
        gui_core_plan, _ = self.gate_fixture(
            workflow="gui", paths=("clients/gui/renderer/src/App.tsx",)
        )
        gui_core_item = next(i for i in gui_core_plan["items"] if i["id"] == "gui-linux-core-build")
        with tempfile.TemporaryDirectory() as pf_dir:
            pf_root = Path(pf_dir)
            (pf_root / "target/debug").mkdir(parents=True)
            for name in (
                "areal",
                "areal-runtime",
                "areal-runtime-fs",
                "areal-runtime-reaper",
            ):
                (pf_root / "target/debug" / name).write_text("bin")
            for verify_only_flag, expect_flag in ((True, True), (False, False)):
                observed_cmds = []

                def fake_runner(cmd, cwd=None, env=None):
                    observed_cmds.append(list(cmd))
                    return subprocess.CompletedProcess(cmd, 0)

                report = preflight.run_plan(
                    gui_core_plan,
                    pf_root,
                    [gui_core_item],
                    pf_root / f"out-{verify_only_flag}",
                    runner=fake_runner,
                    capability_probe=lambda *_: set(gui_core_item["requires"]),
                    input_probe=lambda: gui_core_plan["source"]["inputHash"],
                    platform="linux",
                    core_cache_verify_only=verify_only_flag,
                )
                self.assertEqual(report["status"], "passed")
                self.assertEqual(len(observed_cmds), 1)
                self.assertEqual("--verify-only" in observed_cmds[0], expect_flag)
        self.assertIn(
            "name: ci-checks-${{ github.run_id }}-${{ github.run_attempt }}-linux-rust-build",
            producer,
        )
        self.assertIn(
            "name: ci-checks-gui-${{ github.run_id }}-${{ github.run_attempt }}-gui-linux-core-build",
            producer,
        )
        # 仅在 Core 缓存未命中时恢复 2.3 GiB sccache，GUI-only 路径可 15-20s 恢复 prebuilt Core 而不等待 Rust lint/nextest。
        self.assertIn("if: steps.core-cache-restore.outputs.cache-hit != 'true'", producer)
        for consumer in (
            "gui-web-core",
            "gui-web-core-shadow",
            "linux-core-contracts",
            "relay-contracts",
        ):
            block = job_blocks[consumer]
            self.assertIn("needs: [plan, gui-linux-build, linux-rust-build]", block)
            self.assertIn("name: linux-core-build-${{ github.run_id }}", block)
            self.assertIn(
                '--expected-manifest-sha256 "${{ needs.linux-rust-build.outputs.linux_core_manifest_sha256 }}"',
                block,
            )
            self.assertIn("core-cache.py verify-artifact", block)

        # 3. Verify 与 GUI 门禁报告命名空间严格隔离（ci-checks-${run_id}-* vs ci-checks-gui-${run_id}-*），
        #    避免同 run 内下载互相污染；且 ci-gate.py 接受两种命名并按 slot 取最新 attempt。
        self.assertIn("pattern: ci-checks-${{ github.run_id }}-*", job_blocks["linux"])
        self.assertIn("pattern: ci-checks-gui-${{ github.run_id }}-*", job_blocks["gate"])
        gui_gate_needs = set(
            re.search(r"needs:\s*\[([^\]]+)\]", job_blocks["gate"])
            .group(1)
            .replace(" ", "")
            .split(",")
        )
        self.assertEqual(gui_gate_needs, set(scope.UNIFIED_GUI_JOB_GROUPS))
        self.assertIn("--workflow gui --unified-ci", job_blocks["gate"])

        # 4. gui.yml 仅保留手动 workflow_dispatch（零 PR/MQ/push/schedule 重复触发）且保留 macOS 诊断/qualification。
        gui_on = gui_text.split("on:\n", 1)[1].split("\npermissions:", 1)[0]
        self.assertIn("workflow_dispatch:", gui_on)
        for event in ("pull_request:", "merge_group:", "push:", "schedule:"):
            self.assertNotIn(event, gui_on)
        self.assertIn("macos_diagnostic:", gui_on)
        self.assertIn("qualification:", gui_on)

        # 5. 端到端验证：Rust merge_group、GUI-only merge_group、pr-linux 与 main-cache-warm 在统一 ci.yml 布局下
        #    均通过 Verify 与 GUI gate 校验，且 ci-checks-gui-<run>-<attempt>-<slot> 解析与 fail-closed 完整生效。
        with tempfile.TemporaryDirectory() as directory:
            root_dir = Path(directory)
            repo = self._init_temp_repo(root_dir / "repo")
            base = scope.git(repo, "rev-parse", "HEAD").decode().strip()

            headgreen_rules = copy.deepcopy(self.queue_rules())
            headgreen_rules[3]["parameters"]["grouping_strategy"] = "HEADGREEN"
            unknown_bypass_detail = {
                k: v
                for k, v in {
                    **self.queue_detail(),
                    "rules": [
                        {k: v for k, v in r.items() if k in ("type", "parameters")}
                        for r in headgreen_rules
                    ],
                }.items()
                if k != "bypass_actors"
            }

            def commit_branch(branch, rel_path, content):
                scope.git(repo, "checkout", "-qb", branch, base)
                target = repo / rel_path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content)
                scope.git(repo, "add", rel_path)
                scope.git(repo, "commit", "-qm", branch)
                return scope.git(repo, "rev-parse", "HEAD").decode().strip()

            def run_unified_gates(plan, event_env, *, extra_args=(), tag="case"):
                plan_file = root_dir / f"plan-{tag}.json"
                plan_file.write_text(json.dumps(plan))
                active_groups = {
                    i["group"]
                    for i in plan["items"]
                    if i.get("executionTier", "pr-push") == "pr-push"
                }
                full_container = scope.plan_requires_full_container(
                    plan, event_env.get("GITHUB_EVENT_NAME")
                )
                for workflow, unified_ci, prefix, job_map in (
                    ("verify", False, "ci-checks-run-2-", scope.JOB_GROUPS["verify"]),
                    ("gui", True, "ci-checks-gui-run-2-", scope.UNIFIED_GUI_JOB_GROUPS),
                ):
                    _, reports = self.gate_fixture(workflow=workflow, plan=plan)
                    reports_dir = root_dir / f"reports-{tag}-{workflow}"
                    reports_dir.mkdir()
                    for idx, report in enumerate(reports):
                        slot = reports_dir / f"{prefix}slot{idx}"
                        slot.mkdir()
                        (slot / "report.json").write_text(json.dumps(report))
                    needs = {}
                    for job, groups in job_map.items():
                        if job in {"container", "container-full"}:
                            selected = bool(groups & active_groups) and (
                                (job == "container-full") == full_container
                            )
                        else:
                            selected = groups is None or bool(groups & active_groups)
                        needs[job] = {"result": "success" if selected else "skipped"}
                    argv = [
                        "ci-gate.py",
                        "--local-macos",
                        "--workflow",
                        workflow,
                        *(["--unified-ci"] if unified_ci else []),
                        "--plan-file",
                        str(plan_file),
                        "--expected-plan-hash",
                        plan["planHash"],
                        *extra_args,
                        "--reports",
                        str(reports_dir),
                    ]
                    out = io.StringIO()
                    with (
                        patch.dict(
                            os.environ,
                            {
                                **event_env,
                                "GITHUB_RUN_ID": "run",
                                "GITHUB_RUN_ATTEMPT": "2",
                                "NEEDS_JSON": json.dumps(needs),
                            },
                        ),
                        patch.object(gate, "ROOT", repo),
                        patch.object(sys, "argv", argv),
                        contextlib.redirect_stdout(out),
                    ):
                        rc = gate.main()
                    payload = json.loads(out.getvalue())
                    self.assertEqual(rc, 0, (tag, workflow, payload["failures"]))

            # 5a. Rust merge_group：linux-rust-build 同时满足 Verify 与 GUI，双门禁全通过。
            rust_head = commit_branch(
                "rust-mq", "core/engine/src/lib.rs", "pub fn a() -> u32 { 1 }\n"
            )
            rust_merge = self.merge_checkout(repo, base, rust_head)
            mg_event = root_dir / "mg-rust.json"
            mg_event.write_text(
                json.dumps({"merge_group": {"base_sha": base, "head_sha": rust_merge}})
            )
            rust_mg_env = {
                "GITHUB_EVENT_PATH": str(mg_event),
                "GITHUB_EVENT_NAME": "merge_group",
                "GITHUB_REPOSITORY": "owner/repo",
                "GITHUB_REF": "refs/heads/gh-readonly-queue/main/pr-1",
                "GITHUB_SHA": rust_merge,
            }
            with patch.dict(os.environ, rust_mg_env):
                rust_mg_plan = scope.repository_plan(repo, local_macos=True)
            active_rust_mg = {i["group"] for i in rust_mg_plan["items"]}
            self.assertTrue({"verify-build", "gui-web-core-build"} <= active_rust_mg)
            run_unified_gates(rust_mg_plan, rust_mg_env, tag="rust-mq")

            # 5b. GUI-only merge_group：linux-rust-build 仅执行 gui-web-core-build 恢复，无 Rust nextest/lint，双门禁全通过。
            gui_head = commit_branch(
                "gui-mq", "clients/gui/renderer/src/App.tsx", "export const x = 1;\n"
            )
            gui_merge = self.merge_checkout(repo, base, gui_head)
            mg_gui_event = root_dir / "mg-gui.json"
            mg_gui_event.write_text(
                json.dumps({"merge_group": {"base_sha": base, "head_sha": gui_merge}})
            )
            gui_mg_env = {
                "GITHUB_EVENT_PATH": str(mg_gui_event),
                "GITHUB_EVENT_NAME": "merge_group",
                "GITHUB_REPOSITORY": "owner/repo",
                "GITHUB_REF": "refs/heads/gh-readonly-queue/main/pr-2",
                "GITHUB_SHA": gui_merge,
            }
            with patch.dict(os.environ, gui_mg_env):
                gui_mg_plan = scope.repository_plan(repo, local_macos=True)
            active_gui_mg = {i["group"] for i in gui_mg_plan["items"]}
            self.assertIn("gui-web-core-build", active_gui_mg)
            self.assertFalse(
                active_gui_mg
                & {"verify-build", "verify-tests", "verify-native-schema", "container"}
            )
            run_unified_gates(gui_mg_plan, gui_mg_env, tag="gui-mq")

            # 5c. pr-linux 与 main-cache-warm 在统一 GUI gate 布局下完全保留 Wave 1C 分层。
            scope.git(repo, "checkout", "--quiet", "--detach", rust_merge)
            pr_event = root_dir / "pr-rust.json"
            pr_event.write_text(
                json.dumps(
                    {
                        "pull_request": {
                            "number": 42,
                            "base": {
                                "sha": base,
                                "ref": "main",
                                "repo": {"full_name": "owner/repo", "id": 101},
                            },
                            "head": {
                                "sha": rust_head,
                                "repo": {"full_name": "owner/repo", "id": 101, "fork": False},
                            },
                        }
                    }
                )
            )
            pr_env = {
                **self.pr_environment(pr_event, rust_merge),
                "MERGE_QUEUE_RULES": json.dumps(headgreen_rules),
                "MERGE_QUEUE_RULESET": json.dumps(unknown_bypass_detail),
            }
            with patch.dict(os.environ, pr_env):
                pr_plan = scope.repository_plan(
                    repo, local_macos=True, merge_queue_linux_tiering=True
                )
            self.assertEqual(pr_plan["tiering"]["tier"], "pr-linux")
            run_unified_gates(
                pr_plan, pr_env, extra_args=("--merge-queue-linux-tiering",), tag="pr-linux"
            )

            push_event = root_dir / "push-rust.json"
            push_event.write_text(json.dumps({"before": base, "after": rust_merge}))
            push_env = {
                "GITHUB_EVENT_PATH": str(push_event),
                "GITHUB_EVENT_NAME": "push",
                "GITHUB_REPOSITORY": "owner/repo",
                "GITHUB_REF": "refs/heads/main",
                "GITHUB_SHA": rust_merge,
                "MERGE_QUEUE_RULES": json.dumps(headgreen_rules),
                "MERGE_QUEUE_RULESET": json.dumps(unknown_bypass_detail),
            }
            with patch.dict(os.environ, push_env):
                push_plan = scope.repository_plan(repo, local_macos=True, slim_main_push=True)
            self.assertEqual(push_plan["tiering"]["tier"], "main-cache-warm")
            run_unified_gates(
                push_plan, push_env, extra_args=("--slim-main-push",), tag="main-warm"
            )

            # 5d. --macos-verify-only 在非 workflow_dispatch 事件下必须 fail-closed 拒绝。
            bad_out = io.StringIO()
            with (
                patch.dict(
                    os.environ,
                    {
                        **rust_mg_env,
                        "GITHUB_RUN_ID": "run",
                        "GITHUB_RUN_ATTEMPT": "1",
                        "NEEDS_JSON": json.dumps(
                            {job: {"result": "skipped"} for job in scope.UNIFIED_GUI_JOB_GROUPS}
                        ),
                    },
                ),
                patch.object(gate, "ROOT", repo),
                patch.object(
                    sys,
                    "argv",
                    [
                        "ci-gate.py",
                        "--local-macos",
                        "--workflow",
                        "gui",
                        "--unified-ci",
                        "--macos-verify-only",
                        "--reports",
                        str(root_dir / "empty-diag"),
                    ],
                ),
                contextlib.redirect_stdout(bad_out),
            ):
                self.assertEqual(gate.main(), 1)
            self.assertTrue(
                any(
                    "macos-verify-only" in err for err in json.loads(bad_out.getvalue())["failures"]
                )
            )

    def test_item404_pr1a_pr_mq_dedup_skills_narrow_gates_and_pure_rust_gui_deferral(self):
        with tempfile.TemporaryDirectory() as directory:
            root_dir = Path(directory)
            repo = self._init_temp_repo(root_dir / "repo")
            base = scope.git(repo, "rev-parse", "HEAD").decode().strip()

            headgreen_rules = copy.deepcopy(self.queue_rules())
            headgreen_rules[3]["parameters"]["grouping_strategy"] = "HEADGREEN"
            unknown_bypass_detail = {
                k: v
                for k, v in {
                    **self.queue_detail(),
                    "rules": [
                        {k: v for k, v in r.items() if k in ("type", "parameters")}
                        for r in headgreen_rules
                    ],
                }.items()
                if k != "bypass_actors"
            }

            def paired_pr_and_mq(branch, files):
                scope.git(repo, "checkout", "-qb", branch, base)
                for rel, content in files.items():
                    target = repo / rel
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(content)
                    scope.git(repo, "add", rel)
                scope.git(repo, "commit", "-qm", branch)
                head = scope.git(repo, "rev-parse", "HEAD").decode().strip()
                merge = self.merge_checkout(repo, base, head)
                pr_event = root_dir / f"pr-{branch}.json"
                pr_event.write_text(
                    json.dumps(
                        {
                            "pull_request": {
                                "number": 42,
                                "base": {
                                    "sha": base,
                                    "ref": "main",
                                    "repo": {"full_name": "owner/repo", "id": 101},
                                },
                                "head": {
                                    "sha": head,
                                    "repo": {"full_name": "owner/repo", "id": 101, "fork": False},
                                },
                            }
                        }
                    )
                )
                pr_env = {
                    **self.pr_environment(pr_event, merge),
                    "MERGE_QUEUE_RULES": json.dumps(headgreen_rules),
                    "MERGE_QUEUE_RULESET": json.dumps(unknown_bypass_detail),
                }
                with patch.dict(os.environ, pr_env):
                    pr_plan = scope.repository_plan(
                        repo, local_macos=True, merge_queue_linux_tiering=True
                    )
                mg_event = root_dir / f"mg-{branch}.json"
                mg_event.write_text(
                    json.dumps({"merge_group": {"base_sha": base, "head_sha": merge}})
                )
                mg_env = {
                    **pr_env,
                    "GITHUB_EVENT_PATH": str(mg_event),
                    "GITHUB_EVENT_NAME": "merge_group",
                    "GITHUB_REF": "refs/heads/gh-readonly-queue/main/pr-88",
                }
                with patch.dict(os.environ, mg_env):
                    mg_plan = scope.repository_plan(
                        repo, local_macos=True, merge_queue_linux_tiering=True
                    )
                return pr_plan, pr_env, mg_plan, mg_env

            def run_unified_gui_gate(plan, pr_env, tag):
                plan_file = root_dir / f"plan-{tag}.json"
                plan_file.write_text(json.dumps(plan))
                active_groups = {
                    i["group"] for i in plan["items"] if i["executionTier"] == "pr-push"
                }
                _, reports = self.gate_fixture(workflow="gui", plan=plan)
                reports_dir = root_dir / f"reports-{tag}"
                reports_dir.mkdir()
                for idx, report in enumerate(reports):
                    slot = reports_dir / f"ci-checks-gui-run-2-slot{idx}"
                    slot.mkdir()
                    (slot / "report.json").write_text(json.dumps(report))
                needs = {
                    job: {
                        "result": "success"
                        if groups is None or (groups & active_groups)
                        else "skipped"
                    }
                    for job, groups in scope.UNIFIED_GUI_JOB_GROUPS.items()
                }
                out = io.StringIO()
                with (
                    patch.dict(
                        os.environ,
                        {
                            **pr_env,
                            "GITHUB_RUN_ID": "run",
                            "GITHUB_RUN_ATTEMPT": "2",
                            "NEEDS_JSON": json.dumps(needs),
                        },
                    ),
                    patch.object(gate, "ROOT", repo),
                    patch.object(
                        sys,
                        "argv",
                        [
                            "ci-gate.py",
                            "--local-macos",
                            "--workflow",
                            "gui",
                            "--unified-ci",
                            "--plan-file",
                            str(plan_file),
                            "--expected-plan-hash",
                            plan["planHash"],
                            "--merge-queue-linux-tiering",
                            "--reports",
                            str(reports_dir),
                        ],
                    ),
                    contextlib.redirect_stdout(out),
                ):
                    rc = gate.main()
                return rc, json.loads(out.getvalue()), needs, reports

            # 1. skills/native-swarm/SKILL.md: hits pr-linux cleanly, zero unknown-path, container-full stays False on PR & MQ.
            skill_pr, _, skill_mg, _ = paired_pr_and_mq(
                "skills-swarm", {"skills/native-swarm/SKILL.md": "# Native Swarm\n"}
            )
            self.assertEqual(skill_pr["tiering"]["tier"], "pr-linux")
            self.assertEqual(skill_pr["fallbackPaths"], [])
            self.assertFalse(scope.plan_requires_full_container(skill_pr, "pull_request"))
            self.assertFalse(scope.plan_requires_full_container(skill_mg, "merge_group"))
            self.assertEqual(skill_mg["selectionMode"], "diff")
            self.assertEqual(skill_mg["fallbackPaths"], [])
            self.assertTrue(
                {i["id"] for i in skill_pr["items"] if i["executionTier"] == "merge-queue"}
                <= {i["id"] for i in skill_mg["items"] if i["executionTier"] == "pr-push"}
            )

            # 2. Local-only dev/macOS scripts and non-gate GUI test files stay on pr-linux instead of gate-change.
            for branch, rel, body in (
                ("local-cargo", "scripts/local-cargo.py", "# local helper\n"),
                ("nsh-pack", "scripts/nsh-fast-pack.mjs", "// local pack\n"),
                (
                    "gui-sched-test",
                    "clients/gui/scripts/schedules-host.test.mjs",
                    "// test update\n",
                ),
            ):
                with self.subTest(local_script=branch):
                    pr_plan, _, mg_plan, _ = paired_pr_and_mq(branch, {rel: body})
                    self.assertEqual(pr_plan["tiering"]["tier"], "pr-linux")
                    self.assertIsNone(pr_plan["tiering"]["fallbackReason"])
                    self.assertFalse(scope.plan_requires_full_container(mg_plan, "merge_group"))
                    self.assertTrue(
                        {i["id"] for i in pr_plan["items"] if i["executionTier"] == "merge-queue"}
                        <= {i["id"] for i in mg_plan["items"] if i["executionTier"] == "pr-push"}
                    )

            # 3. Lockfile bumps stay on pr-linux while keeping host-protocol / gui-linux-build / gui-unit active on PR and full on MQ.
            for branch, rel, body in (
                ("root-lock", "package-lock.json", '{"lockfileVersion": 3}\n'),
                ("gui-lock", "clients/gui/pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
            ):
                with self.subTest(lockfile=branch):
                    pr_plan, _, mg_plan, _ = paired_pr_and_mq(branch, {rel: body})
                    self.assertEqual(pr_plan["tiering"]["tier"], "pr-linux")
                    pr_by_id = {i["id"]: i for i in pr_plan["items"]}
                    for active_id in ("host-protocol", "portable:desktop", "gui-unit"):
                        self.assertEqual(pr_by_id[active_id]["executionTier"], "pr-push", active_id)
                    self.assertEqual(pr_by_id["gui-portable"]["executionTier"], "merge-queue")
                    self.assertTrue(
                        {i["id"] for i in pr_plan["items"] if i["executionTier"] == "merge-queue"}
                        <= {i["id"] for i in mg_plan["items"] if i["executionTier"] == "pr-push"}
                    )

            # 4. Pure-Rust core/host PR: keeps fast host-protocol on PR, defers ALL GUI jobs to merge_group,
            #    and emits green GUI gate with zero GUI job runs and complete deferredToMergeQueue evidence.
            host_pr, host_env, host_mg, _ = paired_pr_and_mq(
                "pure-rust-host", {"core/host/src/server.rs": "pub fn serve() {}\n"}
            )
            self.assertEqual(host_pr["tiering"]["tier"], "pr-linux")
            host_by_id = {i["id"]: i for i in host_pr["items"]}
            self.assertEqual(host_by_id["host-protocol"]["executionTier"], "pr-push")
            self.assertEqual(host_by_id["rust-lint"]["executionTier"], "pr-push")
            for gui_id in (
                "gui-health",
                "portable:desktop",
                "portable:renderer",
                "gui-check",
                "gui-unit",
                "gui-portable",
                "linux-core-contracts",
                "relay-contracts",
            ):
                self.assertEqual(host_by_id[gui_id]["executionTier"], "merge-queue", gui_id)
            rc, payload, needs, reports = run_unified_gui_gate(host_pr, host_env, "pure-rust-host")
            self.assertEqual(rc, 0, payload["failures"])
            self.assertEqual(reports, [])
            self.assertEqual(needs["plan"]["result"], "success")
            for job in (
                "gui-health",
                "gui-linux-build",
                "gui-portable",
                "gui-unit",
                "gui-browser",
                "linux-rust-build",
                "gui-web-core",
                "linux-core-contracts",
                "relay-contracts",
            ):
                self.assertEqual(needs[job]["result"], "skipped", job)
            deferred_gui_ids = {entry["id"] for entry in payload["deferredToMergeQueue"]}
            self.assertTrue(
                {"gui-health", "portable:desktop", "gui-check", "gui-unit", "gui-portable"}
                <= deferred_gui_ids
            )
            mg_active_ids = {i["id"] for i in host_mg["items"] if i["executionTier"] == "pr-push"}
            self.assertLessEqual(deferred_gui_ids, mg_active_ids)

            # 5. Forged plan attempting to defer GUI fast checks on a GUI-touching PR must fail closed in ci-gate.
            gui_pr, _, _, _ = paired_pr_and_mq(
                "gui-forged", {"clients/gui/renderer/src/Messages.tsx": "export const x = 3;\n"}
            )
            forged_gui = copy.deepcopy(gui_pr)
            for item in forged_gui["items"]:
                if item["group"] in scope.DEFERRED_LINUX_NON_GUI_GROUPS:
                    item["executionTier"] = "merge-queue"
            forged_gui["tiering"]["deferredGroups"] = sorted(
                {i["group"] for i in forged_gui["items"] if i["executionTier"] == "merge-queue"}
            )
            with patch.object(gate, "ROOT", repo):
                self.assertFalse(gate.tiering_permitted(forged_gui, event_name="pull_request"))

            # 6. Indirect blocking gate/policy/verification scripts (standalone or paired with Host code)
            #    must fail closed with gate-change, defer zero IDs, and reject forced pr-linux plans.
            for branch, files in (
                (
                    "gate-workbench-boundary",
                    {"clients/gui/scripts/workbench-boundary.mjs": "// edited checker\n"},
                ),
                (
                    "gate-verification-helper",
                    {"scripts/verification.py": "# edited verification helper\n"},
                ),
                (
                    "gate-fault-isolation-host",
                    {
                        "scripts/check-fault-isolation-gates.py": "# edited policy\n",
                        "core/host/src/server.rs": "pub fn serve() {}\n",
                    },
                ),
                (
                    "gate-check-docs-host",
                    {
                        "scripts/check-docs.py": "# edited doc policy\n",
                        "core/host/src/server.rs": "pub fn serve() {}\n",
                    },
                ),
            ):
                with self.subTest(indirect_gate=branch):
                    pr_plan, _, _, _ = paired_pr_and_mq(branch, files)
                    self.assertFalse(pr_plan["tiering"]["enabled"])
                    self.assertEqual(pr_plan["tiering"]["tier"], "local-macos")
                    self.assertEqual(pr_plan["tiering"]["fallbackReason"], "gate-change")
                    self.assertEqual(pr_plan["tiering"]["deferredGroups"], [])
                    self.assertEqual(
                        [i["id"] for i in pr_plan["items"] if i["executionTier"] == "merge-queue"],
                        [],
                    )
                    forged_gate = copy.deepcopy(pr_plan)
                    deferrable = [
                        i
                        for i in forged_gate["items"]
                        if scope.is_linux_deferred_item(i, forged_gate["paths"])
                    ]
                    self.assertTrue(deferrable)
                    for item in deferrable:
                        item["executionTier"] = "merge-queue"
                    deferred_items = sorted(
                        i["id"] for i in deferrable if i["id"] in scope.DEFERRED_LINUX_ITEM_IDS
                    )
                    forged_gate["tiering"] = {
                        **forged_gate["tiering"],
                        "enabled": True,
                        "tier": "pr-linux",
                        "deferredGroups": sorted({i["group"] for i in deferrable}),
                        **({"deferredItems": deferred_items} if deferred_items else {}),
                        "reason": "pr-linux",
                        "fallbackReason": None,
                    }
                    with patch.object(gate, "ROOT", repo):
                        self.assertFalse(
                            gate.tiering_permitted(forged_gate, event_name="pull_request")
                        )


class PreflightExecution(unittest.TestCase):
    """Exercise Make recipes while replacing only heavyweight external tools."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        shutil.copy2(ROOT / "Makefile", self.root / "Makefile")
        (self.root / "clients/gui").mkdir(parents=True)
        (self.root / "scripts").mkdir()
        for name in (
            "ci-preflight.py",
            "check-changed.py",
            "ci-scope.py",
            "check-journeys.py",
            "verification-evidence.py",
            "local-cargo.py",
            "desktop-schemas.py",
        ):
            shutil.copy2(ROOT / "scripts" / name, self.root / "scripts" / name)
        (self.root / "scripts/ci-fingerprint.py").write_text("print('{}')\n")
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "commands.jsonl"
        tool = self.bin / "tool"
        tool.write_text(
            f"#!{sys.executable}\n"
            "import json, os, pathlib, sys\n"
            "with open(os.environ['COMMAND_LOG'], 'a') as log:\n"
            " log.write(json.dumps({'tool': pathlib.Path(sys.argv[0]).name, "
            "'args': sys.argv[1:], 'base': os.environ.get('AREAL_DESIGN_BASE'), "
            "'core': os.environ.get('AREAL_CORE_BIN'), 'runtimeBin': os.environ.get('AREAL_TEST_BIN_DIR')}) + '\\n')\n"
            "if sys.argv[1:2] in (['scripts/ci-preflight.py'], ['scripts/local-cargo.py']):\n"
            " os.execv(sys.executable, [sys.executable, *sys.argv[1:]])\n"
            "sys.exit(43 if os.environ.get('FAIL_ARG') and "
            "os.environ['FAIL_ARG'] in sys.argv[1:] else 0)\n"
        )
        tool.chmod(0o755)
        for name in (
            "cargo",
            "uv",
            "npm",
            "pnpm",
            "node",
            "python3",
            "actionlint",
        ):
            (self.bin / name).symlink_to(tool)
        self.environment = {
            **os.environ,
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
            "COMMAND_LOG": str(self.log),
            # 此夹具使用自有假 Core，不能继承真实 pre-push 的固定产物路径。
            "AREAL_CORE_BIN": "",
            # 夹具只验证 Make 编排与环境变量透传，不探测宿主 sccache 也不写入宿主缓存目录。
            "AREAL_DISABLE_SCCACHE": "1",
        }
        self.git("init", "-q")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "user.name", "Fixture")
        self.git("add", "Makefile")
        self.git("commit", "-qm", "fixture base")
        self.base = self.git("rev-parse", "HEAD").strip()
        self.comparison = self.git(
            "commit-tree", f"{self.base}^{{tree}}", "-p", self.base, "-m", "target branch"
        ).strip()
        (self.root / "head-only").write_text("current branch")
        self.git("add", "head-only")
        self.git("commit", "-qm", "current branch")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, text=True)

    def make(self, target, *args, **env):
        return subprocess.run(
            ["make", target, *args],
            cwd=self.root,
            env={**self.environment, **env},
            capture_output=True,
            text=True,
        )

    def calls(self):
        return (
            [json.loads(line) for line in self.log.read_text().splitlines()]
            if self.log.exists()
            else []
        )

    def test_workspace_tests_require_build_and_receive_runtime_directory(self):
        result = self.make("test", AREAL_TEST_BIN_DIR="")
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.calls()
        build = next(
            i for i, row in enumerate(calls) if row["tool"] == "cargo" and "build" in row["args"]
        )
        tests = next(
            i for i, row in enumerate(calls) if row["tool"] == "cargo" and "test" in row["args"]
        )
        self.assertLess(build, tests)
        self.assertEqual(calls[tests]["runtimeBin"], str(self.root.resolve() / "target/debug"))
        self.log.unlink()
        result = self.make("test", FAIL_ARG="build")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(
            any(row["tool"] == "cargo" and "test" in row["args"] for row in self.calls())
        )

    def test_preflight_requires_an_explicit_comparison_base_before_running_tools(self):
        result = self.make("ci-preflight", "CI_BASE=")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("CI_BASE", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_fixed_core_must_match_freshly_built_bytes(self):
        built = self.root / "target/debug/areal"
        built.parent.mkdir(parents=True)
        shutil.copy2(self.bin / "tool", built)
        fixed = self.bin / "fixed-areal"
        shutil.copy2(built, fixed)
        from unittest.mock import patch

        with patch.dict(os.environ, {"AREAL_CORE_BIN": str(fixed)}):
            self.assertEqual(preflight.matching_core(self.root), fixed)
            fixed.write_text(fixed.read_text() + "# stale build\n")
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                preflight.matching_core(self.root)

    def test_portable_execution_cannot_inherit_a_core_binary(self):
        from unittest.mock import patch

        with patch.dict(os.environ, {"AREAL_CORE_BIN": "/must-not-use"}):
            env = preflight.environment(
                {"id": "gui-portable", "group": "gui-portable", "requires": []}, self.root
            )
        self.assertNotIn("AREAL_CORE_BIN", env)

    def test_workgroup_smoke_supports_optional_prebuilt_binary(self):
        prebuilt = self.bin / "workgroup-prebuilt"
        prebuilt.symlink_to(self.bin / "tool")
        result = self.make(
            "workgroup-smoke",
            AREAL_PREBUILT_CORE="1",
            AREAL_WORKGROUP_TEST_BIN=str(prebuilt),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.calls()
        self.assertEqual(len(calls), 3)
        self.assertTrue(all(row["tool"] == "workgroup-prebuilt" for row in calls))
        self.assertEqual(
            [row["args"] for row in calls],
            [
                [
                    "real_core_workers_use_private_runtimes_and_final_combination_is_verified",
                    "--ignored",
                    "--exact",
                ],
                [
                    "real_verification_inherits_the_configured_runtime_command_deadline",
                    "--ignored",
                    "--exact",
                ],
                [
                    "real_runtime_checkpoint_settles_writers_and_requires_independent_checks",
                    "--ignored",
                    "--exact",
                ],
            ],
        )
        # 默认未设 AREAL_WORKGROUP_TEST_BIN 时仍保持本地 cargo test 行为。
        self.log.unlink()
        result_default = self.make("workgroup-smoke", AREAL_PREBUILT_CORE="1")
        self.assertEqual(result_default.returncode, 0, result_default.stderr)
        default_calls = self.calls()
        self.assertEqual(len(default_calls), 3)
        self.assertTrue(all(row["tool"] == "cargo" for row in default_calls))


if __name__ == "__main__":
    unittest.main()
