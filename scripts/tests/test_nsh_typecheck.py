"""回归校验 NSH 声明同步脚本、漂移拦截及 ci-scope / check-changed 路由（不依赖 GUI node_modules）。"""

import importlib.util
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]


def load(name: str):
    spec = importlib.util.spec_from_file_location(
        name.replace("-", "_"), ROOT / f"scripts/{name}.py"
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


sync_nsh, scope, checks = load("sync-nsh-types"), load("ci-scope"), load("check-changed")


class NshTypesSyncTests(unittest.TestCase):
    def test_sync_normalizes_reexport_and_detects_live_drift(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            icon = base / "ext/nsh-icon-lucide/index.ts"
            icon.parent.mkdir(parents=True)
            icon.write_text(
                'export const Search: string = "data:a";\nexport const Check: string = "data:b";\n'
            )
            repo, live = base / "repo", base / "repo/clients/nsh/.nsh"
            (live / "types/nsh").mkdir(parents=True)
            cfg = {
                "compilerOptions": {"strict": True, "paths": {"nsh": ["./types/nsh/index.d.ts"]}},
                "files": ["./types/nsh/globals.d.ts"],
            }
            (live / "tsconfig.json").write_text("// Generated\n" + json.dumps(cfg) + "\n")
            (repo / "clients/nsh/tsconfig.typecheck.json").write_text(
                '{"extends":"./types/generated/tsconfig.json"}\n'
            )
            for rel, body in {
                "areal-nsh-native.d.ts": "export declare class SessionBridge { dispose(): void; }\n",
                "nsh/index.d.ts": "export type View = {};\n",
                "nsh/globals.d.ts": "declare const __nsh: true;\n",
                "nsh-icon.d.ts": "export declare const Icon: unknown;\n",
                "nsh-longbridge.d.ts": "export type Token = string;\n",
                "nsh-icon-lucide.d.ts": f'// {icon}\nexport * from "{icon.with_suffix("")}";\n',
            }.items():
                (live / "types" / rel).write_text(body)
            self.assertEqual(
                sync_nsh.main(["--sync", "--check", "--require-live", "--root", str(repo)]), 0
            )
            lucide = (repo / "clients/nsh/types/generated/nsh-icon-lucide.d.ts").read_text()
            self.assertIn("export declare const Search: string;", lucide)
            self.assertNotIn(str(base), lucide)
            (live / "types/areal-nsh-native.d.ts").write_text(
                "export declare class SessionBridge { extra(): void; }\n"
            )
            self.assertEqual(sync_nsh.main(["--check", "--require-live", "--root", str(repo)]), 1)
            shutil.rmtree(live)
            self.assertEqual(sync_nsh.main(["--check", "--root", str(repo)]), 0)
            with self.assertRaises(FileNotFoundError):
                sync_nsh.main(["--check", "--require-live", "--root", str(repo)])

    def test_hygiene_rejects_machine_paths_and_repo_snapshot_passes(self):
        self.assertEqual(sync_nsh.verify_standalone(ROOT / "clients/nsh"), [])
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            gen = repo / "clients/nsh/types/generated"
            (gen / "nsh").mkdir(parents=True)
            (repo / "clients/nsh/tsconfig.typecheck.json").write_text("{}\n")
            (gen / "tsconfig.json").write_text('{"files":[]}\n')
            for rel in sync_nsh.REQUIRED:
                if rel != "tsconfig.json":
                    (gen / rel).write_text("export {};\n")
            bad_path = "/" + "Users/alice/.nsh/lucide"
            (gen / "nsh-icon-lucide.d.ts").write_text(f'export * from "{bad_path}";\n')
            errs = sync_nsh.verify_standalone(repo / "clients/nsh")
            self.assertTrue(any("forbidden machine-specific path" in e for e in errs))

    def test_resolve_tsc_never_uses_gui_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            repo = base / "repo"
            path_bin = base / "path-bin"
            path_tsc = path_bin / "tsc"
            nsh_tsc = repo / "clients/nsh/node_modules/.bin/tsc"
            root_tsc = repo / "node_modules/.bin/tsc"
            gui_tsc = repo / "clients/gui/node_modules/.bin/tsc"
            explicit_tsc = base / "explicit/tsc"
            for tool in (path_tsc, nsh_tsc, root_tsc, gui_tsc, explicit_tsc):
                tool.parent.mkdir(parents=True, exist_ok=True)
                tool.write_text("#!/bin/sh\nexit 0\n")
                tool.chmod(0o755)

            self.assertEqual(sync_nsh.resolve_tsc(repo, explicit_tsc, str(path_bin)), explicit_tsc)
            self.assertEqual(sync_nsh.resolve_tsc(repo, None, str(path_bin)), nsh_tsc)
            nsh_tsc.unlink()
            self.assertEqual(sync_nsh.resolve_tsc(repo, None, str(path_bin)), path_tsc)
            self.assertEqual(sync_nsh.resolve_tsc(repo, None, ""), root_tsc)
            root_tsc.unlink()
            self.assertIsNone(sync_nsh.resolve_tsc(repo, None, ""))


class NshTypecheckRoutingTests(unittest.TestCase):
    def test_ci_scope_and_check_changed_route_nsh_typecheck(self):
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
        triggers = (
            "clients/nsh/App.tsx",
            "clients/nsh/types/generated/areal-nsh-native.d.ts",
            "clients/client-ts/src/host-errors/index.ts",
            "clients/gui/packages/client/generated/host-protocol.d.ts",
            "clients/gui/packages/ui-tokens/src/index.ts",
            "packages/ui-tokens/src/generated/theme-defaults.ts",
            "schemas/areal-host-protocol-v1.json",
            "scripts/sync-nsh-types.py",
            "unmapped/new-surface.ts",
        )
        for p in triggers:
            self.assertTrue(scope.impact([p])["nsh_typecheck"], p)
            plan = scope.build_plan([p], {"baseRevision": "base"}, manifest)
            item = next(i for i in plan["items"] if i["id"] == "nsh-typecheck")
            self.assertEqual(
                (item["group"], item["command"]), ("nsh-typecheck", ["make", "nsh-typecheck"])
            )
            for phase in ("contracts", "commit"):
                self.assertIn(
                    "nsh-typecheck", {i["id"] for i in checks.select_checks(plan, phase, {})}
                )
            self.assertNotIn(
                "nsh-typecheck", {i["id"] for i in checks.select_checks(plan, "push", {})}
            )
            checks.prepare_push(ROOT, plan)
            expected_in_push = p.startswith("clients/nsh/") and p.endswith((".ts", ".tsx"))
            self.assertEqual(
                "push-nsh-typecheck" in {i["id"] for i in checks.select_checks(plan, "push", {})},
                expected_in_push,
                p,
            )
            if p != "unmapped/new-surface.ts":
                self.assertTrue(checks.check_input("nsh-typecheck", p, None), p)
        for p in ("clients/gui/renderer/src/App.tsx", "core/engine/src/lib.rs", "docs/features.md"):
            self.assertFalse(scope.impact([p])["nsh_typecheck"], p)
            plan = scope.build_plan([p], {"baseRevision": "base"}, manifest)
            self.assertNotIn("nsh-typecheck", {i["id"] for i in plan["items"]})
            self.assertFalse(checks.check_input("nsh-typecheck", p, None), p)

    def test_sync_nsh_types_typecheck_rejects_theme_json_drift(self):
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp) / "repo"
            for rel in (
                "scripts/sync-nsh-tokens.mjs",
                "packages/ui-tokens/tokens.json",
                "packages/ui-tokens/scripts/nsh-export.mts",
                "packages/ui-tokens/src/theme.ts",
                "packages/ui-tokens/src/generated/theme-defaults.ts",
                "packages/ui-tokens/src/generated/palette.ts",
                "clients/nsh/tsconfig.typecheck.json",
                "clients/nsh/nsh.json",
                "clients/nsh/theme.json",
                "clients/nsh/ui-kit/tokens.ts",
                "clients/nsh/ui-kit/desktopTokens.ts",
            ):
                dst = stage / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes((ROOT / rel).read_bytes())
            shutil.copytree(
                ROOT / "clients/nsh/types/generated", stage / "clients/nsh/types/generated"
            )
            tsc_marker = stage / "tsc-invoked.marker"
            copy_marker = stage / "copy-invoked.marker"
            fake_tsc = stage / "fake-tsc"
            fake_tsc.write_text(f'#!/bin/sh\necho ran > "{tsc_marker}"\nexit 0\n')
            fake_tsc.chmod(0o755)
            fake_copy = stage / "clients/nsh/scripts/check-ui-copy.mjs"
            fake_copy.parent.mkdir(parents=True, exist_ok=True)
            fake_copy.write_text(
                'import { writeFileSync } from "node:fs";\n'
                f'writeFileSync({json.dumps(str(copy_marker))}, "ran\\n");\n'
            )

            with patch.dict(os.environ, {"AREAL_SKIP_DUP_TOKEN_SYNC": ""}):
                self.assertEqual(
                    sync_nsh.main(["--typecheck", "--root", str(stage), "--tsc", str(fake_tsc)]),
                    0,
                )
            self.assertTrue(tsc_marker.is_file())
            self.assertTrue(copy_marker.is_file())
            tsc_marker.unlink()
            copy_marker.unlink()

            theme = stage / "clients/nsh/theme.json"
            original = theme.read_text(encoding="utf-8")
            drifted = json.loads(original)
            drifted["cssVars"]["theme"]["shimmer-duration"] = "9999"
            theme.write_text(json.dumps(drifted, indent=2) + "\n", encoding="utf-8")
            with patch.dict(os.environ, {"AREAL_SKIP_DUP_TOKEN_SYNC": ""}):
                self.assertNotEqual(
                    sync_nsh.main(["--typecheck", "--root", str(stage), "--tsc", str(fake_tsc)]),
                    0,
                )
            # Fail-fast: token drift must reject before spawning tsc or check-ui-copy.
            self.assertFalse(tsc_marker.exists())
            self.assertFalse(copy_marker.exists())

            # Dedup env is respected only when explicitly set by check-changed after push-nsh-token-sync.
            with patch.dict(os.environ, {"AREAL_SKIP_DUP_TOKEN_SYNC": "1"}):
                self.assertEqual(
                    sync_nsh.main(["--typecheck", "--root", str(stage), "--tsc", str(fake_tsc)]),
                    0,
                )
            self.assertTrue(tsc_marker.is_file())

    def test_sync_nsh_types_typecheck_runs_and_enforces_chrome_budget(self):
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp).resolve() / "repo"
            (stage / "clients/nsh/scripts").mkdir(parents=True)
            shutil.copy2(
                ROOT / "clients/nsh/tsconfig.typecheck.json",
                stage / "clients/nsh/tsconfig.typecheck.json",
            )
            shutil.copytree(
                ROOT / "clients/nsh/types/generated", stage / "clients/nsh/types/generated"
            )
            fake_tsc = stage / "fake-tsc"
            fake_tsc.write_text("#!/bin/sh\nexit 0\n")
            fake_tsc.chmod(0o755)

            budget_marker = stage / "budget-invoked.marker"
            budget_test_marker = stage / "budget-test-invoked.marker"
            budget_fail_flag = stage / "budget.fail"

            (stage / "clients/nsh/scripts/check-chrome-budget.test.mjs").write_text(
                'import { writeFileSync } from "node:fs";\n'
                f'writeFileSync({json.dumps(str(budget_test_marker))}, "ran\\n");\n',
                encoding="utf-8",
            )
            (stage / "clients/nsh/scripts/check-chrome-budget.mjs").write_text(
                'import { existsSync, writeFileSync } from "node:fs";\n'
                f'writeFileSync({json.dumps(str(budget_marker))}, process.argv.slice(2).join(" ") + "\\n");\n'
                f"if (existsSync({json.dumps(str(budget_fail_flag))})) {{ process.exit(1); }}\n",
                encoding="utf-8",
            )

            self.assertEqual(
                sync_nsh.main(["--typecheck", "--root", str(stage), "--tsc", str(fake_tsc)]),
                0,
            )
            self.assertTrue(budget_test_marker.is_file())
            self.assertEqual(
                budget_marker.read_text(encoding="utf-8").strip(),
                f"--root {stage / 'clients/nsh'}",
            )

            budget_fail_flag.write_text("fail\n", encoding="utf-8")
            self.assertNotEqual(
                sync_nsh.main(["--typecheck", "--root", str(stage), "--tsc", str(fake_tsc)]),
                0,
            )


if __name__ == "__main__":
    unittest.main()
