import contextlib
import importlib.util
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "baseline-diff.py"
SPEC = importlib.util.spec_from_file_location("baseline_diff", SCRIPT)
baseline_diff = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(baseline_diff)


class BaselineDiffTests(unittest.TestCase):
    def compare(self, before, after):
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(baseline_diff, "ROOT", Path(directory)),
            patch.object(baseline_diff, "worktree", return_value=("abc", Path(directory) / "base")),
            patch.object(baseline_diff, "run", side_effect=(before, after)),
            patch.object(sys, "argv", [str(SCRIPT), "--base", "abc", "--command", "runner"]),
            contextlib.redirect_stdout(io.StringIO()) as stdout,
            contextlib.redirect_stderr(stdout),
        ):
            return baseline_diff.main(), stdout.getvalue()

    def test_red_exits_without_evidence_are_unattributed(self):
        for base, head in (
            ("build failed", "worker crashed"),
            ("test approval ... FAILED", "test approval ... FAILED"),
            ("", ""),
        ):
            with self.subTest(head=head):
                code, output = self.compare((1, base), (1, head))
                self.assertNotEqual(code, 0)
                self.assertIn("未归因", output)

    def test_interrupted_baseline_cannot_establish_new_case_regression(self):
        code, output = self.compare((2, "worker crashed"), (1, "test approval ... FAILED"))
        self.assertEqual(code, 2)
        self.assertIn("未归因", output)

    def test_green_case_cannot_hide_process_failure(self):
        code, output = self.compare((0, "test reader ... ok"), (2, "test reader ... ok\nabort"))
        self.assertNotEqual(code, 0)
        self.assertIn("回归", output)

    def test_changed_diagnostic_for_same_case_needs_attribution(self):
        common = "test reader ... FAILED\nAssertionError: approval missing\n"
        for head in (common.replace("approval missing", "focus lost"), common + "worker crashed"):
            with self.subTest(head=head):
                code, output = self.compare((1, common), (1, head))
                self.assertNotEqual(code, 0)
                self.assertIn("未归因", output)

    def test_same_failure_and_green_candidate(self):
        self.assertEqual(
            self.compare(
                (
                    1,
                    "✖ approval (3ms)\nℹ duration_ms 6.0\nAssertionError: expected input to be hidden",
                ),
                (
                    1,
                    "✖ approval (7ms)\nℹ duration_ms 9.1\nAssertionError: expected input to be hidden",
                ),
            )[0],
            0,
        )
        message = "AssertionError [ERR_ASSERTION]: approval replaces ordinary input"
        self.assertEqual(self.compare((1, message), (1, message))[0], 0)
        self.assertEqual(self.compare((1, "failed"), (0, "ok"))[0], 0)
