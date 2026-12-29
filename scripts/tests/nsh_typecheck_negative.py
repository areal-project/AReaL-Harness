"""使用 NSH/PATH/工作区 TypeScript 编译器的零 .nsh/ 验证与非空洞反例测试，由 make nsh-typecheck 运行。"""

import importlib.util
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("sync_nsh_types", ROOT / "scripts/sync-nsh-types.py")
sync_nsh = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sync_nsh)


def _prepare_zero_nsh_workspace(stage: Path) -> None:
    shutil.copytree(
        ROOT / "clients/nsh",
        stage / "clients/nsh",
        ignore=lambda _d, names: [n for n in names if n in {".nsh", "target"}],
    )
    (stage / "clients/gui").mkdir(parents=True, exist_ok=True)
    (stage / "packages").mkdir(parents=True, exist_ok=True)
    for rel in ("clients/client-ts", "clients/gui/packages", "packages/ui-tokens", "schemas"):
        (stage / rel).symlink_to(ROOT / rel)


class NshZeroDotNshAndNegativeTests(unittest.TestCase):
    def test_zero_dot_nsh_passes_and_rejects_broken_native_and_protocol_usage(self):
        tsc = sync_nsh.resolve_tsc(ROOT)
        self.assertIsNotNone(
            tsc,
            "tsc not found in clients/nsh/node_modules/.bin/tsc, PATH, or fallback node_modules",
        )
        assert tsc is not None
        self.assertTrue(tsc.is_file(), f"tsc binary missing ({tsc})")
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp) / "workspace"
            _prepare_zero_nsh_workspace(stage)
            self.assertFalse((stage / "clients/nsh/.nsh").exists())
            self.assertEqual(
                sync_nsh.main(["--check", "--typecheck", "--root", str(stage), "--tsc", str(tsc)]),
                0,
            )

            probes = (
                (
                    "_negative_native_probe.ts",
                    'import { SessionBridge } from "areal-nsh-native";\n'
                    "const bridge = new SessionBridge();\n"
                    "bridge.nonExistentNativeMethod();\n"
                    'SessionBridge.confirmSurfaceParent(123, "conn");\n',
                    ("TS2339", "TS2345"),
                ),
                (
                    "_negative_protocol_probe.ts",
                    'import type { GatewayControl } from "../gui/packages/client/generated/host-protocol";\n'
                    "export const brokenControl: GatewayControl = 42;\n",
                    ("TS2322",),
                ),
            )
            cfg = stage / "clients/nsh/tsconfig.typecheck.json"
            for name, code, expected_codes in probes:
                probe = stage / "clients/nsh" / name
                probe.write_text(code, encoding="utf-8")
                res = subprocess.run(
                    [str(tsc), "--noEmit", "-p", str(cfg)],
                    cwd=stage,
                    text=True,
                    capture_output=True,
                    check=False,
                )
                probe.unlink()
                out = res.stdout + res.stderr
                self.assertNotEqual(res.returncode, 0, name)
                for err_code in expected_codes:
                    self.assertIn(err_code, out, f"{name} missing {err_code}")


if __name__ == "__main__":
    unittest.main()
