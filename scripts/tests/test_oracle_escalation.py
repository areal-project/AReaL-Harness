import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/check-oracle-escalation.py"
GATE_DELTA = ROOT / "scripts/check-gate-delta.py"
MANIFEST_REL = "schemas/protected-oracles.json"


class OracleEscalationTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.git("init", "-q")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.oracles = [
            {"pattern": "schemas/*contract-vectors*.json", "reason": "Contract vectors"},
            {"pattern": "schemas/protected-oracles.json", "reason": "Oracle manifest"},
            {"pattern": "core/engine/tests/fault_isolation.rs", "reason": "Fault oracle"},
        ]
        for rel, body in (
            (MANIFEST_REL, json.dumps({"schemaVersion": 1, "oracles": self.oracles})),
            ("schemas/client-state-contract-vectors.json", "{}\n"),
            ("core/engine/tests/fault_isolation.rs", "#[test]\nfn keeps_isolation() {}\n"),
            ("src/app.rs", "pub fn ok() {}\n"),
        ):
            self.write(rel, body)
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD")
        self.git("commit", "--allow-empty", "-qm", "branch")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, text=True).strip()

    def write(self, rel, content):
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")

    def run_cmd(self, script, *args, cwd=None, summary=None):
        env = {k: v for k, v in os.environ.items() if k != "GITHUB_STEP_SUMMARY"}
        if summary is not None:
            env["GITHUB_STEP_SUMMARY"] = str(summary)
        cmd = [sys.executable, str(script), *args]
        return subprocess.run(cmd, cwd=cwd or self.root, env=env, capture_output=True, text=True)

    def test_manifest_integrity_real_repo_and_stale_pattern(self):
        ok = self.run_cmd(SCRIPT, "--validate-manifest", "--json", cwd=ROOT)
        self.assertEqual(ok.returncode, 0, ok.stderr + ok.stdout)
        self.assertTrue(json.loads(ok.stdout)["valid"])
        bad = {"schemaVersion": 1, "oracles": [{"pattern": "schemas/missing.json", "reason": "x"}]}
        self.write(MANIFEST_REL, json.dumps(bad))
        fail = self.run_cmd(SCRIPT, "--validate-manifest")
        self.assertEqual(fail.returncode, 1)
        self.assertIn("schemas/missing.json", fail.stderr)

    def test_non_oracle_changes_stay_quiet_without_summary(self):
        self.write("src/app.rs", "pub fn ok() -> bool { true }\n")
        summary = self.root / "summary.md"
        proc = self.run_cmd(SCRIPT, "--base", self.base, "--json", summary=summary)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        want = {"oracle_escalation": False, "recommended_review_tier": None, "matched": []}
        self.assertEqual(json.loads(proc.stdout), want)
        self.assertFalse(summary.exists())

    def test_oracle_edits_emit_escalation_and_step_summary_exit_zero(self):
        self.write("schemas/client-state-contract-vectors.json", '{"v":1}\n')
        self.write("core/engine/tests/fault_isolation.rs", "#[test]\nfn keeps_isolation() { }\n")
        # 即使同次提交删除清单自身条目，仍应命中基准清单触发升级。
        self.write(MANIFEST_REL, json.dumps({"schemaVersion": 1, "oracles": [self.oracles[0]]}))
        self.git("add", ".")
        self.git("commit", "-qm", "edit oracles")
        summary = self.root / "summary.md"
        args = ("--base", self.base, "--head", "HEAD", "--json")
        proc = self.run_cmd(SCRIPT, *args, summary=summary)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual((data["oracle_escalation"], data["recommended_review_tier"]), (True, 2))
        self.assertEqual(
            [(m["path"], m["reason"]) for m in data["matched"]],
            [
                ("core/engine/tests/fault_isolation.rs", "Fault oracle"),
                ("schemas/client-state-contract-vectors.json", "Contract vectors"),
                ("schemas/protected-oracles.json", "Oracle manifest"),
            ],
        )
        md = summary.read_text(encoding="utf-8")
        self.assertIn("Oracle Escalation Notice (Non-Blocking)", md)
        self.assertIn("**recommended_review_tier**: `2`", md)
        self.assertIn("`schemas/client-state-contract-vectors.json`", md)

    def test_gate_delta_blocks_ignores_while_oracle_only_edits_stay_non_blocking(self):
        self.write("schemas/client-state-contract-vectors.json", '{"v":2}\n')
        self.write("core/engine/tests/fault_isolation.rs", "#[test]\nfn keeps_isolation() { }\n")
        summary = self.root / "gate-summary.md"
        soft = self.run_cmd(GATE_DELTA, "--base", self.base, summary=summary)
        self.assertEqual(soft.returncode, 0, soft.stderr + soft.stdout)
        self.assertIn("oracle_escalation: true", soft.stdout)
        self.assertIn("recommended_review_tier: 2", soft.stdout)
        self.assertIn("`core/engine/tests/fault_isolation.rs`", summary.read_text(encoding="utf-8"))
        self.write("core/engine/tests/fault_isolation.rs", "#[test]\n#[ignore]\nfn f() {}\n")
        blocked = self.run_cmd(GATE_DELTA, "--base", self.base)
        self.assertEqual(blocked.returncode, 1)
        self.assertIn("oracle_escalation: true", blocked.stdout)
        self.assertIn("added #[ignore] to test", blocked.stderr)
