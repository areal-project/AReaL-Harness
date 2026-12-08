import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("pre_review", ROOT / "scripts/pre-review.py")
pre_review = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pre_review)


class PreReviewRoutingTests(unittest.TestCase):
    def test_routes_rust_gui_protocol_python_and_docs(self):
        steps = pre_review.build_steps(
            ROOT,
            [
                "core/host/src/updates.rs",
                "clients/gui/renderer/src/Composer.tsx",
                "schemas/areal-host-protocol-v1.json",
                "scripts/pre-review.py",
                "docs/features.md",
            ],
        )
        ids = [step["id"] for step in steps]
        self.assertEqual(
            ids,
            [
                "public-hygiene",
                "host-protocol-fast",
                "rust-fmt",
                "rust-clippy",
                "rust-size",
                "gui-vp-check",
                "gui-copy-budget",
                "gui-ui-honesty",
                "python-ruff-check",
                "python-ruff-format",
                "docs-check",
            ],
        )
        clippy = next(step for step in steps if step["id"] == "rust-clippy")
        self.assertIn("areal-host", clippy["cmd"])
        vp_check = next(step for step in steps if step["id"] == "gui-vp-check")
        self.assertIn("renderer/src/Composer.tsx", vp_check["cmd"])

    def test_empty_change_only_runs_public_hygiene(self):
        steps = pre_review.build_steps(ROOT, [])
        self.assertEqual([step["id"] for step in steps], ["public-hygiene"])

    def test_root_english_docs_trigger_docs_check(self):
        for doc in ("README.en.md", "CONTRIBUTING.en.md", "SECURITY.en.md"):
            steps = pre_review.build_steps(ROOT, [doc])
            self.assertEqual(
                [step["id"] for step in steps],
                ["public-hygiene", "docs-check"],
                f"expected docs-check for {doc}",
            )

    def test_invalid_base_ref_fails_closed(self):
        with self.assertRaises(RuntimeError):
            pre_review.collect_changed_files(ROOT, base="refs/heads/nonexistent-pre-review-base")
        rc = pre_review.main(["--plan", "--base", "refs/heads/nonexistent-pre-review-base"])
        self.assertNotEqual(rc, 0)

    def test_scoped_files_uses_targeted_rustfmt_instead_of_workspace_all(self):
        steps = pre_review.build_steps(
            ROOT,
            ["core/host/src/service_run.rs"],
            scoped_files=True,
        )
        rust_fmt = next(step for step in steps if step["id"] == "rust-fmt")
        self.assertEqual(
            rust_fmt["cmd"],
            ["rustfmt", "--edition", "2024", "--check", "core/host/src/service_run.rs"],
        )

    def test_standalone_workspace_crates_are_excluded_from_root_clippy(self):
        self.assertIsNone(
            pre_review.crate_name_for_path(ROOT, "clients/nsh/ext/areal-nsh-native/src/lib.rs")
        )
        steps = pre_review.build_steps(
            ROOT,
            [
                "clients/client-core/src/lib.rs",
                "clients/nsh/ext/areal-nsh-native/src/lib.rs",
            ],
        )
        clippy = next(step for step in steps if step["id"] == "rust-clippy")
        self.assertIn("areal-client-core", clippy["cmd"])
        self.assertNotIn("areal-nsh-native", clippy["cmd"])
        self.assertIn("nsh-smoke", [step["id"] for step in steps])


if __name__ == "__main__":
    unittest.main()
