import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]


def load_module():
    spec = importlib.util.spec_from_file_location(
        "release_acceptance_summary", ROOT / "scripts/release-acceptance-summary.py"
    )
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


class ReleaseAcceptanceSummaryTests(unittest.TestCase):
    def setUp(self):
        self.mod = load_module()
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)
        self.rev = "abcdef1234567890abcdef1234567890abcdef12"
        self.artifact = "sha256-candidate-dmg-0001"
        self.candidate = self.mod.CandidateIdentity(
            version="0.1.25",
            candidate_revision=self.rev,
            artifact_sha=self.artifact,
        )

    def tearDown(self):
        self.temp.cleanup()

    def write_json(self, name: str, payload: dict) -> Path:
        path = self.dir / name
        path.write_text(json.dumps(payload), encoding="utf-8")
        return path

    def test_source_pass_never_marks_packaged_provider_or_mobile_verified(self):
        scorecard = self.write_json(
            "scorecard.json",
            {"candidateRevision": self.rev, "overall": "PASS", "summary": "6/6 facts"},
        )
        summary = self.mod.build_summary(
            self.candidate,
            {"source-web-core": scorecard},
            ROOT,
        )
        self.assertEqual(summary["overall"], "incomplete")
        by_id = {item["id"]: item for item in summary["items"]}
        self.assertEqual(by_id["source-web-core"]["status"], "passed")
        for unverified_id in (
            "linux-web-core-shadow",
            "signed-app-lifecycle",
            "upgrade-and-recovery",
            "isolated-legacy-data",
            "real-provider-smoke",
            "l4-blind-critique",
            "mobile-client",
        ):
            self.assertEqual(by_id[unverified_id]["status"], "unverified")

    def package_manifest(self, journey, *, passed=True, failure=None, revision=None):
        return self.write_json(
            f"{journey}.json",
            {
                "packageJourney": {
                    "journey": journey,
                    "candidateRevision": revision,
                    "dirty": False,
                    "signatureVerified": True,
                    "artifactSha": self.artifact,
                },
                "passed": passed,
                "firstFailure": failure,
                "commit": self.rev,
            },
        )

    def test_local_package_keeps_approval_failure_beside_composer_success(self):
        reports = {
            key: self.package_manifest(key, revision=self.rev)
            for key in ("interactions", "composer")
        }

        def summary():
            return self.mod.build_summary(self.candidate, reports, ROOT, local_package=True)

        self.assertEqual(summary()["overall"], "ready")
        failure = "approval replaces ordinary input"
        reports["interactions"] = self.package_manifest(
            "interactions", passed=False, failure=failure, revision=self.rev
        )
        result = summary()
        self.assertEqual(result["overall"], "blocked")
        self.assertEqual([item["status"] for item in result["items"]], ["failed", "passed"])
        self.assertIn(failure, self.mod.render_markdown(result))
        reports["interactions"] = reports["composer"]
        self.assertEqual(summary()["items"][0]["status"], "unverified")
        del reports["interactions"]
        self.assertEqual(summary()["overall"], "incomplete")

    def test_local_package_rejects_other_revision_artifact_and_source_runs(self):
        def status(report):
            return self.mod.build_summary(
                self.candidate, {"composer": report}, ROOT, local_package=True
            )["items"][1]["status"]

        self.assertEqual(status(self.package_manifest("composer", revision="old")), "stale")
        self.assertEqual(status(self.package_manifest("composer")), "unverified")
        self.assertEqual(
            status(self.write_json("source.json", {"commit": self.rev, "passed": True})),
            "unverified",
        )
        report = self.package_manifest("composer", revision=self.rev)
        self.candidate.artifact_sha = "a different executable"
        self.assertEqual(status(report), "stale")

    def test_stale_revision_and_artifact_mismatch_block_release(self):
        stale = self.write_json(
            "stale.json",
            {"sourceRevision": "999999999999", "passed": True},
        )
        wrong_sha = self.write_json(
            "signed.json",
            {
                "candidateRevision": self.rev,
                "artifactSha": "wrong-sha",
                "signed": True,
                "passed": True,
            },
        )
        summary = self.mod.build_summary(
            self.candidate,
            {
                "source-web-core": stale,
                "signed-app-lifecycle": wrong_sha,
            },
            ROOT,
        )
        self.assertEqual(summary["overall"], "blocked")
        by_id = {item["id"]: item for item in summary["items"]}
        self.assertEqual(by_id["source-web-core"]["status"], "stale")
        self.assertEqual(by_id["signed-app-lifecycle"]["status"], "stale")

    def test_enforces_qualification_isolation_sanitization_and_l4_release_level(self):
        bad_linux = self.write_json(
            "linux.json",
            {
                "candidateRevision": self.rev,
                "attempts": 10,
                "passedAttempts": 9,
                "blockedAttempts": 0,
            },
        )
        bad_legacy = self.write_json(
            "legacy.json",
            {"candidateRevision": self.rev, "passed": True, "isolatedCopy": False},
        )
        bad_provider = self.write_json(
            "provider.json",
            {"candidateRevision": self.rev, "passed": True, "sanitized": False},
        )
        bad_l4 = self.write_json(
            "l4.json",
            {"candidateRevision": self.rev, "passed": True, "level": "quick"},
        )
        summary = self.mod.build_summary(
            self.candidate,
            {
                "linux-web-core-shadow": bad_linux,
                "isolated-legacy-data": bad_legacy,
                "real-provider-smoke": bad_provider,
                "l4-blind-critique": bad_l4,
            },
            ROOT,
        )
        self.assertEqual(summary["overall"], "blocked")
        by_id = {item["id"]: item for item in summary["items"]}
        for key in (
            "linux-web-core-shadow",
            "isolated-legacy-data",
            "real-provider-smoke",
            "l4-blind-critique",
        ):
            self.assertEqual(by_id[key]["status"], "failed")

    def test_all_valid_evidence_reaches_ready_and_renders_markdown(self):
        evidence = {
            "source-web-core": self.write_json(
                "source.json", {"candidateRevision": self.rev, "overall": "PASS"}
            ),
            "linux-web-core-shadow": self.write_json(
                "linux.json",
                {
                    "candidateRevision": self.rev,
                    "attempts": 10,
                    "passedAttempts": 10,
                    "blockedAttempts": 0,
                },
            ),
            "signed-app-lifecycle": self.write_json(
                "signed.json",
                {
                    "candidateRevision": self.rev,
                    "artifactSha": self.artifact,
                    "signed": True,
                    "passed": True,
                },
            ),
            "upgrade-and-recovery": self.write_json(
                "upgrade.json", {"candidateRevision": self.rev, "status": "passed"}
            ),
            "isolated-legacy-data": self.write_json(
                "legacy.json",
                {"candidateRevision": self.rev, "isolatedCopy": True, "passed": True},
            ),
            "real-provider-smoke": self.write_json(
                "provider.json",
                {"candidateRevision": self.rev, "sanitized": True, "passed": True},
            ),
            "l4-blind-critique": self.write_json(
                "l4.json",
                {"candidateRevision": self.rev, "level": "release", "passed": True},
            ),
            "mobile-client": self.write_json(
                "mobile.json", {"candidateRevision": self.rev, "passed": True}
            ),
        }
        summary = self.mod.build_summary(self.candidate, evidence, ROOT)
        self.assertEqual(summary["overall"], "ready")
        self.assertEqual(summary["counts"], {"passed": 8, "failed": 0, "stale": 0, "unverified": 0})
        md = self.mod.render_markdown(summary)
        self.assertIn("Candidate Release Acceptance Summary", md)
        self.assertIn("**READY**", md)
        self.assertIn("Journey × Surface × Artifact Coverage", md)


if __name__ == "__main__":
    unittest.main()
