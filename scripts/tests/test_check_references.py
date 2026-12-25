"""一致性检查：文档里的反引号路径与孤儿脚本入口校验。"""

import importlib.util
import json
from pathlib import Path
import subprocess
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


if __name__ == "__main__":
    unittest.main()
