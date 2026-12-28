import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/check-oracle-escalation.py"
GATE_DELTA = ROOT / "scripts/check-gate-delta.py"
PRE_REVIEW = ROOT / "scripts/pre-review.py"
MANIFEST_REL = "schemas/protected-oracles.json"
VEC = "schemas/client-state-contract-vectors.json"
FAULT = "core/engine/tests/fault_isolation.rs"


class OracleEscalationTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.git("init", "-q")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.oracles = [
            {"pattern": "schemas/*contract-vectors*.json", "reason": "Contract vectors"},
            {"pattern": MANIFEST_REL, "reason": "Oracle manifest"},
            {"pattern": FAULT, "reason": "Fault oracle"},
        ]
        self.write_manifest(self.oracles)
        self.write(VEC, "{}\n")
        self.write(FAULT, "#[test]\nfn keeps_isolation() {}\n")
        self.write("src/app.rs", "pub fn ok() {}\n")
        self.base = self.commit("base")
        self.git("commit", "--allow-empty", "-qm", "branch")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, text=True).strip()

    def write(self, rel, content):
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")

    def write_manifest(self, oracles):
        self.write(MANIFEST_REL, json.dumps({"schemaVersion": 1, "oracles": oracles}))

    def commit(self, msg):
        self.git("add", "-A")
        self.git("commit", "-qm", msg)
        return self.git("rev-parse", "HEAD")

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
        self.write_manifest([{"pattern": "schemas/missing.json", "reason": "x"}])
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
        plain = self.run_cmd(SCRIPT, "--base", self.base, summary=summary)
        self.assertEqual((plain.returncode, plain.stdout), (0, ""))

    def test_oracle_edits_emit_escalation_and_step_summary_exit_zero(self):
        self.write(VEC, '{"v":1}\n')
        self.write(FAULT, "#[test]\nfn keeps_isolation() { }\n")
        # 即使同次提交删除清单自身条目，仍应命中基准清单触发升级。
        self.write_manifest([self.oracles[0]])
        self.commit("edit oracles")
        summary = self.root / "summary.md"
        args = ("--base", self.base, "--head", "HEAD", "--json")
        proc = self.run_cmd(SCRIPT, *args, summary=summary)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual((data["oracle_escalation"], data["recommended_review_tier"]), (True, 2))
        self.assertEqual(
            [(m["path"], m["reason"]) for m in data["matched"]],
            [(FAULT, "Fault oracle"), (VEC, "Contract vectors"), (MANIFEST_REL, "Oracle manifest")],
        )
        md = summary.read_text(encoding="utf-8")
        for token in ("Oracle Escalation Notice (Non-Blocking)", "`2`", f"`{VEC}`"):
            self.assertIn(token, md)

    def test_gate_delta_blocks_ignores_while_oracle_only_edits_stay_non_blocking(self):
        self.write(VEC, '{"v":2}\n')
        self.write(FAULT, "#[test]\nfn keeps_isolation() { }\n")
        summary = self.root / "gate-summary.md"
        soft = self.run_cmd(GATE_DELTA, "--base", self.base, summary=summary)
        self.assertEqual(soft.returncode, 0, soft.stderr + soft.stdout)
        self.assertIn("oracle_escalation: true", soft.stdout)
        self.assertIn(f"`{FAULT}`", summary.read_text(encoding="utf-8"))
        self.write(FAULT, "#[test]\n#[ignore]\nfn f() {}\n")
        blocked = self.run_cmd(GATE_DELTA, "--base", self.base)
        self.assertEqual(blocked.returncode, 1)
        self.assertIn("oracle_escalation: true", blocked.stdout)
        self.assertIn("added #[ignore] to test", blocked.stderr)

    def test_advisory_failures_do_not_override_hard_gate_results(self):
        self.write(FAULT, "#[test]\n#[ignore]\nfn f() {}\n")
        adv = self.run_cmd(SCRIPT, "--base", self.base, summary="/dev/null/subfile")
        self.assertEqual(adv.returncode, 0, adv.stderr)
        self.assertIn("warning", adv.stderr.lower())
        blocked = self.run_cmd(GATE_DELTA, "--base", self.base, summary="/dev/null/subfile")
        self.assertEqual(blocked.returncode, 1, blocked.stderr)
        self.assertIn("added #[ignore] to test", blocked.stderr)
        self.assertIn("oracle_escalation: true", blocked.stdout)
        # 基准清单损坏但 HEAD 已修复时，不得把硬门禁误判为无法比较基线。
        self.write(MANIFEST_REL, "{}\n")
        self.write(FAULT, "#[test]\nfn keeps_isolation() {}\n")
        bad_base = self.commit("broken base manifest")
        self.write_manifest(self.oracles)
        self.write("src/app.rs", "pub fn ok() -> u8 { 1 }\n")
        self.commit("repaired head manifest")
        repaired = self.run_cmd(GATE_DELTA, "--base", bad_base)
        self.assertEqual(repaired.returncode, 0, repaired.stderr + repaired.stdout)

    def test_pre_review_preserves_base_protections_on_manifest_shrink_and_delete(self):
        pre_review, changed = runpy.run_path(str(PRE_REVIEW)), [VEC, MANIFEST_REL]
        for mode in ("shrink", "delete"):
            with self.subTest(mode=mode):
                self.git("reset", "--hard", self.base)
                self.write(VEC, f'{{"m":"{mode}"}}\n')
                if mode == "shrink":
                    self.write_manifest([self.oracles[2]])
                else:
                    (self.root / MANIFEST_REL).unlink()
                self.commit(f"{mode} manifest")
                steps = pre_review["build_steps"](self.root, changed, base=self.base)
                step = next((s for s in steps if s["id"] == "oracle-escalation"), None)
                self.assertIsNotNone(step)
                cmd = [
                    str(SCRIPT) if p.endswith("oracle-escalation.py") else p for p in step["cmd"]
                ]
                proc = subprocess.run(cmd, cwd=self.root, capture_output=True, text=True)
                self.assertEqual(proc.returncode, 0 if mode == "shrink" else 1, proc.stderr)
                self.assertIn("oracle_escalation: true", proc.stdout)
                for path in changed:
                    self.assertIn(path, proc.stdout)

    def test_validate_manifest_reads_explicit_head_not_checkout(self):
        self.write_manifest([{"pattern": "schemas/missing.json", "reason": "x"}])
        self.commit("stale head manifest")
        self.write_manifest(self.oracles)
        self.git("add", MANIFEST_REL)
        args = ("--validate-manifest", "--base", self.base, "--head", "HEAD", "--json")
        head_check = self.run_cmd(SCRIPT, *args)
        self.assertEqual(head_check.returncode, 1, head_check.stdout + head_check.stderr)
        self.assertIn("schemas/missing.json", head_check.stderr)
        worktree_check = self.run_cmd(SCRIPT, "--validate-manifest", "--json")
        self.assertEqual(worktree_check.returncode, 0, worktree_check.stderr)
        self.assertTrue(json.loads(worktree_check.stdout)["valid"])
