"""Tests for the isolated, diff-scoped zero-token mutation gate."""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
GATE = ROOT / "scripts/mutation-gate.mjs"


class MutationGateTests(unittest.TestCase):
    def fixture(self, source: str, test: str) -> tuple[tempfile.TemporaryDirectory, Path]:
        temporary = tempfile.TemporaryDirectory()
        root = Path(temporary.name)
        (root / "src").mkdir()
        (root / "src/module.js").write_text(source)
        (root / "test.js").write_text(test)
        subprocess.run(["git", "init", "-q"], cwd=root, check=True)
        subprocess.run(["git", "config", "user.name", "Mutation Fixture"], cwd=root, check=True)
        subprocess.run(
            ["git", "config", "user.email", "mutation@example.invalid"], cwd=root, check=True
        )
        subprocess.run(["git", "add", "."], cwd=root, check=True)
        subprocess.run(["git", "commit", "-qm", "fixture"], cwd=root, check=True)
        return temporary, root

    def run_gate(self, root: Path, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["node", str(GATE), *args],
            cwd=root,
            text=True,
            capture_output=True,
            timeout=15,
        )

    def test_fixture_kills_predicate_and_error_mutants_without_dirtying_checkout(self):
        temporary, root = self.fixture(
            "export function check(value) {\n"
            "  try { if (value === 'error') throw Error('boom'); if (value === 'edge') return 2 < 2; return value > 0 && value < 2; }\n"
            "  catch (error) { return error.message; }\n"
            "}\n",
            "import assert from 'node:assert/strict';\n"
            "import { check } from './src/module.js';\n"
            "assert.equal(check(1), true);\n"
            "assert.equal(check(1.5), true);\n"
            "assert.equal(check(2), false);\n"
            "assert.equal(check('edge'), false);\n"
            "assert.equal(check(0), false);\n"
            "assert.equal(check('error'), 'boom');\n",
        )
        self.addCleanup(temporary.cleanup)
        before = (root / "src/module.js").read_bytes()
        result = self.run_gate(
            root,
            "--files",
            "src/module.js",
            "--test-cmd",
            "node --test test.js",
            "--max-mutants",
            "12",
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        summary = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(summary["survived"], 0)
        self.assertEqual(summary["killRate"], 1)
        self.assertEqual((root / "src/module.js").read_bytes(), before)
        self.assertEqual(
            subprocess.run(
                ["git", "status", "--porcelain"], cwd=root, capture_output=True, text=True
            ).stdout,
            "",
        )

    def test_vacuous_test_is_rejected_by_a_surviving_real_mutant(self):
        temporary, root = self.fixture(
            "export function allowed(value) { return value === 'yes'; }\n",
            "import assert from 'node:assert/strict';\n"
            "import { allowed } from './src/module.js';\n"
            "assert.equal(typeof allowed, 'function');\n",
        )
        self.addCleanup(temporary.cleanup)
        result = self.run_gate(
            root,
            "--files",
            "src/module.js",
            "--test-cmd",
            "node --test test.js",
            "--max-mutants",
            "2",
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("SURVIVED src/module.js:1", result.stderr)
        summary = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertGreater(summary["survived"], 0)

    def test_real_side_chat_module_has_full_kill_rate(self):
        result = subprocess.run(
            [
                "node",
                str(GATE),
                "--files",
                "clients/client-ts/src/side-chat-session/side-chat-session.ts",
                "--test-cmd",
                "node --test clients/client-ts/src/side-chat-session/side-chat-session.test.ts",
                "--max-mutants",
                "6",
                "--timeout-ms",
                "5000",
            ],
            cwd=ROOT,
            text=True,
            capture_output=True,
            timeout=15,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        summary = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertGreater(summary["total"], 0)
        self.assertEqual(summary["survived"], 0)
        self.assertEqual(summary["killRate"], 1)


if __name__ == "__main__":
    unittest.main()
