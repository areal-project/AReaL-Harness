"""Offline checks. Requires local origin/main history. Never invokes a live model."""

import argparse
import copy
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("review_eval", Path(__file__).with_name("review-eval.py"))
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)
CASES = json.loads(runner.CASES.read_text())


def finding(severity="P1"):
    return dict(
        severity=severity,
        file="app.py",
        line=2,
        title="bad",
        trigger="reopen",
        evidence="stale read",
        falsification_check="no guard",
    )


class ReviewEval(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        shared = patch.object(runner, "history", return_value=runner.history())
        shared.start()
        cls.addClassCleanup(shared.stop)

    def test_main_history(self):
        runner.validate(CASES)
        self.assertEqual(len(CASES), 15)
        self.assertEqual(sum(c["kind"] == "bug" for c in CASES), 10)
        for case in CASES:
            self.assertEqual(case["kind"] == "clean", case["ground_truth"] is None)
            if case["kind"] == "clean":
                self.assertIsInstance(case["pr_number"], int)
            else:
                path = case["ground_truth"]["location"].split(":")[0]
                # 真值所在文件必须出现在原始变更中。
                diff = runner.git("diff", "--name-only", case["base_sha"], case["head_sha"], "--", path)
                self.assertEqual(diff.decode().strip(), path)

    def test_rejects_fix_in_snapshot_and_wrong_pr(self):
        case = copy.deepcopy(CASES[0])
        fix = case["ground_truth"]["fix_ref"]
        fix["fix_pr"] = 1
        with self.assertRaisesRegex(ValueError, "commit or PR"):
            runner.validate([case])
        fix.update(fix_sha=case["head_sha"], fix_pr=case["pr_number"])
        with self.assertRaisesRegex(ValueError, "fix must follow"):
            runner.validate([case])
        case["base_sha"] = case["head_sha"]
        with self.assertRaisesRegex(ValueError, "empty diff"):
            runner.validate([case])

    def test_no_future_objects_or_source_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()

            def git(*args):
                return runner.git(
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "commit.gpgsign=false",
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.org",
                    *args,
                    root=root,
                )

            git("init", "-q", "--template=")
            (root / "a").write_text("bug")
            (root / "REVIEW.md").write_text("historical")
            git("add", ".")
            git("commit", "-qm", "before")
            head = git("rev-parse", "HEAD").decode().strip()
            (root / "a").write_text("future fix")
            git("commit", "-qam", "after")
            future = git("rev-parse", "HEAD").decode().strip()
            git("tag", "answer")
            snapshot = runner.snapshot(Path(tmp), head, "candidate", root=root)
            self.assertEqual((snapshot / "REVIEW.md").read_text(), "candidate")
            self.assertEqual((snapshot / "a").read_text(), "bug")
            self.assertEqual((root / "a").read_text(), "future fix")
            self.assertFalse((snapshot / ".git").exists())
            for args in (["cat-file", "-e", future], ["rev-parse", "--verify", "answer"]):
                with self.assertRaises(subprocess.CalledProcessError):
                    runner.git(*args, root=snapshot, stderr=subprocess.DEVNULL)

    def test_rejects_escaping_symlink(self):
        def checkout(command, *args, **kwargs):
            if command == "checkout-index":
                (Path(tmp) / "snapshot" / "leak").symlink_to("../outside")

        with tempfile.TemporaryDirectory() as tmp, patch.object(runner, "git", side_effect=checkout):
            with self.assertRaisesRegex(ValueError, "symlink"):
                runner.snapshot(Path(tmp), "commit", "rules")

    def test_actions_cannot_start_live_evaluation(self):
        with (
            patch.dict(runner.os.environ, GITHUB_ACTIONS="true"),
            patch.object(runner.sys, "argv", ["review-eval.py"]),
            patch("sys.stderr", new=io.StringIO()) as stderr,
            patch.object(runner, "codex") as call,
        ):
            with self.assertRaises(SystemExit):
                runner.main()
            self.assertIn("live review is disabled", stderr.getvalue())
            call.assert_not_called()

    def test_cli_boundary_and_last_message(self):
        def fake(command, **kwargs):
            self.assertEqual(command[-1], "-")
            self.assertIn("read-only", command)
            self.assertIn("--ephemeral", command)
            self.assertIn("--ignore-user-config", command)
            for flag in ("shell_tool", "hooks", "plugins", "memories"):
                self.assertIn(["--disable", flag], [command[i : i + 2] for i in range(len(command))])
            self.assertEqual(kwargs["input"], "patch")
            Path(command[command.index("-o") + 1]).write_text('{"findings":[]}')
            return subprocess.CompletedProcess(command, 0, stdout="misleading trace")

        with patch.object(runner.subprocess, "run", side_effect=fake):
            self.assertEqual(
                runner.codex(Path.cwd(), "stub", "high", runner.REVIEW, "patch"), {"findings": []}
            )
        for bad in ('{"findings":{}}', '{"findings":[{}]}', "{} {}"):
            with self.assertRaises((ValueError, KeyError)):
                runner.parse_result(bad, runner.REVIEW)
        with self.assertRaises(ValueError):
            runner.parse_result('{"verdict":"caught","rationale":"?"}', runner.JUDGE)

    def test_split_preserves_every_character(self):
        diff = "diff --git a/a b/a\n" + "+large\n" * 10 + "diff --git a/b b/b\n+tail"
        parts = list(runner.split_diff(diff, 32))
        self.assertEqual("".join(parts), diff)
        self.assertTrue(all(len(p) <= 32 for p in parts))

    def test_blind_review_separate_judge_cleanup_and_noise(self):
        case = CASES[0]
        seen = []
        created = []

        def fake(work, model, effort, schema, prompt):
            self.assertTrue(work.exists())
            seen.append(work)
            if schema == runner.REVIEW:
                self.assertIn("candidate rules", prompt)
                self.assertIn("diff --git", prompt)
                for private in [
                    case["id"],
                    case["title"],
                    case["head_sha"],
                    case["ground_truth"]["root_cause"],
                    case["ground_truth"]["fix_ref"]["fix_sha"],
                ]:
                    self.assertNotIn(private, prompt)
                return {"findings": [finding(s) for s in ("P0", "P1", "P2", "blocking")]}
            self.assertFalse(seen[-2].exists())
            self.assertIn(case["ground_truth"]["root_cause"], prompt)
            return {"verdict": "PARTIAL", "rationale": "finding 1 misses trigger"}

        def snapshot(tmp, head, review):
            created.append(tmp)
            (tmp / "REVIEW.md").write_text(review)
            return tmp

        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(runner, "snapshot", snapshot),
            patch.object(runner, "git", return_value=b"diff --git a/a b/a"),
            patch.object(runner, "codex", side_effect=fake) as call,
            patch("sys.stdout", new=io.StringIO()),
        ):
            args = argparse.Namespace(
                dry_run=False, model="stub", effort="medium", judge_effort="high", out_dir=Path(tmp)
            )
            bug, clean = [runner.run_case(c, "candidate rules", args) for c in (case, CASES[-1])]
            self.assertEqual(call.call_count, 3)
            self.assertEqual(clean["false_positives"], 3)
            self.assertEqual(clean["total_comments"], 4)
            self.assertEqual(bug["verdict"], "PARTIAL")
            args.dry_run = True
            runner.run_case(case, "candidate rules", args)
            self.assertEqual(call.call_count, 3)
            args.dry_run = False
            call.side_effect = RuntimeError("offline")
            with self.assertRaisesRegex(RuntimeError, "offline"):
                runner.run_case(case, "candidate rules", args)
            self.assertFalse(any(p.exists() for p in seen + created))

    def test_paired_metrics_and_flips(self):
        a = dict(id="bug", kind="bug", case_sha256="one", verdict="MISSED", seconds=2)
        b = dict(
            id="clean", kind="clean", case_sha256="two", false_positives=1, total_comments=2, seconds=6
        )
        rows = [a, b, dict(a, id="extra", verdict="PARTIAL")]
        self.assertEqual(runner.metrics(rows)["inclusive_recall"], 0.5)
        self.assertIsNone(runner.metrics([b])["recall"])
        comparison = runner.compare(
            {"cases": rows}, {"cases": [dict(a, verdict="CAUGHT"), dict(b, false_positives=0)]}
        )
        for expected in (
            "Matched 2",
            "MISSED | CAUGHT",
            "recall | 0.000 | 1.000 | +1.000",
            "noise | 1.000 | 0.000 | -1.000",
            "median_seconds | 4.000",
            "total_seconds | 8.000",
        ):
            self.assertIn(expected, comparison)
        with self.assertRaises(ValueError):
            runner.compare({"cases": rows}, {"cases": [dict(a, case_sha256="other")]})


if __name__ == "__main__":
    unittest.main()
