"""一致性检查：文档里的反引号路径与孤儿脚本入口校验。"""

import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "check_references", ROOT / "scripts/check-references.py"
)
checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checks)


class DocPathChecks(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="areal-references-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        subprocess.run(["git", "init", "-q"], cwd=self.root, check=True)
        self.enterContext(patch.object(checks, "ROOT", self.root))

    def _write(self, rel, content):
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        return rel

    def test_missing_path_fails_but_gitignored_build_output_does_not(self):
        self._write(".gitignore", "/services/app/generated/\n")
        self._write("AGENTS.md", "`services/app/generated/store.cjs`\n`scripts/gone.py`\n")
        problems = checks.missing_doc_paths({"AGENTS.md", ".gitignore"})
        self.assertEqual(problems, ["AGENTS.md: 反引号路径不存在：scripts/gone.py"])

    def test_docs_and_test_manifest_alone_do_not_mask_orphan_scripts(self):
        files = {
            self._write("docs/guides/manual.md", "Run `node scripts/docs-only-smoke.mjs`.\n"),
            self._write("docs/development/testing.md", "Run `python3 scripts/dev-only.py`.\n"),
            self._write("clients/gui/README.md", "Run `clients/gui/scripts/readme-only.mjs`.\n"),
            self._write(
                "clients/gui/scripts/test-manifest.json",
                json.dumps(
                    [
                        {
                            "script": "test:real",
                            "testFiles": ["scripts/manifest-only-smoke.mjs"],
                        }
                    ]
                ),
            ),
            self._write(
                "clients/gui/package.json",
                json.dumps({"scripts": {"test:real": "node scripts/real-entry.mjs"}}),
            ),
            self._write("scripts/docs-only-smoke.mjs", "console.log('dead');\n"),
            self._write("scripts/dev-only.py", "print('dead')\n"),
            self._write("clients/gui/scripts/readme-only.mjs", "console.log('dead');\n"),
            self._write("clients/gui/scripts/manifest-only-smoke.mjs", "console.log('dead');\n"),
            self._write("clients/gui/scripts/real-entry.mjs", 'import "./helper.mts";\n'),
            self._write("clients/gui/scripts/helper.mts", "export const ok = true;\n"),
        }
        self.assertEqual(
            checks.orphan_scripts(files),
            [
                "clients/gui/scripts/manifest-only-smoke.mjs",
                "clients/gui/scripts/readme-only.mjs",
                "scripts/dev-only.py",
                "scripts/docs-only-smoke.mjs",
            ],
        )

    def test_python_imports_and_discovered_tests_keep_helpers_reachable(self):
        files = {
            self._write("Makefile", "smoke:\n\tpython3 scripts/runner.py\n"),
            self._write("scripts/runner.py", "from shared_helper import run\nrun()\n"),
            self._write("scripts/shared_helper.py", "def run(): pass\n"),
            self._write("scripts/tests/test_tool.py", 'tool = load("tool-cli")\n'),
            self._write("scripts/tool-cli.py", "print('ok')\n"),
            self._write("scripts/unreferenced.py", "print('orphan')\n"),
        }
        self.assertEqual(checks.orphan_scripts(files), ["scripts/unreferenced.py"])

    def test_missing_entry_references_still_checks_test_manifest(self):
        files = {
            self._write(
                "clients/gui/scripts/test-manifest.json",
                json.dumps(
                    [
                        {
                            "script": "test:real",
                            "testFiles": ["scripts/missing-smoke.mjs"],
                        }
                    ]
                ),
            ),
        }
        self.assertEqual(
            checks.missing_entry_references(files),
            ["clients/gui/scripts/test-manifest.json: 引用的文件不存在：scripts/missing-smoke.mjs"],
        )

    def test_python_test_fixture_strings_do_not_mask_real_orphan_scripts(self):
        # 即使外层 Python 测试源码自身在写临时夹具的字符串里出现 Path(__file__) / "real-cli.py"
        # 或 load("tool-cli")，ast 解析也绝不能把仓库里真实存在的同名孤儿脚本标为可达。
        files = {
            self._write(
                "scripts/tests/test_fixture_example.py",
                (
                    "from pathlib import Path\n"
                    "def make_tmp(root):\n"
                    '    (root / "scripts/docs-only-smoke.mjs").write_text("ok")\n'
                    '    (root / "t.py").write_text(\n'
                    "        'p = Path(__file__).resolve().parents[1] / \"real-cli.py\"\\n'\n"
                    "        'm = load(\"tool-cli\")\\n'\n"
                    "    )\n"
                    '    other = "clients/gui/scripts/mock-orphan.mjs"\n'
                    "    return other\n"
                    'ACTUAL_TARGET = Path(__file__).resolve().parents[1] / "actual-cli.py"\n'
                ),
            ),
            self._write("docs/guides/manual.md", "Run `node scripts/docs-only-smoke.mjs`.\n"),
            self._write("scripts/docs-only-smoke.mjs", "console.log('orphan');\n"),
            self._write("clients/gui/scripts/mock-orphan.mjs", "console.log('orphan');\n"),
            self._write("scripts/real-cli.py", "print('orphan despite fixture string')\n"),
            self._write("scripts/tool-cli.py", "print('orphan despite load string')\n"),
            self._write("scripts/actual-cli.py", "print('reachable via real AST expr')\n"),
        }
        self.assertEqual(
            checks.orphan_scripts(files),
            [
                "clients/gui/scripts/mock-orphan.mjs",
                "scripts/docs-only-smoke.mjs",
                "scripts/real-cli.py",
                "scripts/tool-cli.py",
            ],
        )

    def test_r_script_001_blocks_new_registered_standalone_smoke_and_enforces_ratchet(self):
        baseline_path = self.root / "scripts/check-references-baseline.json"
        baseline_path.parent.mkdir(parents=True, exist_ok=True)
        baseline_path.write_text(
            json.dumps(
                {
                    "orphanScripts": [],
                    "standaloneSmokeAllowlist": [
                        "scripts/grandfathered-smoke.py",
                        "clients/gui/scripts/grandfathered-probe.mjs",
                    ],
                }
            )
            + "\n"
        )
        # 1. 新增已登记的顶层独立 smoke 即使在 Makefile 有入口也必须失败。
        files_with_new = {
            self._write(
                "Makefile",
                (
                    "smoke:\n"
                    "\tpython3 scripts/grandfathered-smoke.py\n"
                    "\tpython3 scripts/foo-smoke.py\n"
                    "\tnode clients/gui/scripts/grandfathered-probe.mjs\n"
                    "\tnode clients/gui/scripts/suites/chat.suite.mjs\n"
                ),
            ),
            self._write("scripts/grandfathered-smoke.py", "print('legacy')\n"),
            self._write("scripts/foo-smoke.py", "print('new standalone')\n"),
            self._write("clients/gui/scripts/grandfathered-probe.mjs", "console.log('legacy')\n"),
            self._write("clients/gui/scripts/suites/chat.suite.mjs", "console.log('suite')\n"),
            "scripts/check-references-baseline.json",
        }
        self.assertEqual(checks.orphan_scripts(files_with_new), [])
        with (
            patch.object(checks, "BASELINE", baseline_path),
            patch.object(checks, "tracked", return_value=sorted(files_with_new)),
        ):
            self.assertEqual(checks.main(), 1)
        problems = checks.check_standalone_smoke_scripts(
            files_with_new,
            ["scripts/grandfathered-smoke.py", "clients/gui/scripts/grandfathered-probe.mjs"],
        )
        self.assertEqual(len(problems), 1)
        self.assertIn("scripts/foo-smoke.py", problems[0])
        self.assertIn("R-SCRIPT-001", problems[0])

        # 2. 仅保留白名单存量 + suites/ 领域套件通过。
        files_allowed = files_with_new - {"scripts/foo-smoke.py"}
        self.assertEqual(
            checks.check_standalone_smoke_scripts(
                files_allowed,
                ["scripts/grandfathered-smoke.py", "clients/gui/scripts/grandfathered-probe.mjs"],
            ),
            [],
        )

        # 3. 删除存量白名单文件但未收紧 standaloneSmokeAllowlist 必须报错。
        files_removed = files_allowed - {"clients/gui/scripts/grandfathered-probe.mjs"}
        stale_problems = checks.check_standalone_smoke_scripts(
            files_removed,
            ["scripts/grandfathered-smoke.py", "clients/gui/scripts/grandfathered-probe.mjs"],
        )
        self.assertEqual(len(stale_problems), 1)
        self.assertIn("clients/gui/scripts/grandfathered-probe.mjs", stale_problems[0])
        self.assertIn("--write", stale_problems[0])

    def test_write_only_prunes_standalone_allowlist_and_rejects_same_count_rename(self):
        baseline_path = self.root / "scripts/check-references-baseline.json"
        baseline_path.parent.mkdir(parents=True, exist_ok=True)
        initial = {
            "orphanScripts": [],
            "standaloneSmokeAllowlist": [
                "scripts/keep-smoke.py",
                "scripts/old-smoke.py",
            ],
        }
        baseline_path.write_text(json.dumps(initial, indent=2) + "\n")

        # 同数换名（old-smoke.py -> new-smoke.py）：--write 必须拒绝且不得写入 new-smoke.py。
        renamed_files = {
            self._write(
                "Makefile",
                "smoke:\n\tpython3 scripts/keep-smoke.py\n\tpython3 scripts/new-smoke.py\n",
            ),
            self._write("scripts/keep-smoke.py", "print('keep')\n"),
            self._write("scripts/new-smoke.py", "print('new')\n"),
            "scripts/check-references-baseline.json",
        }
        with (
            patch.object(checks, "BASELINE", baseline_path),
            patch.object(checks, "tracked", return_value=sorted(renamed_files)),
            patch.object(sys, "argv", ["check-references.py", "--write"]),
        ):
            self.assertEqual(checks.main(), 1)
        self.assertEqual(json.loads(baseline_path.read_text()), initial)

        # 纯删除（删除 old-smoke.py 且无新增）：--write 必须成功收紧为交集。
        pruned_files = {
            self._write("Makefile", "smoke:\n\tpython3 scripts/keep-smoke.py\n"),
            self._write("scripts/keep-smoke.py", "print('keep')\n"),
            "scripts/check-references-baseline.json",
        }
        with (
            patch.object(checks, "BASELINE", baseline_path),
            patch.object(checks, "tracked", return_value=sorted(pruned_files)),
            patch.object(sys, "argv", ["check-references.py", "--write"]),
        ):
            self.assertEqual(checks.main(), 0)
        self.assertEqual(
            json.loads(baseline_path.read_text()),
            {"orphanScripts": [], "standaloneSmokeAllowlist": ["scripts/keep-smoke.py"]},
        )


if __name__ == "__main__":
    unittest.main()
