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
        self.artifact = "a" * 64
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
        self.assertFalse(summary()["releaseReady"])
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

    def packaged(self, item):
        import hashlib
        import base64

        frame = self.dir / "frame.png"
        frame.write_bytes(
            base64.b64decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR3sAAAAASUVORK5CYII="
            )
        )
        identity = dict(
            candidateRevision=self.rev,
            artifactSha=self.artifact,
            version="0.1.25",
            executable="/fixtures/B.app/Contents/MacOS/GUI",
            signing="notarized",
            signatureVerified=True,
            dirty=False,
            teamId="AB12345678",
            authority="Developer ID Application: Fixture",
        )
        labels = {
            "signed-app-lifecycle": ["launch", "reopen"],
            "upgrade-and-recovery": ["oldBusy", "oldIdle", "newReady", "newLazy", "restart"],
            "l4-blind-critique": ["light", "dark"],
        }[item]
        for label in labels:
            (self.dir / f"{label}.png").write_bytes(frame.read_bytes())
        evidence = dict(
            schemaVersion=1,
            item=item,
            candidateRevision=self.rev,
            artifactSha=self.artifact,
            identity=identity,
            passed=True,
            level="release",
            signed=True,
            terminal={"state": "completed", "survivors": []},
            frames={
                label: dict(
                    path=f"{label}.png", sha256=hashlib.sha256(frame.read_bytes()).hexdigest()
                )
                for label in labels
            },
        )
        if item == "upgrade-and-recovery":
            self.candidate.old_artifact_sha = "b" * 64
            evidence["oldIdentity"] = dict(
                identity,
                artifactSha="b" * 64,
                candidateRevision="d" * 40,
                executable="/fixtures/A.app/Contents/MacOS/GUI",
            )
            evidence["timeline"] = [
                dict(event=event, ms=i)
                for i, event in enumerate(
                    [
                        "oldBusy",
                        "oldIdle",
                        "replaced",
                        "newReady",
                        "newLazy",
                        "reconnected",
                        "restart",
                    ]
                )
            ]
            evidence["stops"] = [
                dict(
                    pid=i + 100,
                    hostPid=i + 200,
                    generation=str(i),
                    stopRequestId=str(i),
                    lockReleased=True,
                    receipt=dict(state="completed", requestId=str(i), generation=str(i)),
                )
                for i in range(3)
            ]
            evidence["documents"] = [
                dict(main=True, frames=10, chunks=3, blankFrames=0, errors=[]) for _ in range(4)
            ]
            evidence["launches"] = [
                dict(
                    pid=s["pid"],
                    hostPid=s["hostPid"],
                    generation=s["generation"],
                    path="/slot/GUI.app/Contents/MacOS/GUI",
                    artifactSha=("b" * 64 if i == 0 else self.artifact),
                )
                for i, s in enumerate(evidence["stops"])
            ]
            evidence["replacement"] = dict(
                appPid=100,
                hostPid=200,
                generation="0",
                originalStopHeld=True,
                oldScripts=1,
                oldStyles=1,
            )
            evidence["original"] = dict(
                turnId="turn",
                threadId="thread",
                taskId="task",
                projectId="project",
                taskProject="scratch",
                taskRevision=2,
                modelRequests=1,
                paused=True,
                taskNotifications=False,
            )
            evidence["checks"] = {
                k: True
                for k in [
                    "originalTurn",
                    "settings",
                    "pausedTask",
                    "samePath",
                    "sameHostOnReopen",
                    "reconnected",
                ]
            }
        return evidence

    def test_rejects_unbound_or_incomplete_package_evidence(self):
        for item in ["signed-app-lifecycle", "upgrade-and-recovery", "l4-blind-critique"]:

            def result(data):
                path = self.write_json("item.json", data)
                return next(
                    row
                    for row in self.mod.build_summary(self.candidate, {item: path}, ROOT)["items"]
                    if row["id"] == item
                )

            report = self.packaged(item)
            self.assertEqual(result(report)["status"], "passed")
            for field, value, expected in [
                ("candidateRevision", self.rev[:10], "stale"),
                ("artifactSha", "0" * 64, "stale"),
                ("identity", dict(report["identity"], artifactSha="0" * 64), "stale"),
                ("identity", dict(report["identity"], signing="ad-hoc"), "failed"),
                ("identity", dict(report["identity"], signatureVerified=False), "failed"),
                ("identity", dict(report["identity"], candidateRevision=self.rev[:8]), "stale"),
                ("frames", {}, "failed"),
                (
                    "frames",
                    dict.fromkeys(report["frames"], next(iter(report["frames"].values()))),
                    "failed",
                ),
                ("identity", dict(report["identity"], dirty=True), "failed"),
                ("identity", dict(report["identity"], signing="developer-id"), "failed"),
                ("identity", dict(report["identity"], version="0.0.0"), "stale"),
                ("overall", "FAIL", "failed"),
                ("terminal", dict(state="completed", survivors=[4321]), "failed"),
                ("terminal", {}, "failed"),
                ("skipped", True, "failed"),
            ]:
                with self.subTest(item=item, field=field, value=value):
                    self.assertEqual(result(dict(report, **{field: value}))["status"], expected)
            self.assertNotEqual(result({"passed": True})["status"], "passed")
            attachment = self.dir / next(iter(report["frames"].values()))["path"]
            attachment.unlink()
            self.assertEqual(result(report)["status"], "failed")
            attachment.write_bytes(b"not the original")
            self.assertEqual(result(report)["status"], "failed")

    def test_reports_cannot_disagree_on_candidate_signer(self):
        items = ["signed-app-lifecycle", "l4-blind-critique"]
        reports = {key: self.packaged(key) for key in items}
        reports[items[1]]["identity"]["teamId"] = "XX12345678"
        paths = {key: self.write_json(key + ".json", report) for key, report in reports.items()}
        self.assertEqual(self.mod.build_summary(self.candidate, paths, ROOT)["overall"], "blocked")

    def test_local_pair_of_truncated_revisions_cannot_pass(self):
        self.candidate.candidate_revision = self.rev[:8]
        reports = {
            key: self.package_manifest(key, revision=self.rev[:8])
            for key in ("interactions", "composer")
        }
        summary = self.mod.build_summary(self.candidate, reports, ROOT, local_package=True)
        self.assertEqual(summary["overall"], "blocked")

    def test_upgrade_requires_pinned_old_bytes_and_original_stops(self):
        key = "upgrade-and-recovery"
        report = self.packaged(key)
        for patch in [
            dict(oldIdentity={}),
            dict(oldIdentity=dict(report["oldIdentity"], artifactSha="e" * 64)),
            dict(oldIdentity=dict(report["oldIdentity"], signing="ad-hoc")),
            dict(replacement={}),
            dict(replacement=dict(report["replacement"], generation="foreign")),
            dict(original=dict(report["original"], modelRequests=2)),
            dict(original={}),
            dict(oldIdentity=report["identity"]),
            dict(stops=[]),
            dict(documents=[]),
            dict(launches=[]),
            dict(timeline=[]),
            dict(checks={}),
            dict(stops=[report["stops"][0]] * 3),
        ]:
            summary = self.mod.build_summary(
                self.candidate, {key: self.write_json("upgrade.json", dict(report, **patch))}, ROOT
            )
            self.assertEqual(summary["overall"], "blocked", patch)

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
            "isolated-legacy-data": self.write_json(
                "legacy.json",
                {"candidateRevision": self.rev, "isolatedCopy": True, "passed": True},
            ),
            "real-provider-smoke": self.write_json(
                "provider.json",
                {"candidateRevision": self.rev, "sanitized": True, "passed": True},
            ),
            "mobile-client": self.write_json(
                "mobile.json", {"candidateRevision": self.rev, "passed": True}
            ),
        }
        for key in ("signed-app-lifecycle", "upgrade-and-recovery", "l4-blind-critique"):
            evidence[key] = self.write_json(key + ".json", self.packaged(key))
        summary = self.mod.build_summary(self.candidate, evidence, ROOT)
        self.assertTrue(summary["releaseReady"])
        self.assertEqual(summary["overall"], "ready")
        self.assertEqual(summary["counts"], {"passed": 8, "failed": 0, "stale": 0, "unverified": 0})
        md = self.mod.render_markdown(summary)
        self.assertIn("Candidate Release Acceptance Summary", md)
        self.assertIn("**READY**", md)
        self.assertIn("Journey × Surface × Artifact Coverage", md)


if __name__ == "__main__":
    unittest.main()
