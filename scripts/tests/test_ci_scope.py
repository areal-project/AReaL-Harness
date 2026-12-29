"""回归检查单个直接或间接依赖变更所选择的事故旅程。"""

import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("ci_scope", ROOT / "scripts/ci-scope.py")
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)


class JourneySelection(unittest.TestCase):
    def test_doc_tests_remain_required_independently_of_archive_shards(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        for packages, shards in ((None, 6), ({"areal-engine"}, 4), (set(), 0)):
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
