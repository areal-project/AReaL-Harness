"""Unittest discovery bridge for scripts/tests/test_verify_domain_contract.mjs."""

from __future__ import annotations

from pathlib import Path
import shutil
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]


class VerifyDomainContractNodeTests(unittest.TestCase):
    def test_node_domain_contract_harness_suite(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "node runtime is required")
        proc = subprocess.run(
            [node, "--test", str(ROOT / "scripts/tests/test_verify_domain_contract.mjs")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            f"verify-domain-contract Node tests failed:\n{proc.stdout}\n{proc.stderr}",
        )


if __name__ == "__main__":
    unittest.main()
