"""Black-box CLI tests with synthetic agent traces and verify-turn receipts."""

import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "audit-agent-traces.py"
spec = importlib.util.spec_from_file_location("audit", SCRIPT)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


class BypassTests(unittest.TestCase):
    def test_multiline_separators_and_redirections(self):
        for command, expected in [
            ("echo ok;\ncargo test", ["bare cargo"]),
            ("echo ok &&\ncargo check", ["bare cargo"]),
            ("echo ok ||\ncargo check", ["bare cargo"]),
            ("echo ok |\ncargo check", ["bare cargo"]),
            ("git push origin main 2>&1 --no-verify", ["git push --no-verify"]),
            ("echo hi >& cargo", []),
            ("echo hi &> cargo", []),
            ("echo hi <& cargo", []),
            ("echo hi & cargo test", ["bare cargo"]),
            ("echo 'ok;\ncargo test'", []),
        ]:
            with self.subTest(command=command):
                self.assertEqual(list(audit.bypasses(audit.normalize(command))), expected)

    def test_shell_script_requires_a_leading_command_flag(self):
        for command, expected in [
            (["/bin/bash", "-l", "-c", "cargo test"], ["bare cargo"]),
            (["bash", "-e", "-c", "cargo test"], ["bare cargo"]),
            ("bash --noprofile -lc 'echo ok;\ncargo test'", ["bare cargo"]),
            ("sh -ec 'cargo test'", ["bare cargo"]),
            ("zsh -l -c 'cargo test'", ["bare cargo"]),
            ("bash sync cargo", []),
            ("bash -- -c 'cargo test'", []),
            ("bash script -c 'cargo test'", []),
            ("bash --rc cargo", []),
        ]:
            with self.subTest(command=command):
                self.assertEqual(list(audit.bypasses(audit.normalize(command))), expected)

    def test_git_push_requires_subcommand_and_option_position(self):
        for command, expected in [
            ('git commit -m "push" --no-verify', []),
            ("git -C push commit --no-verify", []),
            ("git push origin -- --no-verify", []),
            ("git -c key=value --no-pager push --no-verify -- main", ["git push --no-verify"]),
            (
                "git --git-dir repo --work-tree src --namespace ns --super-prefix p "
                "--exec-path -p push --no-verify",
                ["git push --no-verify"],
            ),
        ]:
            with self.subTest(command=command):
                self.assertEqual(list(audit.bypasses(audit.normalize(command))), expected)


class AuditTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def trace(self, *events, name="trace.jsonl"):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("".join(json.dumps(e) + "\n" for e in events))
        return path

    def cli(self, *args, check=True):
        return subprocess.run(
            [sys.executable, SCRIPT, "--inputs", self.root, *args],
            text=True,
            capture_output=True,
            check=check,
        )

    def report(self, *args):
        return json.loads(self.cli("--json", "-", *args).stdout)

    def test_clustered_failures_success_resets_and_threshold(self):
        failed = {"cmd": ["python3", "test file.py"], "exit_code": 1}
        same = {"command": " python3    'test file.py' ", "exitCode": 1}
        self.trace(
            failed,
            same,
            {**failed, "exit_code": 0},
            same,
            {"cmd": "other", "exit_code": 1},
            failed,
            same,
            failed,
        )
        self.assertEqual(self.report()["summary_counts"]["repeated_failure"], 4)
        self.assertEqual(
            self.report("--repeat-threshold", "2")["summary_counts"]["repeated_failure"], 6
        )
        self.assertFalse(self.report("--repeat-threshold", "5")["top_waste_patterns"])

    def test_drift_requires_recurrence_across_runs_and_failure(self):
        errors = ["ENOENT", "Unknown flag", "methodNotFound", "command not found"]
        events = [{"command": "check", "stderr": err, "exit_code": 1} for err in errors]
        self.trace(*events, *events)
        self.trace(*[{**e, "exit_code": 0} for e in events], name="pass.jsonl")
        self.assertEqual(self.report()["summary_counts"]["env_doc_drift"], 0)
        self.trace(
            {**events[0], "stderr": "No such file or directory"}, *events[1:], name="sub/b.jsonl"
        )
        report = self.report()
        self.assertEqual(report["summary_counts"]["env_doc_drift"], 12)
        self.assertEqual(
            sum(p["category"] == "env_doc_drift" for p in report["top_waste_patterns"]), 4
        )

    def test_guard_and_elapsed_time_in_indented_receipt(self):
        receipt = {
            "schemaVersion": 1,
            "elapsed_ms": 601000,
            "exit_code": 1,
            "assertion_deletion_guard": {"passed": False, "violations": ["private"]},
            "commands_run": [
                {"cmd": ["node", "--test"], "duration_ms": 600000, "exit_code": 0},
                {
                    "cmd": ["python3", "scripts/local-cargo.py", "test"],
                    "duration_ms": 600001,
                    "exit_code": 0,
                },
                {"cmd": ["cargo", "check"], "exit_code": None},
            ],
        }
        (self.root / "receipt.json").write_text(json.dumps(receipt, indent=2))
        report = self.report()
        self.assertEqual(report["events_scanned"], 3)
        self.assertEqual(report["summary_counts"]["slow_step"], 2)
        self.assertEqual(report["summary_counts"]["verification_bypass"], 1)
        self.assertEqual(self.report("--slow-step-sec", "599")["summary_counts"]["slow_step"], 3)
        self.assertIn("assertion_deletion_guard", self.cli("--markdown", "-").stdout)

    def test_bypasses_in_command_position_only(self):
        self.trace(
            *(
                {"cmd": cmd, "exit_code": 0}
                for cmd in [
                    "cargo check",
                    "cd work; /bin/cargo test",
                    "pwd\ncargo test",
                    ["git", "push", "origin", "--no-verify"],
                    ["/bin/zsh", "-lc", "env MODE=x git -C src push --no-verify"],
                    "python3 scripts/local-cargo.py check",
                    "echo cargo check",
                    "git commit --no-verify",
                    "echo git push --no-verify",
                ]
            )
        )
        rows = self.report()["top_waste_patterns"]
        self.assertEqual(
            [(p["detail"], p["count"]) for p in rows],
            [("bare cargo", 3), ("git push --no-verify", 2)],
        )

    def test_tool_calls_and_results_correlate_without_double_counting(self):
        def call(i):
            return {
                "payload": {
                    "type": "function_call",
                    "call_id": str(i),
                    "arguments": json.dumps({"cmd": "build"}),
                }
            }

        def result(i):
            return {
                "payload": {
                    "type": "function_call_output",
                    "call_id": str(i),
                    "output": "Wall time: 602.5 seconds\nProcess exited with code 1\n",
                }
            }

        self.trace(
            call(1),
            call(2),
            result(2),
            result(1),
            call(3),
            {
                "payload": {
                    "type": "exec_command_end",
                    "command": ["build"],
                    "exit_code": 1,
                    "duration": {"secs": 601},
                    "call_id": "3",
                }
            },
            result(3),
        )
        report = self.report()
        self.assertEqual(report["events_scanned"], 3)
        self.assertEqual(report["summary_counts"]["slow_step"], 3)
        self.assertEqual(report["summary_counts"]["repeated_failure"], 3)

    def test_malformed_binary_and_since(self):
        path = self.trace(
            {"cmd": "old", "duration_sec": 601, "timestamp": "2001-01-01T00:00:00Z"},
            None,
            [],
            {"timestamp": {}, "payload": 1},
        )
        with path.open("ab") as stream:
            stream.write(b"\xff\x00\n{bad\n")
            stream.write(
                json.dumps(
                    {"cmd": "recent", "timestamp": time.time(), "duration_sec": 650}
                ).encode()
            )
        report = self.report("--since-hours", "1")
        self.assertEqual(report["events_scanned"], 1)
        self.assertEqual(report["top_waste_patterns"][0]["max_seconds"], 650)
        self.assertEqual(self.report()["events_scanned"], 2)

    def test_private_arguments_env_paths_and_output_never_render(self):
        event = {
            "command": "MODE=private-env tool --token private-token https://user:private-url@example.invalid",
            "env": {"API_KEY": "private-key"},
            "stderr": "Bearer private-output",
            "run_id": "private-run",
            "duration_sec": 700,
            "exit_code": 1,
        }
        source = self.trace(event, event, event, name="private-path.jsonl")
        dest = self.root / "out/report.json"
        result = self.cli(source, "--json", dest, "--markdown", "-")
        self.assertNotIn("private", dest.read_text() + result.stdout + result.stderr)
        self.assertIn("repeated_failure", result.stdout)
        report = json.loads(dest.read_text())
        self.assertEqual((report["schemaVersion"], report["files_scanned"]), (1, 1))
        self.assertEqual(len(report["recommended_fixes"]), 2)
        original = dest.read_bytes()
        repeated = self.cli("--json", dest, "--markdown", "-")
        self.assertEqual(repeated.stdout, result.stdout)
        self.assertEqual(dest.read_bytes(), original)
        self.assertEqual(json.loads(dest.read_text()), report)
        self.assertFalse(list(dest.parent.glob("*.tmp")))

    def test_failed_replace_keeps_previous_report_and_cleans_tmp(self):
        dest = self.root / "existing.json"
        dest.write_text("previous")
        with patch.object(audit.os, "replace", side_effect=OSError) as replace:
            with self.assertRaises(OSError):
                audit.write(dest, "next")
        tmp, final = replace.call_args.args
        self.assertEqual((Path(tmp).parent, Path(tmp).suffix, final), (self.root, ".tmp", dest))
        self.assertFalse(Path(tmp).exists())
        self.assertEqual(dest.read_text(), "previous")

    def test_clean_input_and_invalid_options(self):
        source = self.trace({"cmd": "python3 scripts/local-cargo.py test", "exit_code": 0})
        report = self.report()
        self.assertEqual(sum(report["summary_counts"].values()), 0)
        self.assertEqual(report["top_waste_patterns"], [])
        self.assertEqual(report["recommended_fixes"], [])
        self.assertIn("No waste", self.cli().stdout)
        for args in [
            ("--repeat-threshold", "0"),
            ("--slow-step-sec", "nan"),
            ("--json", "-", "--markdown", "-"),
            ("--json", source),
        ]:
            self.assertEqual(self.cli(source, *args, check=False).returncode, 2)


if __name__ == "__main__":
    unittest.main()
