"""回归检查单个直接或间接依赖变更所选择的事故旅程。"""

import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("ci_scope", ROOT / "scripts/ci-scope.py")
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)


class JourneySelection(unittest.TestCase):
    def test_doc_tests_remain_required_independently_of_archive_shards(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        for packages, shards in ((None, 7), ({"areal-engine"}, 4), (set(), 0)):
            with self.subTest(packages=packages):
                plan = scope.build_plan(
                    ["core/engine/src/lib.rs"],
                    {"baseRevision": "base"},
                    manifest,
                    rust_packages=packages,
                )
                docs = [i for i in plan["items"] if i["group"] == "verify-doc-tests"]
                self.assertEqual([i["id"] for i in docs], ["rust-doc-tests"])
                self.assertEqual(docs[0]["platforms"], ["linux"])
                self.assertEqual(
                    docs[0]["command"],
                    "cargo test --doc --locked --workspace --exclude areal-runtime-exec-native".split(),
                )
                self.assertEqual(sum(i["group"] == "verify-tests" for i in plan["items"]), shards)
                self.assertEqual(
                    [i["id"] for i in plan["items"] if i["group"] == "verify-native-schema"],
                    ["schema", "schema-rejection"],
                )

    def test_uds_contracts_are_in_the_native_macos_plan(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        path = "clients/client-transport/src/uds_blocking.rs"
        plan = scope.build_plan([path], {"baseRevision": "base"}, manifest, trusted_pr=True)
        cmd = "cargo test --locked -p areal-client-transport --no-default-features --features uds"
        checks = [i for i in plan["items"] if i["command"] == cmd.split()]
        self.assertEqual([(i["group"], i["platforms"]) for i in checks], [("native", ["darwin"])])

    def test_single_file_diff_requires_journey_checks(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        browser = {
            "gui-regressions": "gui-portable",
            "smoke:test:browser-runtime-ux": "gui-browser",
            "smoke:test:browser-navigation": "smoke",
        }
        reading = {
            "smoke:test:conversation-reading:cold": "gui-browser",
            "smoke:test:reading-ownership-cache": "gui-browser",
        }
        browser_paths = (
            "clients/gui/renderer/src/host-browser/useBrowserLaunch.ts",
            "clients/gui/renderer/src/i18n/messages/browserHost.ts",
            "clients/gui/renderer/src/state/useWorkspacePreview.ts",
            "clients/gui/renderer/src/app-shell/useBrowserWorkspace.ts",
            "core/host/src/browser_service/control.rs",
            "runtime/exec-native/src/bin/areal-browser-worker.rs",
            "packages/browser-automation/src/modeBBroker.ts",
        )
        reading_paths = (
            "clients/gui/renderer/src/host-auxiliary-reads.ts",
            "clients/gui/renderer/src/host-services.ts",
            "clients/gui/renderer/src/TurnUsage.tsx",
            "clients/gui/renderer/src/TurnHookStats.tsx",
        )
        for paths, journey, checks in (
            (browser_paths, "browser-open-recovery", browser),
            (reading_paths, "reading-continuity", reading),
        ):
            for path in paths:
                with self.subTest(path=path):
                    plan = scope.build_plan(
                        [path],
                        {"baseRevision": "base", "revision": "head"},
                        manifest,
                        trusted_pr=True,
                    )
                    expected = [journey]
                    if path.endswith("/app-shell/useBrowserWorkspace.ts"):
                        expected.append("layout-physics")
                    self.assertEqual(plan["affectedJourneys"], expected)
                    self.assertCountEqual(plan["journeyChecks"][journey], checks)
                    for check, group in checks.items():
                        self.assertEqual(
                            [item["group"] for item in plan["items"] if item["id"] == check],
                            [group],
                        )

    def test_layout_probe_preserves_existing_gate_partitions(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())

        def plan():
            return scope.build_plan(
                ["clients/gui/scripts/support/contact-sheet.mjs"],
                {"baseRevision": "base"},
                manifest,
                trusted_pr=True,
                merge_queue_tiering=True,
            )

        # 脚本改动本身要求原生门禁，布局旅程不得额外增加原生分片。
        with patch.object(scope, "select_journeys", return_value=[]):
            before = plan()
        after = plan()
        self.assertEqual(scope.macos_partitions(after), scope.macos_partitions(before))
        self.assertEqual(
            after["journeyChecks"]["layout-physics"],
            ["smoke:test:cockpit-layout", "smoke:test:browser-runtime-ux"],
        )

    def test_ui_move_cannot_silently_drop_geometry_journeys(self):
        required = {"layout-physics", "plugin-detail-geometry", "shell-transitions"}
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())

        def selected(path):
            return set(
                scope.build_plan([path], {"baseRevision": "base"}, manifest)["affectedJourneys"]
            )

        for path in (
            "clients/gui/packages/ui-web/src/components/button/button.tsx",
            "clients/gui/packages/ui-web/src/components/button/variants.css",
            "packages/ui-tokens/src/generated/foundation.css",
        ):
            self.assertTrue(required <= selected(path), path)
        self.assertTrue(
            required.isdisjoint(
                selected("clients/gui/packages/unrelated/src/components/button/button.tsx")
            )
        )

    def test_layout_journey_only_adds_browser_checks(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        checks = ["smoke:test:cockpit-layout", "smoke:test:browser-runtime-ux"]
        for path in (
            "clients/gui/packages/ui-web/src/components/button/button.tsx",
            "packages/ui-tokens/tokens.json",
            "clients/gui/renderer/test-fixtures/cockpit.tsx",
            "clients/gui/design-system/layout-roles-baseline.json",
        ):
            with self.subTest(path=path):
                self.assertFalse(scope.requires_immediate_navigation(path))
                plan = scope.build_plan(
                    [path],
                    {"baseRevision": "base"},
                    manifest,
                    trusted_pr=True,
                    merge_queue_tiering=True,
                )
                self.assertEqual(scope.macos_partitions(plan), [])
                self.assertEqual(plan["journeyChecks"]["layout-physics"], checks)
                self.assertEqual(plan["journeyEvidence"]["layout-physics"]["check"], checks[0])
                browser = [
                    check
                    for shard in scope.browser_matrix(plan)["include"]
                    for check in shard["items"].split(",")
                ]
                for check in checks:
                    self.assertEqual(browser.count(check), 1)
                    self.assertEqual(
                        [item["group"] for item in plan["items"] if item["id"] == check],
                        ["gui-browser"],
                    )
        plan = scope.build_plan(["docs/features.md"], {"baseRevision": "base"}, manifest)
        self.assertFalse(set(checks).intersection(item["id"] for item in plan["items"]))

    def test_oracle_only_diffs_schedule_oracle_escalation_in_plan(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        cmd = "python3 scripts/check-oracle-escalation.py --validate-manifest --base base".split()
        for path in (
            "schemas/client-state-contract-vectors.json",
            "schemas/protected-oracles.json",
            "scripts/check-architecture.py",
            "scripts/check-fault-isolation-gates.py",
            "clients/gui/scripts/host-protocol-conformance.test.mjs",
        ):
            with self.subTest(path=path):
                plan = scope.build_plan([path], {"baseRevision": "base"}, manifest, trusted_pr=True)
                item = {i["id"]: i for i in plan["items"]}["oracle-escalation"]
                self.assertEqual(
                    (item["group"], item.get("requiresComparisonBase"), item["command"]),
                    ("early", True, cmd),
                )
        quiet = scope.build_plan(["docs/features.md"], {"baseRevision": "base"}, manifest)
        self.assertNotIn("oracle-escalation", {item["id"] for item in quiet["items"]})
        # Rust 预言机同时命中 gate-delta 与 oracle-escalation 时，由前者关闭重复通告。
        rust = ["core/engine/tests/fault_isolation.rs"]
        plan = scope.build_plan(rust, {"baseRevision": "base"}, manifest, trusted_pr=True)
        by_id = {i["id"]: i["command"] for i in plan["items"]}
        self.assertEqual(
            (by_id["oracle-escalation"], by_id["gate-delta"][-1]), (cmd, "--no-oracle")
        )

    def test_clients_scope_excludes_nsh_from_gui_and_keeps_shared_consumers(self):
        checks_spec = importlib.util.spec_from_file_location(
            "check_changed", ROOT / "scripts/check-changed.py"
        )
        checks = importlib.util.module_from_spec(checks_spec)
        checks_spec.loader.exec_module(checks)
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())

        # 纯 NSH 改动（含独立 Cargo workspace 下的 Rust/Cargo.toml）只触发 nsh-typecheck，不拉入 GUI 或根仓 verify。
        for path, expect_audit in (
            ("clients/nsh/App.tsx", False),
            ("clients/nsh/ext/areal-nsh-native/src/lib.rs", False),
            ("clients/nsh/ext/areal-nsh-native/Cargo.toml", True),
        ):
            with self.subTest(nsh_path=path):
                imp = scope.impact([path])
                self.assertTrue(imp["nsh_typecheck"])
                self.assertFalse(imp["gui"])
                self.assertFalse(imp["health"])
                self.assertFalse(imp["relay"])
                self.assertFalse(imp["verify"])
                self.assertFalse(imp["shared"])
                self.assertEqual(imp["audit"], expect_audit)
                self.assertEqual(imp["unknown"], [])
                self.assertFalse(scope.applicable("gui", [path]))
                self.assertTrue(scope.applicable("nsh", [path]))
                plan = scope.build_plan([path], {"baseRevision": "base"}, manifest, trusted_pr=True)
                ids = {item["id"] for item in plan["items"]}
                groups = {item["group"] for item in plan["items"]}
                self.assertIn("nsh-typecheck", ids)
                self.assertFalse(groups & scope.WORKFLOW_GROUPS["gui"])
                self.assertFalse(
                    {
                        "gui-health",
                        "portable:desktop",
                        "portable:ui",
                        "portable:renderer",
                        "gui-check",
                        "gui-types",
                    }
                    & ids
                )
                checks.prepare_push(ROOT, plan)
                for phase in ("contracts", "commit"):
                    selected = {item["id"] for item in checks.select_checks(plan, phase, {})}
                    self.assertIn("nsh-typecheck", selected)
                    self.assertFalse(
                        {"gui-health", "portable:desktop", "portable:ui", "gui-check", "gui-types"}
                        & selected
                    )
                push_ids = {item["id"] for item in checks.select_checks(plan, "push", {})}
                self.assertTrue(
                    {"push-public-hygiene", "architecture-boundary", "nsh-version"} <= push_ids
                )
                self.assertNotIn("push-smoke:nsh", push_ids)
                self.assertNotIn("nsh-typecheck", push_ids)

        # 纯 GUI 渲染器改动只触发 gui，不触发 nsh_typecheck。
        gui_imp = scope.impact(["clients/gui/renderer/src/App.tsx"])
        self.assertTrue(gui_imp["gui"])
        self.assertFalse(gui_imp["nsh_typecheck"])
        self.assertFalse(gui_imp["verify"])
        self.assertEqual(gui_imp["unknown"], [])

        # 共享纯 TS 层 clients/client-ts 同时触发 gui 与 nsh_typecheck。
        shared_ts_imp = scope.impact(["clients/client-ts/src/index.ts"])
        self.assertTrue(shared_ts_imp["gui"])
        self.assertTrue(shared_ts_imp["nsh_typecheck"])
        self.assertFalse(shared_ts_imp["verify"])
        self.assertEqual(shared_ts_imp["unknown"], [])

        # 构建/链接进 areal 二进制的 Rust 客户端 crate 保留 GUI 二进制消费方覆盖且不触发 nsh_typecheck。
        for path in (
            "clients/cli/src/main.rs",
            "clients/tui/src/lib.rs",
            "clients/client-transport/src/lib.rs",
        ):
            with self.subTest(rust_client=path):
                imp = scope.impact([path])
                self.assertTrue(imp["shared"])
                self.assertTrue(imp["verify"])
                self.assertTrue(imp["gui"])
                self.assertFalse(imp["nsh_typecheck"])
                self.assertEqual(imp["unknown"], [])
                self.assertTrue(scope.applicable("gui", [path]))

        # 未登记的新 clients/* 目录必须 fail-closed 进入 unknown，避免静默漏检。
        unknown_client = scope.impact(["clients/mobile/App.tsx"])
        self.assertEqual(unknown_client["unknown"], ["clients/mobile/App.tsx"])
        self.assertTrue(unknown_client["shared"])
        self.assertTrue(unknown_client["verify"])
        self.assertTrue(unknown_client["gui"])
        self.assertTrue(unknown_client["nsh_typecheck"])

    def test_pure_infra_scripts_avoid_global_rust_and_gui_explosion(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        for path in (
            "scripts/check-architecture.py",
            "scripts/check-docs.py",
            "scripts/pre-review.py",
            "scripts/nsh-premerge-check.py",
            "scripts/disk-gc.py",
            "scripts/tests/test_nsh_premerge_check.py",
            "scripts/tests/test_disk_gc.py",
        ):
            with self.subTest(path=path):
                imp = scope.impact([path])
                self.assertTrue(imp["script_tests"])
                self.assertFalse(imp["shared"])
                self.assertFalse(imp["verify"])
                self.assertFalse(imp["gui"])
                self.assertFalse(imp["nsh_typecheck"])
                self.assertFalse(scope.applicable("gui", [path]))
                self.assertFalse(scope.applicable("release", [path]))
                plan = scope.build_plan([path], {"baseRevision": "base"}, manifest, trusted_pr=True)
                ids = {item["id"] for item in plan["items"]}
                self.assertTrue(
                    {"format", "workflow", "architecture-boundary", "docs", "scripts"} <= ids
                )
                self.assertFalse(
                    {"rust-lint", "schema", "rust-tests:engine-1", "gui-health", "gui-check"} & ids
                )
                self.assertLess(len(plan["items"]), 15)

        # 未列入白名单的新 scripts/* 必须保守回落到 shared。
        unlisted = scope.impact(["scripts/new-build-driver.py"])
        self.assertTrue(unlisted["shared"])
        self.assertTrue(unlisted["verify"])
        self.assertTrue(unlisted["gui"])

    def test_pure_script_and_mixed_nsh_plans_have_unique_ids_and_pass_preflight(self):
        import subprocess
        import tempfile

        preflight_spec = importlib.util.spec_from_file_location(
            "ci_preflight_unique_test", ROOT / "scripts/ci-preflight.py"
        )
        preflight = importlib.util.module_from_spec(preflight_spec)
        preflight_spec.loader.exec_module(preflight)
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())

        for paths in (
            ["scripts/check-architecture.py"],
            ["scripts/check-architecture.py", "clients/nsh/App.tsx"],
        ):
            with self.subTest(paths=paths):
                plan = scope.build_plan(
                    paths,
                    {
                        "baseRevision": "base",
                        "sourceRevision": "head",
                        "headRevision": "head",
                        "inputHash": "test-hash",
                    },
                    manifest,
                    trusted_pr=True,
                )
                ids = [item["id"] for item in plan["items"]]
                self.assertEqual(len(ids), len(set(ids)), f"duplicate check ids: {ids}")
                self.assertEqual(ids.count("scripts"), 1)
                with tempfile.TemporaryDirectory(prefix="areal-ci-scope-preflight-") as tmp:
                    for platform in ("linux", "darwin"):
                        selected = [
                            item
                            for item in plan["items"]
                            if platform in item["platforms"] and item["id"] == "scripts"
                        ]
                        report = preflight.run_plan(
                            plan,
                            ROOT,
                            selected,
                            Path(tmp) / platform,
                            runner=lambda command, **kwargs: subprocess.CompletedProcess(
                                command, 0
                            ),
                            capability_probe=lambda *args: {"python3", "node-24.22.1", "git"},
                            input_probe=lambda: "test-hash",
                            platform=platform,
                        )
                        self.assertEqual(report["status"], "passed")

    def test_queue_proof_accepts_headgreen_admin_bypass_and_unknown_bypass_for_linux(self):
        def make_rules(strategy="HEADGREEN"):
            entries = [
                {"type": "pull_request"},
                {"type": "deletion"},
                {"type": "non_fast_forward"},
                {"type": "merge_queue", "parameters": {"grouping_strategy": strategy}},
                {
                    "type": "required_status_checks",
                    "parameters": {
                        "required_status_checks": [
                            {"context": name, "integration_id": 15368}
                            for name in sorted(scope.QUEUE_REQUIRED_CHECKS)
                        ]
                    },
                },
            ]
            return [
                {
                    **entry,
                    "ruleset_source_type": "Repository",
                    "ruleset_source": "owner/repo",
                    "ruleset_id": 29554267,
                }
                for entry in entries
            ]

        _SENTINEL = object()

        def make_detail(rules, bypass_actors=_SENTINEL):
            detail = {
                "id": 29554267,
                "source_type": "Repository",
                "source": "owner/repo",
                "target": "branch",
                "enforcement": "active",
                "conditions": {"ref_name": {"include": ["refs/heads/main"], "exclude": []}},
                "rules": [
                    {k: v for k, v in r.items() if k in ("type", "parameters")} for r in rules
                ],
            }
            if bypass_actors is not _SENTINEL:
                detail["bypass_actors"] = bypass_actors
            return detail

        for strategy in ("ALLGREEN", "HEADGREEN"):
            rules = make_rules(strategy)
            raw = json.dumps(rules)
            # 1. 可见且仅包含仓库管理员（RepositoryRole actor_id=5）-> 双模式均通过。
            admin_detail = json.dumps(
                make_detail(
                    rules,
                    [{"actor_type": "RepositoryRole", "actor_id": 5, "bypass_mode": "always"}],
                )
            )
            admin_proof = scope.queue_proof("owner/repo", raw, admin_detail)
            self.assertEqual(admin_proof["reason"], "verified")
            self.assertTrue(admin_proof["bypassActorsPresent"])
            self.assertTrue(admin_proof["trustedAdminBypassOnly"])
            self.assertTrue(scope.verified_queue(admin_proof))
            self.assertTrue(scope.verified_queue(admin_proof, allow_unknown_bypass=True))

            # 2. 只读 GITHUB_TOKEN 不返回 bypass_actors（bypassVisibility=unknown）-> Linux 分层/瘦身允许，严格模式保持拒绝。
            unknown_detail = json.dumps(make_detail(rules))
            unknown_proof = scope.queue_proof("owner/repo", raw, unknown_detail)
            self.assertEqual(unknown_proof["reason"], "bypass-not-visible")
            self.assertEqual(unknown_proof["bypassVisibility"], "unknown")
            self.assertIsNone(unknown_proof["bypassActorsPresent"])
            self.assertTrue(unknown_proof.get("rulesHash"))
            self.assertFalse(scope.verified_queue(unknown_proof))
            self.assertTrue(scope.verified_queue(unknown_proof, allow_unknown_bypass=True))

        # 3. 任何非管理员绕过主体均必须 fail-closed（包括混合列表、非 5 角色、bool、Team/App/DeployKey）。
        rules = make_rules("HEADGREEN")
        raw = json.dumps(rules)
        for bad_actors in (
            [{"actor_type": "RepositoryRole", "actor_id": 4, "bypass_mode": "always"}],
            [{"actor_type": "RepositoryRole", "actor_id": True, "bypass_mode": "always"}],
            [{"actor_type": "Team", "actor_id": 5, "bypass_mode": "always"}],
            [{"actor_type": "Integration", "actor_id": 5, "bypass_mode": "always"}],
            [{"actor_type": "DeployKey", "actor_id": 5, "bypass_mode": "always"}],
            [{"actor_type": "OrganizationAdmin", "actor_id": 1, "bypass_mode": "always"}],
            [
                {"actor_type": "RepositoryRole", "actor_id": 5, "bypass_mode": "always"},
                {"actor_type": "Team", "actor_id": 9, "bypass_mode": "pull_request"},
            ],
            [{}],
        ):
            with self.subTest(bad_actors=bad_actors):
                detail = json.dumps(make_detail(rules, bad_actors))
                proof = scope.queue_proof("owner/repo", raw, detail)
                self.assertEqual(proof["reason"], "bypass-actors-present")
                self.assertFalse(proof["trustedAdminBypassOnly"])
                self.assertNotIn("rulesHash", proof)
                self.assertFalse(scope.verified_queue(proof))
                self.assertFalse(scope.verified_queue(proof, allow_unknown_bypass=True))

        # 4. 未知/缺失 grouping_strategy 即使 rules 与 detail 一致也必须 fail-closed。
        for bad_strategy in ("UNKNOWN", "", None):
            bad_rules = make_rules(bad_strategy)
            bad_detail = make_detail(
                bad_rules,
                [{"actor_type": "RepositoryRole", "actor_id": 5, "bypass_mode": "always"}],
            )
            proof = scope.queue_proof("owner/repo", json.dumps(bad_rules), json.dumps(bad_detail))
            self.assertEqual(proof["reason"], "required-rules-missing")
            self.assertFalse(scope.verified_queue(proof, allow_unknown_bypass=True))

    def test_gui_independent_relay_domains_selector_before_gui_narrowing(self):
        import os
        import tempfile

        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())

        # 1. Host domains and remote relay select
        #    renderer-free `domain-relay-contracts` AND retain legacy `relay-contracts` prior to GUI narrowing.
        for rust_path in (
            "core/host/src/domains/mod.rs",
            "core/host/src/domains/notes.rs",
            "services/remote-relay/src/relay.mjs",
        ):
            with self.subTest(rust_or_relay=rust_path):
                imp = scope.impact([rust_path])
                self.assertTrue(imp["relay_domains"])
                self.assertTrue(imp["gui"])
                self.assertTrue(imp["relay"])
                plan = scope.build_plan(
                    [rust_path], {"baseRevision": "base"}, manifest, trusted_pr=True
                )
                by_id = {item["id"]: item for item in plan["items"]}
                self.assertIn("domain-relay-contracts", by_id)
                self.assertIn("verify-core-build", by_id)
                self.assertIn("relay-contracts", by_id)
                domain_item = by_id["domain-relay-contracts"]
                self.assertEqual(domain_item["group"], "relay-domains")
                self.assertNotIn("portable:renderer", domain_item.get("dependsOn", []))
                self.assertIn("verify-core-build", domain_item.get("dependsOn", []))

        # 2. Pure NSH UI/feature edits stay free of `relay_domains`, whereas NSH generated domain
        #    contracts and neutral `domainTransport.ts` select `domain-relay-contracts` with 0 GUI jobs.
        for pure_nsh_ui in (
            "clients/nsh/App.tsx",
            "clients/nsh/features/notes/NotesPane.tsx",
            "clients/nsh/features/registry.json",
        ):
            with self.subTest(pure_nsh_ui=pure_nsh_ui):
                imp = scope.impact([pure_nsh_ui])
                self.assertFalse(imp["relay_domains"])
                self.assertFalse(imp["gui"])
                self.assertTrue(imp["nsh_typecheck"])

        for nsh_domain_path in (
            "clients/nsh/generated/domains/_ping.ts",
            "clients/nsh/shared/domainTransport.ts",
        ):
            with self.subTest(nsh_domain_path=nsh_domain_path):
                imp = scope.impact([nsh_domain_path])
                self.assertTrue(imp["relay_domains"])
                self.assertFalse(imp["gui"])
                self.assertFalse(imp["relay"])
                self.assertTrue(imp["nsh_typecheck"])
                plan = scope.build_plan(
                    [nsh_domain_path], {"baseRevision": "base"}, manifest, trusted_pr=True
                )
                ids = {item["id"] for item in plan["items"]}
                groups = {item["group"] for item in plan["items"]}
                self.assertTrue(
                    {"nsh-typecheck", "verify-core-build", "domain-relay-contracts"} <= ids
                )
                self.assertFalse(groups & scope.WORKFLOW_GROUPS["gui"])
                self.assertNotIn("portable:renderer", ids)

        # 3. Mixed diffs (`core/host/src/domains/**` + `clients/nsh/**`) deduplicate `verify-core-build`
        #    and schedule `domain-relay-contracts`, `nsh-typecheck`, and legacy `relay-contracts`.
        mixed_plan = scope.build_plan(
            ["core/host/src/domains/notes.rs", "clients/nsh/features/notes/model.ts"],
            {"baseRevision": "base"},
            manifest,
            trusted_pr=True,
        )
        mixed_ids = [item["id"] for item in mixed_plan["items"]]
        self.assertEqual(mixed_ids.count("verify-core-build"), 1)
        self.assertEqual(mixed_ids.count("domain-relay-contracts"), 1)
        self.assertIn("nsh-typecheck", mixed_ids)
        self.assertIn("relay-contracts", mixed_ids)

        # 4. Git renames and `pull_request` vs `merge_group` tiering in a temporary repository.
        with tempfile.TemporaryDirectory(
            prefix="areal-b3-scope-", ignore_cleanup_errors=True
        ) as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            for subdir in ("clients/gui/scripts", "scripts", "schemas", "core/host/src/domains"):
                (repo / subdir).mkdir(parents=True, exist_ok=True)
            for rel in (
                "clients/gui/scripts/test-manifest.json",
                "clients/gui/scripts/journey-manifest.json",
                "schemas/protected-oracles.json",
            ):
                src = ROOT / rel
                if src.is_file():
                    (repo / rel).write_bytes(src.read_bytes())
            scope.git(repo, "init", "-q", "-b", "main")
            scope.git(repo, "config", "user.name", "Fixture")
            scope.git(repo, "config", "user.email", "fixture@example.invalid")
            scope.git(repo, "config", "gc.auto", "0")
            (repo / "core/host/src/domains/legacy_domain.rs").write_text("pub struct Legacy;\n")
            scope.git(repo, "add", ".")
            scope.git(repo, "commit", "-qm", "base")
            base_sha = scope.git(repo, "rev-parse", "HEAD").decode().strip()

            # Rename out of `core/host/src/domains/` into `docs/` must still select `relay_domains` via old endpoint.
            (repo / "docs").mkdir(exist_ok=True)
            scope.git(
                repo,
                "mv",
                "core/host/src/domains/legacy_domain.rs",
                "docs/archived_domain.md",
            )
            scope.git(repo, "commit", "-qm", "rename domain out to docs")
            head_sha = scope.git(repo, "rev-parse", "HEAD").decode().strip()
            renamed_paths = scope.changed_paths(repo, base_sha)
            self.assertIn("core/host/src/domains/legacy_domain.rs", renamed_paths)
            self.assertTrue(scope.impact(renamed_paths)["relay_domains"])

            # `merge_group` executes `domain-relay-contracts` at `executionTier == "pr-push"`.
            event_path = Path(tmp) / "mg-event.json"
            event_path.write_text(
                json.dumps({"merge_group": {"base_sha": base_sha, "head_sha": head_sha}})
            )
            with patch.dict(
                os.environ,
                {
                    "GITHUB_EVENT_NAME": "merge_group",
                    "GITHUB_EVENT_PATH": str(event_path),
                    "GITHUB_SHA": head_sha,
                    "GITHUB_REPOSITORY": "owner/repo",
                },
            ):
                mg_plan = scope.repository_plan(repo, local_macos=True)
            mg_item = next(
                item for item in mg_plan["items"] if item["id"] == "domain-relay-contracts"
            )
            self.assertEqual(mg_item["executionTier"], "pr-push")

    def test_skills_scope_avoids_unknown_path_and_container_full_while_preserving_unknown_safety(
        self,
    ):
        skill = "skills/native-swarm/SKILL.md"
        imp = scope.impact([skill])
        self.assertEqual(imp["unknown"], [])
        self.assertTrue(imp["verify"])
        self.assertFalse(imp["gui"])
        self.assertFalse(imp["shared"])
        self.assertTrue(scope.applicable("verify", [skill]))
        self.assertTrue(scope.applicable("release", [skill]))
        self.assertFalse(scope.applicable("gui", [skill]))
        self.assertIsNone(scope.linux_tiering_blocker([skill], imp))
        self.assertFalse(scope.full_container_required([skill], "pull_request"))
        self.assertFalse(scope.full_container_required([skill], "merge_group"))

        # Genuinely unmapped active code still fails closed into unknown-path + full container.
        for unmapped in ("unmapped/new-tool.rs", "clients/mobile/App.tsx", "retired/deleted.rs"):
            with self.subTest(unmapped=unmapped):
                uimp = scope.impact([unmapped])
                self.assertEqual(uimp["unknown"], [unmapped])
                self.assertEqual(scope.linux_tiering_blocker([unmapped], uimp), "unknown-path")
                self.assertTrue(uimp["verify"])
                self.assertTrue(uimp["gui"])

    def test_narrowed_gate_files_cover_ci_governance_and_allow_local_scripts_and_lockfiles(self):
        import re

        self.assertEqual(
            scope.GATE_PREFIXES,
            (
                ".github/",
                ".githooks/",
                ".cargo/",
                "tests/e2e/docker/",
                "clients/gui/oxlint-plugin-areal/",
                "packages/ui-tokens/scripts/",
            ),
        )
        self.assertNotIn("scripts/", scope.GATE_PREFIXES)
        self.assertNotIn("clients/gui/scripts/", scope.GATE_PREFIXES)

        # Every enumerated script entry in GATE_FILES must exist in the repository.
        for rel in sorted(scope.GATE_FILES):
            if rel.startswith(("scripts/", "clients/gui/scripts/", "clients/nsh/scripts/")):
                self.assertTrue((ROOT / rel).is_file(), f"missing GATE_FILES entry: {rel}")

        def is_gated(rel: str) -> bool:
            return rel in scope.GATE_FILES or rel.startswith(scope.GATE_PREFIXES)

        # 1. Every script referenced in ci.yml must be covered by GATE_FILES or GATE_PREFIXES.
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text()
        ci_scripts = set(re.findall(r"(?:clients/gui/)?scripts/[A-Za-z0-9_./-]+", ci_text))
        self.assertTrue(ci_scripts)
        for rel in sorted(ci_scripts):
            self.assertTrue(is_gated(rel), f"ci.yml script missing from GATE_FILES: {rel}")

        # 2. Every script referenced directly in ci-preflight.py and core-cache.py must be gated.
        for infra_rel in ("scripts/ci-preflight.py", "scripts/core-cache.py"):
            infra_text = (ROOT / infra_rel).read_text()
            infra_scripts = set(
                re.findall(r"(?:clients/gui/)?scripts/[A-Za-z0-9_./-]+", infra_text)
            )
            self.assertTrue(infra_scripts, infra_rel)
            for rel in sorted(infra_scripts):
                self.assertTrue(is_gated(rel), f"{infra_rel} script missing from GATE_FILES: {rel}")

        # 3. Every blocking checker referenced in Makefile's ci-gui-health and static gate targets
        #    must be covered by GATE_FILES so future indirect omissions cannot recur.
        makefile_lines = (ROOT / "Makefile").read_text().splitlines()

        def makefile_recipe(target: str) -> list[str]:
            prefix = f"{target}:"
            for idx, line in enumerate(makefile_lines):
                if line.startswith(prefix):
                    body = []
                    for recipe_line in makefile_lines[idx + 1 :]:
                        if recipe_line.startswith("\t"):
                            body.append(recipe_line)
                        elif recipe_line.strip() == "" or recipe_line.startswith("#"):
                            continue
                        else:
                            break
                    return body
            self.fail(f"Makefile target not found: {target}")

        def is_unit_test_script(rel: str) -> bool:
            if rel == "clients/gui/scripts/unknown-outcome-sources.test.mjs":
                return False
            return (
                rel == "scripts/tests"
                or rel.startswith("scripts/tests/")
                or ".test." in Path(rel).name
            )

        gui_health_recipe = "\n".join(makefile_recipe("ci-gui-health"))
        gui_health_scripts = {
            rel
            for rel in re.findall(r"(?:clients/gui/)?scripts/[A-Za-z0-9_./-]+", gui_health_recipe)
            if not is_unit_test_script(rel)
        }
        self.assertTrue(
            {
                "clients/gui/scripts/test-manifest.mjs",
                "clients/gui/scripts/check-test-module-boundary.mts",
                "clients/gui/scripts/copy-budget.mjs",
                "clients/gui/scripts/ui-honesty-lint.mjs",
                "clients/gui/scripts/gui-health.mjs",
                "clients/gui/scripts/unknown-outcome-sources.test.mjs",
            }
            <= gui_health_scripts,
            gui_health_scripts,
        )
        for rel in sorted(gui_health_scripts):
            self.assertTrue(
                is_gated(rel), f"Makefile ci-gui-health checker missing from GATE_FILES: {rel}"
            )

        for target in (
            "host-protocol-static",
            "nsh-typecheck",
            "desktop-schema-check",
            "cordis-pin",
            "workflow-lint",
            "integration-boundaries",
            "check-fault-isolation-gates",
            "check-nsh-version",
            "check-public-hygiene",
            "check-gate-delta",
            "fault-matrix",
            "gui-manifest-fast",
            "script-test",
        ):
            recipe = "\n".join(makefile_recipe(target))
            scripts_in_target = {
                rel
                for rel in re.findall(r"(?:clients/gui/)?scripts/[A-Za-z0-9_./-]+", recipe)
                if not is_unit_test_script(rel)
            }
            for rel in sorted(scripts_in_target):
                self.assertTrue(
                    is_gated(rel),
                    f"Makefile {target} blocking script missing from GATE_FILES: {rel}",
                )

        # 4. Blocking static/lint/verify scripts invoked by clients/gui/vite.config.mts suites
        #    (design-suite, verify-ci-suite, snapshots-build, ui-build) must also be gated.
        vite_text = (ROOT / "clients/gui/vite.config.mts").read_text()
        for task_name in ("ui-build", "snapshots-build", "verify-ci-suite", "design-suite"):
            match = re.search(
                rf'"{re.escape(task_name)}":\s*\{{(.*?)\n      \}},',
                vite_text,
                re.DOTALL,
            )
            self.assertIsNotNone(match, f"vite.config.mts task not found: {task_name}")
            task_scripts = {
                f"clients/gui/{rel}"
                for rel in re.findall(
                    r"scripts/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]s|py)", match.group(1)
                )
                if ".test." not in Path(rel).name
            }
            self.assertTrue(task_scripts, task_name)
            for rel in sorted(task_scripts):
                self.assertTrue(
                    is_gated(rel),
                    f"vite.config.mts {task_name} checker missing from GATE_FILES: {rel}",
                )

        # 5. Blocking check/build scripts invoked by packages/ui-tokens/package.json (via design-suite -> verify:ui)
        #    must also be gated.
        ui_tokens_pkg = json.loads((ROOT / "packages/ui-tokens/package.json").read_text())
        ui_tokens_scripts = {
            f"packages/ui-tokens/{rel}"
            for script_key in ("check", "build")
            for rel in re.findall(
                r"scripts/[A-Za-z0-9_./-]+\.[cm]?[jt]s",
                ui_tokens_pkg.get("scripts", {}).get(script_key, ""),
            )
            if ".test." not in Path(rel).name
        }
        self.assertTrue(
            {
                "packages/ui-tokens/scripts/foundations.mts",
                "packages/ui-tokens/scripts/token-reference.mts",
                "packages/ui-tokens/scripts/nsh-export.mts",
            }
            <= ui_tokens_scripts,
            ui_tokens_scripts,
        )
        for rel in sorted(ui_tokens_scripts):
            self.assertTrue(
                is_gated(rel),
                f"packages/ui-tokens/package.json checker missing from GATE_FILES/GATE_PREFIXES: {rel}",
            )

        # Actual CI governance / gating files (direct and indirect) must fail closed with gate-change.
        self.assertIn(".cargo/", scope.GATE_PREFIXES)
        self.assertIsNotNone(
            scope.linux_tiering_blocker(
                [".cargo/config.toml"], scope.impact([".cargo/config.toml"])
            )
        )
        for gate_path in (
            ".github/workflows/ci.yml",
            ".githooks/pre-push",
            "tests/e2e/docker/Dockerfile",
            "clients/gui/oxlint.renderer-boundary.json",
            "clients/gui/oxlint-plugin-areal/index.ts",
            "scripts/ci-scope.py",
            "scripts/ci-gate.py",
            "scripts/ci-preflight.py",
            "scripts/ci-rust-tools.py",
            "scripts/core-cache.py",
            "scripts/package.py",
            "scripts/verification.py",
            "scripts/verification-evidence.py",
            "scripts/check-workflows.py",
            "scripts/check-gate-delta.py",
            "scripts/check-oracle-escalation.py",
            "scripts/check-public-hygiene.py",
            "scripts/check-architecture.py",
            "scripts/check-journeys.py",
            "scripts/check-docs.py",
            "scripts/check-fault-isolation-gates.py",
            "scripts/check-integration-boundaries.py",
            "scripts/check-nsh-version.py",
            "scripts/cordis-pin.py",
            "scripts/desktop-schemas.py",
            "scripts/generate-host-protocol.py",
            "scripts/sync-nsh-types.py",
            "scripts/verify-domain-contract.mjs",
            "scripts/prepare-fast-container.py",
            "clients/gui/scripts/test-manifest.json",
            "clients/gui/scripts/test-manifest.mjs",
            "clients/gui/scripts/run-portable-tests.mjs",
            "clients/gui/scripts/gui-health.mjs",
            "clients/gui/scripts/check.mjs",
            "clients/gui/scripts/check-desktop-ipc-freeze.cjs",
            "clients/gui/scripts/check-test-module-boundary.mts",
            "clients/gui/scripts/workbench-boundary.mjs",
            "clients/gui/scripts/bundle-budget.mjs",
            "clients/gui/scripts/copy-budget.mjs",
            "clients/gui/scripts/ui-honesty-lint.mjs",
            "clients/gui/scripts/popup-anchor-lint.mjs",
            "clients/gui/scripts/design-system-audit.mjs",
            "clients/gui/scripts/terms-lint.mjs",
            "clients/gui/scripts/verify-i18n.mjs",
            "packages/ui-tokens/scripts/foundations.mts",
            "packages/ui-tokens/scripts/token-reference.mts",
            "packages/ui-tokens/scripts/nsh-export.mts",
        ):
            with self.subTest(gate_path=gate_path):
                self.assertEqual(
                    scope.linux_tiering_blocker([gate_path], scope.impact([gate_path])),
                    "gate-change",
                )

        # Local-only dev/macOS scripts, ordinary smokes/tests, journey-manifest, skills, and lockfiles
        # must NOT evict PRs from pr-linux.
        for allowed_path in (
            "scripts/local-cargo.py",
            "scripts/cargo-shim/cargo",
            "scripts/nsh-fast-pack.mjs",
            "scripts/nsh-local-cache.mjs",
            "scripts/check-nsh-macos.sh",
            "scripts/tests/test_nsh_smoke_fast_path.py",
            "scripts/tests/test_nsh_verify_fast_env.py",
            "scripts/tests/test_release.py",
            "clients/gui/scripts/migration-smoke.mjs",
            "clients/gui/scripts/application-cleanup.mjs",
            "clients/gui/scripts/update-smoke.mjs",
            "clients/gui/scripts/journey-manifest.json",
            "clients/gui/scripts/schedules-host.test.mjs",
            "skills/native-swarm/SKILL.md",
            "package-lock.json",
            "clients/gui/pnpm-lock.yaml",
        ):
            with self.subTest(allowed_path=allowed_path):
                self.assertIsNone(
                    scope.linux_tiering_blocker([allowed_path], scope.impact([allowed_path]))
                )

    def test_indirect_blocking_gate_checkers_fail_closed_and_reject_forced_pr_linux_plan(self):
        import copy

        gate_spec = importlib.util.spec_from_file_location(
            "ci_gate_r2", ROOT / "scripts/ci-gate.py"
        )
        gate = importlib.util.module_from_spec(gate_spec)
        gate_spec.loader.exec_module(gate)
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        governance = {
            "repository": "owner/repo",
            "baseRef": "main",
            "rulesetId": 29554267,
            "exactMainRef": True,
            "bypassVisibility": "unknown",
            "bypassActorsPresent": None,
            "trustedAdminBypassOnly": None,
            "rulesHash": "a" * 64,
            "reason": "bypass-not-visible",
        }
        self.assertTrue(scope.verified_queue(governance, allow_unknown_bypass=True))

        def forge_pr_linux(paths):
            source = {
                "baseRevision": "base",
                "sourceRevision": "head",
                "prComparison": {"sameRepoHead": True, "fallbackReason": None},
            }
            plan = scope.build_plan(paths, source, manifest, trusted_pr=True)
            forged = copy.deepcopy(plan)
            deferrable = [i for i in forged["items"] if scope.is_linux_deferred_item(i, paths)]
            self.assertTrue(deferrable, paths)
            for item in deferrable:
                item["executionTier"] = "merge-queue"
            deferred_groups = sorted({i["group"] for i in deferrable})
            deferred_items = sorted(
                i["id"] for i in deferrable if i["id"] in scope.DEFERRED_LINUX_ITEM_IDS
            )
            forged["tiering"] = {
                "enabled": True,
                "tier": "pr-linux",
                "deferredGroups": deferred_groups,
                **({"deferredItems": deferred_items} if deferred_items else {}),
                "reason": "pr-linux",
                "fallbackReason": None,
                "governanceProof": governance,
            }
            return plan, forged

        # Positive control: with the exact same valid governance proof, a non-gate path is accepted
        # by tiering_permitted, proving rejections below trigger specifically on gate-change.
        _, control_forged = forge_pr_linux(["packages/ui-tokens/tokens.json"])
        self.assertTrue(gate.tiering_permitted(control_forged, event_name="pull_request"))

        cases = (
            ("standalone-workbench-boundary", ["clients/gui/scripts/workbench-boundary.mjs"]),
            (
                "workbench-boundary-with-retired-dir",
                ["clients/gui/scripts/workbench-boundary.mjs", "services/workbench/package.json"],
            ),
            ("standalone-ui-honesty-lint", ["clients/gui/scripts/ui-honesty-lint.mjs"]),
            ("ui-tokens-foundations-script", ["packages/ui-tokens/scripts/foundations.mts"]),
            (
                "ui-tokens-foundations-with-tokens-json",
                ["packages/ui-tokens/scripts/foundations.mts", "packages/ui-tokens/tokens.json"],
            ),
            ("deferred-verification-helper", ["scripts/verification.py"]),
            (
                "mixed-fault-isolation-and-host",
                ["scripts/check-fault-isolation-gates.py", "core/host/src/server.rs"],
            ),
            (
                "mixed-check-docs-and-host",
                ["scripts/check-docs.py", "core/host/src/server.rs"],
            ),
            (
                "mixed-integration-boundaries-and-host",
                ["scripts/check-integration-boundaries.py", "core/host/src/server.rs"],
            ),
        )
        for label, paths in cases:
            with self.subTest(case=label):
                affected = scope.impact(paths)
                self.assertEqual(scope.linux_tiering_blocker(paths, affected), "gate-change")
                plan, forged = forge_pr_linux(paths)
                self.assertEqual(
                    [i["id"] for i in plan["items"] if i.get("executionTier") == "merge-queue"],
                    [],
                )
                self.assertFalse(gate.tiering_permitted(forged, event_name="pull_request"))

    def test_pure_rust_pr_linux_defers_gui_groups_while_keeping_host_protocol_and_gui_prs_active(
        self,
    ):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        # Pure Rust Host change: no GUI surface touched -> GUI fast groups defer, host-protocol stays active.
        rust_paths = ["core/host/src/server.rs"]
        self.assertFalse(scope.paths_touch_gui_surface(rust_paths))
        rust_plan = scope.build_plan(
            rust_paths, {"baseRevision": "base"}, manifest, trusted_pr=True
        )
        rust_by_id = {item["id"]: item for item in rust_plan["items"]}
        self.assertFalse(scope.is_linux_deferred_item(rust_by_id["host-protocol"], rust_paths))
        self.assertFalse(scope.is_linux_deferred_item(rust_by_id["rust-lint"], rust_paths))
        for gui_item_id in (
            "gui-health",
            "portable:desktop",
            "portable:ui",
            "portable:renderer",
            "gui-check",
            "gui-types",
            "gui-unit",
            "gui-portable",
        ):
            self.assertTrue(
                scope.is_linux_deferred_item(rust_by_id[gui_item_id], rust_paths), gui_item_id
            )

        # GUI workspaces, design tokens, and lockfile bumps keep GUI fast groups active on PR.
        for surface_path in (
            "clients/gui/renderer/src/Messages.tsx",
            "clients/client-ts/src/index.ts",
            "packages/ui-tokens/tokens.json",
            "packages/browser-automation/src/modeBBroker.ts",
            "design/tokens/color.json",
            "clients/gui/pnpm-lock.yaml",
            "package-lock.json",
        ):
            with self.subTest(surface_path=surface_path):
                self.assertTrue(scope.paths_touch_gui_surface([surface_path]))
                plan = scope.build_plan(
                    [surface_path], {"baseRevision": "base"}, manifest, trusted_pr=True
                )
                by_id = {item["id"]: item for item in plan["items"]}
                for active_id in (
                    "gui-health",
                    "portable:desktop",
                    "portable:ui",
                    "portable:renderer",
                    "gui-check",
                    "gui-unit",
                ):
                    self.assertFalse(
                        scope.is_linux_deferred_item(by_id[active_id], [surface_path]), active_id
                    )
                self.assertTrue(scope.is_linux_deferred_item(by_id["gui-portable"], [surface_path]))

    def test_check_changed_push_stays_zero_cargo_for_gui_smoke_and_local_script_edits(self):
        checks_spec = importlib.util.spec_from_file_location(
            "check_changed_pr1a", ROOT / "scripts/check-changed.py"
        )
        checks = importlib.util.module_from_spec(checks_spec)
        checks_spec.loader.exec_module(checks)
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        for paths in (
            ["clients/gui/scripts/migration-smoke.mjs"],
            [
                "clients/gui/scripts/application-cleanup.mjs",
                "clients/gui/scripts/migration-smoke.mjs",
                "clients/gui/scripts/update-smoke.mjs",
            ],
            ["scripts/local-cargo.py"],
        ):
            with self.subTest(paths=paths):
                self.assertIsNone(scope.linux_tiering_blocker(paths, scope.impact(paths)))
                plan = scope.build_plan(paths, {"baseRevision": "base"}, manifest, trusted_pr=True)
                checks.prepare_push(ROOT, plan)
                selected = checks.select_checks(plan, "push", {})
                selected_ids = {item["id"] for item in selected}
                self.assertTrue({"push-public-hygiene", "push-references"} <= selected_ids)
                self.assertNotIn("gui-core-build", selected_ids)
                self.assertNotIn("verify-core-build", selected_ids)
                self.assertFalse(
                    any(item["command"] and item["command"][0] == "cargo" for item in selected),
                    f"unexpected cargo invocation in --phase push: {selected}",
                )

    def test_nsh_token_drift_triggers_push_guard_without_cargo_and_routes_ci_nsh_typecheck(self):
        checks_spec = importlib.util.spec_from_file_location(
            "check_changed_nsh_tokens", ROOT / "scripts/check-changed.py"
        )
        checks = importlib.util.module_from_spec(checks_spec)
        checks_spec.loader.exec_module(checks)
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())

        # PR #753 escape guard: editing clients/nsh/theme.json alone must stay off GUI/root verify,
        # route CI nsh-typecheck, and select <1s push-nsh-token-sync with zero Cargo builds.
        theme_imp = scope.impact(["clients/nsh/theme.json"])
        self.assertTrue(theme_imp["nsh_typecheck"])
        self.assertFalse(theme_imp["gui"])
        self.assertFalse(theme_imp["verify"])

        nsh_pkg = json.loads((ROOT / "clients/nsh/package.json").read_text())
        self.assertIn("sync-nsh-tokens.mjs --check", nsh_pkg["scripts"]["lint"])

        for path in (
            "clients/nsh/theme.json",
            "clients/nsh/ui-kit/tokens.ts",
            "clients/nsh/ui-kit/desktopTokens.ts",
            "clients/nsh/nsh.json",
            "scripts/sync-nsh-tokens.mjs",
            "clients/gui/scripts/sync-nsh-tokens.mjs",
            "packages/ui-tokens/tokens.json",
        ):
            with self.subTest(token_path=path):
                self.assertTrue(scope.impact([path])["nsh_typecheck"], path)
                plan = scope.build_plan([path], {"baseRevision": "base"}, manifest, trusted_pr=True)
                self.assertIn("nsh-typecheck", {item["id"] for item in plan["items"]})
                checks.prepare_push(ROOT, plan)
                selected = {item["id"]: item for item in checks.select_checks(plan, "push", {})}
                self.assertIn("push-nsh-token-sync", selected)
                self.assertEqual(
                    selected["push-nsh-token-sync"]["command"],
                    ["node", "scripts/sync-nsh-tokens.mjs", "--check"],
                )
                self.assertTrue(checks.check_input("push-nsh-token-sync", path, None))
                self.assertFalse(
                    any(
                        item["command"]
                        and (
                            item["command"][0] == "cargo"
                            or item["command"] in (["make", "build"], ["make", "lint"])
                            or "clients/nsh/scripts/smoke.sh" in item["command"]
                        )
                        for item in selected.values()
                    ),
                    f"unexpected heavy command in --phase push for {path}: {selected}",
                )

        # Unrelated NSH docs must not trigger push-nsh-token-sync.
        doc_plan = scope.build_plan(
            ["clients/nsh/README.md"], {"baseRevision": "base"}, manifest, trusted_pr=True
        )
        checks.prepare_push(ROOT, doc_plan)
        doc_selected = {item["id"] for item in checks.select_checks(doc_plan, "push", {})}
        self.assertNotIn("push-nsh-token-sync", doc_selected)
        self.assertFalse(checks.check_input("push-nsh-token-sync", "clients/nsh/README.md", None))

    def test_nsh_token_sync_fail_fast_ordering_and_zero_duplicate_invocation(self):
        checks_spec = importlib.util.spec_from_file_location(
            "check_changed_nsh_tokens_order", ROOT / "scripts/check-changed.py"
        )
        checks = importlib.util.module_from_spec(checks_spec)
        checks_spec.loader.exec_module(checks)
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())

        # 1. clients/nsh lint must invoke sync-nsh-tokens --check FIRST before slower checks.
        lint_script = json.loads((ROOT / "clients/nsh/package.json").read_text())["scripts"]["lint"]
        token_pos = lint_script.index("sync-nsh-tokens.mjs --check")
        for slower in (
            "oxlint-plugin-nsh/rules.test.mjs",
            "verification/style.mjs",
            "scripts/check-ui-copy.mjs",
            "scripts/check-chrome-budget.mjs",
        ):
            self.assertLess(token_pos, lint_script.index(slower), slower)

        # 2. --phase push must schedule push-nsh-token-sync FIRST before script-unit/typecheck/lint.
        for changed in (
            ["clients/nsh/theme.json"],
            ["clients/nsh/ui-kit/tokens.ts"],
            ["scripts/check-changed.py", "clients/nsh/ui-kit/tokens.ts"],
        ):
            plan = scope.build_plan(changed, {"baseRevision": "base"}, manifest, trusted_pr=True)
            checks.prepare_push(ROOT, plan)
            selected_list = checks.select_checks(plan, "push", {})
            self.assertEqual(selected_list[0]["id"], "push-nsh-token-sync", changed)

        tokens_plan = scope.build_plan(
            ["clients/nsh/ui-kit/tokens.ts"],
            {"baseRevision": "base", "sourceRevision": "head", "inputHash": "h"},
            manifest,
            trusted_pr=True,
        )
        checks.prepare_push(ROOT, tokens_plan)
        tokens_selected = checks.select_checks(tokens_plan, "push", {})
        by_id = {item["id"]: item for item in tokens_selected}
        self.assertEqual(tokens_selected[0]["id"], "push-nsh-token-sync")
        self.assertEqual(by_id["push-nsh-typecheck"]["dependsOn"], ["push-nsh-token-sync"])
        self.assertEqual(by_id["push-nsh-lint"]["dependsOn"], ["push-nsh-token-sync"])
        self.assertEqual(by_id["push-nsh-typecheck"].get("env"), {"AREAL_SKIP_DUP_TOKEN_SYNC": "1"})
        self.assertEqual(by_id["push-nsh-lint"].get("env"), {"AREAL_SKIP_DUP_TOKEN_SYNC": "1"})

        # Non-token NSH .ts edits still run token sync once via push-nsh-typecheck and skip duplicate in lint.
        app_plan = scope.build_plan(
            ["clients/nsh/app-shell/AppShell.tsx"],
            {"baseRevision": "base"},
            manifest,
            trusted_pr=True,
        )
        checks.prepare_push(ROOT, app_plan)
        app_by_id = {item["id"]: item for item in checks.select_checks(app_plan, "push", {})}
        self.assertNotIn("push-nsh-token-sync", app_by_id)
        self.assertNotIn("env", app_by_id["push-nsh-typecheck"])
        self.assertEqual(app_by_id["push-nsh-lint"].get("env"), {"AREAL_SKIP_DUP_TOKEN_SYNC": "1"})

        # 3. End-to-end execution proves 1x token-sync on green, fail-fast on drift, and standalone lint fail-fast.
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp) / "repo"
            token_log = stage / "token-sync.log"
            slow_log = stage / "slow.log"
            drift_flag = stage / "drift.flag"

            (stage / "scripts").mkdir(parents=True)
            (stage / "clients/nsh/oxlint-plugin-nsh").mkdir(parents=True)
            (stage / "clients/nsh/scripts").mkdir(parents=True)
            (stage / "clients/nsh/verification").mkdir(parents=True)
            (stage / "clients/nsh/node_modules/.bin").mkdir(parents=True)

            shutil.copy2(ROOT / "scripts/sync-nsh-types.py", stage / "scripts/sync-nsh-types.py")
            shutil.copy2(ROOT / "clients/nsh/package.json", stage / "clients/nsh/package.json")
            shutil.copy2(
                ROOT / "clients/nsh/tsconfig.typecheck.json",
                stage / "clients/nsh/tsconfig.typecheck.json",
            )
            shutil.copytree(
                ROOT / "clients/nsh/types/generated", stage / "clients/nsh/types/generated"
            )

            (stage / "scripts/sync-nsh-tokens.mjs").write_text(
                'import { appendFileSync, existsSync } from "node:fs";\n'
                f'appendFileSync({json.dumps(str(token_log))}, process.argv.slice(2).join(" ") + "\\n");\n'
                f"if (existsSync({json.dumps(str(drift_flag))})) {{ process.exit(1); }}\n",
                encoding="utf-8",
            )
            fake_tsc = stage / "clients/nsh/node_modules/.bin/tsc"
            fake_tsc.write_text(f'#!/bin/sh\necho tsc >> "{slow_log}"\nexit 0\n')
            fake_tsc.chmod(0o755)
            for rel, label in (
                ("clients/nsh/oxlint-plugin-nsh/rules.test.mjs", "rules-test"),
                ("clients/nsh/scripts/check-ui-copy.test.mjs", "copy-test"),
                ("clients/nsh/scripts/check-chrome-budget.test.mjs", "chrome-budget-test"),
                ("clients/nsh/verification/style.mjs", "style"),
                ("clients/nsh/scripts/check-ui-copy.mjs", "copy"),
                ("clients/nsh/scripts/check-chrome-budget.mjs", "chrome-budget"),
            ):
                entry = json.dumps(label + "\n")
                (stage / rel).write_text(
                    'import { appendFileSync } from "node:fs";\n'
                    f"appendFileSync({json.dumps(str(slow_log))}, {entry});\n",
                    encoding="utf-8",
                )

            nsh_items = [
                item
                for item in tokens_selected
                if item["id"] in {"push-nsh-token-sync", "push-nsh-typecheck", "push-nsh-lint"}
            ]
            self.assertEqual(
                [item["id"] for item in nsh_items],
                ["push-nsh-token-sync", "push-nsh-typecheck", "push-nsh-lint"],
            )

            # Even if caller ambient env sets AREAL_SKIP_DUP_TOKEN_SYNC=1, preflight clears it for push-nsh-token-sync.
            with patch.dict(os.environ, {"AREAL_SKIP_DUP_TOKEN_SYNC": "1"}):
                green = checks.preflight.run_plan(
                    tokens_plan,
                    stage,
                    nsh_items,
                    stage / "out-green",
                    runner=checks.run_check,
                    capability_probe=lambda *_: {"python3", "node-24.22.1"},
                    input_probe=lambda: "h",
                )
            self.assertEqual(green["status"], "passed")
            self.assertEqual([r["id"] for r in green["results"]], [i["id"] for i in nsh_items])
            self.assertEqual(token_log.read_text(encoding="utf-8").splitlines(), ["--check"])
            self.assertTrue(slow_log.is_file())
            self.assertIn("chrome-budget", slow_log.read_text(encoding="utf-8").splitlines())

            token_log.unlink()
            slow_log.unlink()
            drift_flag.write_text("drift\n", encoding="utf-8")

            with patch.dict(os.environ, {"AREAL_SKIP_DUP_TOKEN_SYNC": "1"}):
                red = checks.preflight.run_plan(
                    tokens_plan,
                    stage,
                    nsh_items,
                    stage / "out-red",
                    runner=checks.run_check,
                    capability_probe=lambda *_: {"python3", "node-24.22.1"},
                    input_probe=lambda: "h",
                )
            self.assertEqual(red["status"], "failed")
            red_by_id = {r["id"]: r for r in red["results"]}
            self.assertEqual(red_by_id["push-nsh-token-sync"]["status"], "failed")
            self.assertEqual(
                red_by_id["push-nsh-typecheck"].get("blockedBy"), ["push-nsh-token-sync"]
            )
            self.assertEqual(red_by_id["push-nsh-lint"].get("blockedBy"), ["push-nsh-token-sync"])
            self.assertEqual(token_log.read_text(encoding="utf-8").splitlines(), ["--check"])
            self.assertFalse(slow_log.exists())

            # Standalone npm --prefix clients/nsh run lint fails fast before slower checks on drift.
            token_log.unlink()
            clean_env = {k: v for k, v in os.environ.items() if k != "AREAL_SKIP_DUP_TOKEN_SYNC"}
            lint_res = subprocess.run(
                ["npm", "--prefix", "clients/nsh", "run", "lint"],
                cwd=stage,
                env=clean_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(lint_res.returncode, 0)
            self.assertEqual(token_log.read_text(encoding="utf-8").splitlines(), ["--check"])
            self.assertFalse(slow_log.exists())

    def test_host_unknown_outcome_sources_push_guard_fast_deduped_and_scoped(self):
        checks_spec = importlib.util.spec_from_file_location(
            "check_changed_host_unknown_outcome", ROOT / "scripts/check-changed.py"
        )
        checks = importlib.util.module_from_spec(checks_spec)
        checks_spec.loader.exec_module(checks)
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())

        for path in (
            "core/host/src/gateway/session.rs",
            "core/app-server/src/lib.rs",
            "clients/gui/scripts/unknown-outcome-sources.test.mjs",
            "clients/gui/scripts/unknown-outcome-baseline.json",
        ):
            with self.subTest(host_unknown_path=path):
                plan = scope.build_plan([path], {"baseRevision": "base"}, manifest, trusted_pr=True)
                checks.prepare_push(ROOT, plan)
                selected_list = checks.select_checks(plan, "push", {})
                selected = {item["id"]: item for item in selected_list}
                self.assertIn("push-host-unknown-outcome-sources", selected)
                self.assertEqual(selected_list[0]["id"], "push-host-unknown-outcome-sources", path)
                self.assertEqual(
                    selected["push-host-unknown-outcome-sources"]["command"],
                    ["node", "clients/gui/scripts/unknown-outcome-sources.test.mjs"],
                )
                self.assertTrue(checks.check_input("push-host-unknown-outcome-sources", path, None))
                self.assertFalse(
                    any(
                        item["command"]
                        and (
                            item["command"][0] in {"cargo", "pnpm"}
                            or item["command"] in (["make", "build"], ["make", "lint"])
                            or "clients/nsh/scripts/smoke.sh" in item["command"]
                        )
                        for item in selected_list
                    ),
                    f"unexpected heavy command in --phase push for {path}: {selected_list}",
                )

        # Multiple matching files and repeated prepare_push must schedule the guard exactly once.
        multi_plan = scope.build_plan(
            [
                "core/host/src/gateway/session.rs",
                "core/host/src/loopback.rs",
                "clients/gui/scripts/unknown-outcome-sources.test.mjs",
            ],
            {"baseRevision": "base"},
            manifest,
            trusted_pr=True,
        )
        checks.prepare_push(ROOT, multi_plan)
        checks.prepare_push(ROOT, multi_plan)
        multi_selected = checks.select_checks(multi_plan, "push", {})
        self.assertEqual(
            [item["id"] for item in multi_selected].count("push-host-unknown-outcome-sources"), 1
        )
        self.assertEqual(multi_selected[0]["id"], "push-host-unknown-outcome-sources")

        # Unrelated files must not trigger push-host-unknown-outcome-sources.
        for unrelated in (
            "core/engine/src/lib.rs",
            "core/host/Cargo.toml",
            "docs/development/testing.md",
            "clients/nsh/README.md",
        ):
            with self.subTest(unrelated=unrelated):
                plan = scope.build_plan(
                    [unrelated], {"baseRevision": "base"}, manifest, trusted_pr=True
                )
                checks.prepare_push(ROOT, plan)
                selected_ids = {item["id"] for item in checks.select_checks(plan, "push", {})}
                self.assertNotIn("push-host-unknown-outcome-sources", selected_ids)
                self.assertFalse(
                    checks.check_input("push-host-unknown-outcome-sources", unrelated, None)
                )
