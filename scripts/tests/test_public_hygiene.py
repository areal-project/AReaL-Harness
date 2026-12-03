import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "check_public_hygiene", ROOT / "scripts/check-public-hygiene.py"
)
hygiene = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(hygiene)


class PublicHygieneTests(unittest.TestCase):
    def test_detects_internal_terms_machine_paths_and_secrets(self):
        with tempfile.TemporaryDirectory(prefix="areal-hygiene-test-") as tmp:
            root = Path(tmp)
            (root / "bad-internal.ts").write_text(
                'const url = "https://code.ali" + "pay.com";\n'
                'const direct = "https://code.alipay.com/profile";\n',
                encoding="utf-8",
            )
            (root / "bad-path.md").write_text(
                "archive: /Users/alice/Desktop/private-notes\n",
                encoding="utf-8",
            )
            (root / "bad-key.txt").write_text(
                "-----BEGIN RSA PRIVATE KEY-----\n",
                encoding="utf-8",
            )
            (root / "good.md").write_text(
                "Example path: /Users/example/project\n",
                encoding="utf-8",
            )
            errors = hygiene.check_root(root)
            joined = "\n".join(errors)
            self.assertIn("bad-internal.ts:2: [internal-term]", joined)
            self.assertIn("bad-path.md:1: [machine-path]", joined)
            self.assertIn("bad-key.txt:1: [private-key]", joined)
            self.assertNotIn("good.md", joined)

    def test_repository_passes_public_hygiene(self):
        self.assertEqual(hygiene.check_root(ROOT), [])

    def test_cli_accepts_all_flag(self):
        with tempfile.TemporaryDirectory(prefix="areal-hygiene-cli-") as tmp:
            root = Path(tmp)
            (root / "ok.md").write_text("clean content\n", encoding="utf-8")
            self.assertEqual(hygiene.main(["--root", str(root), "--all"]), 0)


if __name__ == "__main__":
    unittest.main()
