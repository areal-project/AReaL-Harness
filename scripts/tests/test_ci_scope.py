"""回归检查单个直接或间接依赖变更所选择的事故旅程。"""

import importlib.util
import json
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("ci_scope", ROOT / "scripts/ci-scope.py")
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)


class JourneySelection(unittest.TestCase):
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
            "clients/gui/packages/browser-automation/src/modeBBroker.ts",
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
                    self.assertEqual(plan["affectedJourneys"], [journey])
                    self.assertCountEqual(plan["journeyChecks"][journey], checks)
                    for check, group in checks.items():
                        self.assertEqual(
                            [item["group"] for item in plan["items"] if item["id"] == check],
                            [group],
                        )
