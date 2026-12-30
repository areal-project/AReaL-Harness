import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("review", Path(__file__).parents[1] / "pre-review.py")
review = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(review)


class ReviewCommentsTests(unittest.TestCase):
    def test_added_production_lines(self):
        for path, line in [
            ("core/a.rs", "// === header"),
            ("runtime/a.rs", "// ---"),
            ("scripts/a.py", "# === header"),
            ("core/a.rs", "#[allow(dead_code)]"),
            ("clients/a.ts", "// eslint-disable-next-line no-unused-vars"),
            ("clients/a.js", "/* oxlint-disable */"),
            ("clients/a.ts", "// @ts-ignore"),
            ("scripts/a.py", "import foo  # noqa"),
            ("core/a.rs", "// PR-123 removed it"),
            ("runtime/a.rs", "run(); // Wave 2"),
            ("clients/a.ts", "/* Phase 3 */"),
            ("scripts/a.py", "# fixed in abcdef123"),
        ]:
            with self.subTest(line=line):
                self.assertTrue(review.comment_violation(path, line))

    def test_technical_comments_and_nonproduction_files(self):
        for path, line in [
            ("core/a.rs", "// Darwin uses a signed device number"),
            ("core/a.rs", '#[allow(dead_code, reason = "generated bindings")]'),
            ("clients/a.ts", "/** @ts-check */"),
            ("clients/a.ts", "// @ts-ignore: vendor type missing"),
            ("clients/a.ts", "// oxlint-disable-next-line foo -- SDK owns the callback"),
            ("scripts/a.py", "import foo  # noqa: E402"),
            ("scripts/a.py", 's = "# PR-123"'),
            ("core/a.rs", 'let s = "// Wave 2";'),
            ("core/a.rs", "// timeout is 10000000 ns"),
            ("clients/a.ts", "// alpha channel in #aabbcc80"),
            ("clients/a.spec.ts", "// ==="),
            ("core/a_tests.rs", "// ==="),
            ("scripts/test_a.py", "# ==="),
            ("runtime/tests/a.rs", "// ==="),
            ("clients/fixtures/a.ts", "// ==="),
            ("core/docs/a.rs", "// ==="),
            ("other/a.rs", "// ==="),
        ]:
            with self.subTest(path=path, line=line):
                self.assertIsNone(review.comment_violation(path, line))

    def test_git_diff_ignores_context_and_removals(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))

        def git(*args):
            subprocess.run(["git", *args], cwd=root, check=True, capture_output=True)

        git("init")
        path = root / "core/a.rs"
        path.parent.mkdir()
        path.write_text("// === old\n// PR-1\n")
        git("add", ".")
        git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base")
        path.write_text(
            '// === old\n#[allow(\n    dead_code,\n    reason = "generated"\n)]\n// Wave 3\n'
        )
        errors = review.review_comments(root, "HEAD", ["core/a.rs"])
        self.assertEqual(len(errors), 1)
        self.assertIn("core/a.rs:6", errors[0])
        git("add", ".")
        (root / "core/b.rs").write_text("// ---\n")
        errors = review.review_comments(root, "HEAD", ["core/a.rs", "core/b.rs"])
        self.assertCountEqual([e.split(": ")[0] for e in errors], ["core/a.rs:6", "core/b.rs:1"])

    def test_ruff_checks_unused_noqa(self):
        steps = review.build_steps(review.ROOT, ["scripts/pre-review.py"])
        command = next(step["cmd"] for step in steps if step["id"] == "python-ruff-check")
        self.assertIn("RUF100", command)
