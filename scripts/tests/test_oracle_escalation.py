import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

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

    def run_cmd(self, script, *args, cwd=None, summary=None, extra_env=None):
        env = {k: v for k, v in os.environ.items() if k != "GITHUB_STEP_SUMMARY"}
        if summary is not None:
            env["GITHUB_STEP_SUMMARY"] = str(summary)
        env.update(extra_env or {})
        cmd = [sys.executable, str(script), *args]
        return subprocess.run(cmd, cwd=cwd or self.root, env=env, capture_output=True, text=True)

    def test_manifest_validation_real_repo_stale_and_explicit_head(self):
        ok = self.run_cmd(SCRIPT, "--validate-manifest", "--json", cwd=ROOT)
        self.assertEqual((ok.returncode, json.loads(ok.stdout)["valid"]), (0, True), ok.stderr)
        self.write_manifest([{"pattern": "schemas/missing.json", "reason": "x"}])
        fail = self.run_cmd(SCRIPT, "--validate-manifest")
        self.assertEqual((fail.returncode, "schemas/missing.json" in fail.stderr), (1, True))
        # 显式 --head 必须校验目标提交而非已修复的暂存区/工作树。
        self.commit("stale head manifest")
        self.write_manifest(self.oracles)
        self.git("add", MANIFEST_REL)
        args = ("--validate-manifest", "--base", self.base, "--head", "HEAD", "--json")
        hc = self.run_cmd(SCRIPT, *args)
        self.assertEqual((hc.returncode, "schemas/missing.json" in hc.stderr), (1, True), hc.stderr)
        wt = self.run_cmd(SCRIPT, "--validate-manifest", "--json")
        self.assertEqual((wt.returncode, json.loads(wt.stdout)["valid"]), (0, True), wt.stderr)

    def test_non_oracle_quiet_and_oracle_edits_emit_summary_exit_zero(self):
        self.write("src/app.rs", "pub fn ok() -> bool { true }\n")
        summary = self.root / "summary.md"
        quiet = self.run_cmd(SCRIPT, "--base", self.base, "--json", summary=summary)
        want = {"oracle_escalation": False, "recommended_review_tier": None, "matched": []}
        self.assertEqual((quiet.returncode, json.loads(quiet.stdout)), (0, want), quiet.stderr)
        self.assertFalse(summary.exists())
        plain = self.run_cmd(SCRIPT, "--base", self.base, summary=summary)
        self.assertEqual((plain.returncode, plain.stdout), (0, ""))
        self.write(VEC, '{"v":1}\n')
        self.write(FAULT, "#[test]\nfn keeps_isolation() { }\n")
        # 即使同次提交删除清单自身条目，仍应命中基准清单触发升级。
        self.write_manifest([self.oracles[0]])
        self.commit("edit oracles")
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
        tokens = ("Oracle Escalation Notice (Non-Blocking)", "`2`", f"`{VEC}`")
        self.assertTrue(all(token in md for token in tokens), md)

    def test_gate_delta_blocks_ignores_and_deduplicates_when_paired(self):
        self.write(VEC, '{"v":2}\n')
        self.write(FAULT, "#[test]\nfn keeps_isolation() { }\n")
        summary, dedup = self.root / "gate-summary.md", self.root / "dedup-summary.md"
        soft = self.run_cmd(GATE_DELTA, "--base", self.base, summary=summary)
        self.assertEqual((soft.returncode, "oracle_escalation: true" in soft.stdout), (0, True))
        self.assertIn(f"`{FAULT}`", summary.read_text(encoding="utf-8"))
        # 联合计划中 gate-delta 传 --no-oracle 后只发出一条预言机通告，仍保留硬门禁。
        g = self.run_cmd(GATE_DELTA, "--base", self.base, "--no-oracle", summary=dedup)
        o = self.run_cmd(SCRIPT, "--validate-manifest", "--base", self.base, summary=dedup)
        self.assertEqual((g.returncode, o.returncode), (0, 0), g.stderr + o.stderr)
        self.assertEqual((g.stdout + o.stdout).count("oracle_escalation: true"), 1)
        self.assertEqual(dedup.read_text(encoding="utf-8").count("### Oracle Escalation"), 1)
        self.write(FAULT, "#[test]\n#[ignore]\nfn f() {}\n")
        for extra, want in (((), True), (("--no-oracle",), False)):
            b = self.run_cmd(GATE_DELTA, "--base", self.base, *extra)
            self.assertEqual((b.returncode, "added #[ignore] to test" in b.stderr), (1, True))
            self.assertEqual("oracle_escalation: true" in b.stdout, want)

    def test_advisory_failures_and_encoding_edge_cases_stay_non_blocking(self):
        self.write(FAULT, "#[test]\n#[ignore]\nfn f() {}\n")
        adv = self.run_cmd(SCRIPT, "--base", self.base, summary="/dev/null/subfile")
        self.assertEqual((adv.returncode, "warning" in adv.stderr.lower()), (0, True), adv.stderr)
        b = self.run_cmd(GATE_DELTA, "--base", self.base, summary="/dev/null/subfile")
        self.assertEqual((b.returncode, "added #[ignore] to test" in b.stderr), (1, True))
        self.assertIn("oracle_escalation: true", b.stdout)
        zh = "schemas/中文-contract-vectors.json"
        bargs = ("--validate-manifest", "--base", self.base)
        for extra in ((), ("--json",)):
            p = self.run_cmd(
                SCRIPT, *bargs, "--files", zh, *extra, extra_env={"PYTHONIOENCODING": "ascii"}
            )
            self.assertEqual(p.returncode, 0, p.stderr + p.stdout)
        blob = self.git("rev-parse", f"HEAD:{VEC}")
        bad = os.fsdecode(b"schemas/x-\xff-contract-vectors.json")
        self.git("update-index", "--add", "--cacheinfo", "100644", blob, bad)
        self.git("commit", "-qm", "surrogate path")
        summary = self.root / "surrogate-summary.md"
        sur = self.run_cmd(SCRIPT, *bargs, "--head", "HEAD", summary=summary)
        self.assertEqual((sur.returncode, "oracle_escalation: true" in sur.stdout), (0, True))
        self.assertIn("### Oracle Escalation", summary.read_text(encoding="utf-8"))
        # 基准清单损坏但 HEAD 已修复时，不得把硬门禁误判为无法比较基线。
        self.write(MANIFEST_REL, "{}\n")
        self.write(FAULT, "#[test]\nfn keeps_isolation() {}\n")
        bad_base = self.commit("broken base manifest")
        self.write_manifest(self.oracles)
        self.write("src/app.rs", "pub fn ok() -> u8 { 1 }\n")
        self.commit("repaired head manifest")
        self.assertEqual(self.run_cmd(GATE_DELTA, "--base", bad_base).returncode, 0)

    def test_pre_review_preserves_base_protections_and_isolates_summary(self):
        pre_review, changed = runpy.run_path(str(PRE_REVIEW)), [VEC, MANIFEST_REL]
        sentinel = Path(self.enterContext(tempfile.TemporaryDirectory())) / "parent-summary.md"
        sentinel.write_text("keep\n", encoding="utf-8")
        with patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": str(sentinel)}):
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
                    step = next(s for s in steps if s["id"] == "oracle-escalation")
                    proc = self.run_cmd(SCRIPT, *step["cmd"][2:])
                    self.assertEqual(proc.returncode, 0 if mode == "shrink" else 1, proc.stderr)
                    tokens = ("oracle_escalation: true", *changed)
                    self.assertTrue(all(t in proc.stdout for t in tokens), proc.stdout)
        self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep\n")
