import importlib.util
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/check-nsh-version.py"
SPEC = importlib.util.spec_from_file_location("check_nsh_version", SCRIPT)
checker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(checker)

TRACKED_FILES = (
    ".github/workflows/nsh.yml",
    "scripts/check-nsh-macos.sh",
    "clients/nsh/scripts/smoke.sh",
    "clients/nsh/scripts/nsh.sh",
    "clients/nsh/ext/areal-nsh-native/Cargo.toml",
    "clients/nsh/ext/areal-nsh-native/Cargo.lock",
    "clients/nsh/verification/Cargo.toml",
    "clients/nsh/verification/Cargo.lock",
    "clients/nsh/verification/verify.sh",
    "clients/nsh/verification/cold-start.py",
)


class CheckNshVersionTests(unittest.TestCase):
    def _stage_fixture(self) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for rel in TRACKED_FILES:
            dst = root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / rel, dst)
        patches_src = ROOT / "clients/nsh/patches"
        patches_dst = root / "clients/nsh/patches"
        patches_dst.mkdir(parents=True, exist_ok=True)
        for patch in patches_src.glob("nsh-platform-macos-*.patch"):
            shutil.copy2(patch, patches_dst / patch.name)
        return root

    def test_real_repo_passes_cli_and_api(self):
        self.assertEqual(checker.check_nsh_versions(ROOT), [])
        proc = subprocess.run(
            [sys.executable, str(SCRIPT)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("NSH version consistency OK:", proc.stdout)

    def test_clean_fixture_passes(self):
        root = self._stage_fixture()
        self.assertEqual(checker.check_nsh_versions(root), [])

    def test_single_file_mutations_all_fail(self):
        wf_text = (ROOT / ".github/workflows/nsh.yml").read_text(encoding="utf-8")
        ver, sha = checker._parse_workflow_pin(wf_text)
        self.assertIsNotNone(ver)
        self.assertIsNotNone(sha)
        stale_ver = "0.10.0" if ver != "0.10.0" else "0.9.0"
        stale_sha = "0" * 64

        cases = [
            (".github/workflows/nsh.yml", ver, stale_ver, "scripts/check-nsh-macos.sh"),
            (".github/workflows/nsh.yml", sha, stale_sha, "scripts/check-nsh-macos.sh"),
            ("scripts/check-nsh-macos.sh", sha, stale_sha, "scripts/check-nsh-macos.sh"),
            (
                "scripts/check-nsh-macos.sh",
                f"nsh {ver} (",
                f"nsh {stale_ver} (",
                "scripts/check-nsh-macos.sh",
            ),
            (
                "clients/nsh/scripts/smoke.sh",
                f"nsh {ver}",
                f"nsh {stale_ver}",
                "clients/nsh/scripts/smoke.sh",
            ),
            (
                "clients/nsh/scripts/nsh.sh",
                f"nsh-platform-macos-{ver}",
                f"nsh-platform-macos-{stale_ver}",
                "clients/nsh/scripts/nsh.sh",
            ),
            (
                "clients/nsh/scripts/nsh.sh",
                f"unpack_crate nsh-platform-macos {ver}",
                f"unpack_crate nsh-platform-macos {stale_ver}",
                "clients/nsh/scripts/nsh.sh",
            ),
            (
                "clients/nsh/scripts/nsh.sh",
                f'cores != [("{ver}"',
                f'cores != [("{stale_ver}"',
                "clients/nsh/scripts/nsh.sh",
            ),
            (
                "clients/nsh/ext/areal-nsh-native/Cargo.toml",
                f'nsh-core = "={ver}"',
                f'nsh-core = "={stale_ver}"',
                "clients/nsh/ext/areal-nsh-native/Cargo.toml",
            ),
            (
                "clients/nsh/ext/areal-nsh-native/Cargo.lock",
                f'name = "nsh-core"\nversion = "{ver}"',
                f'name = "nsh-core"\nversion = "{stale_ver}"',
                "clients/nsh/ext/areal-nsh-native/Cargo.lock",
            ),
            (
                "clients/nsh/verification/Cargo.toml",
                f'nsh-testing = "={ver}"',
                f'nsh-testing = "={stale_ver}"',
                "clients/nsh/verification/Cargo.toml",
            ),
            (
                "clients/nsh/verification/Cargo.lock",
                f'name = "nsh-core"\nversion = "{ver}"',
                f'name = "nsh-core"\nversion = "{stale_ver}"',
                "clients/nsh/verification/Cargo.lock",
            ),
            (
                "clients/nsh/verification/verify.sh",
                f'cores != [("{ver}"',
                f'cores != [("{stale_ver}"',
                "clients/nsh/verification/verify.sh",
            ),
            (
                "clients/nsh/verification/cold-start.py",
                f'description["nsh"] != "{ver}"',
                f'description["nsh"] != "{stale_ver}"',
                "clients/nsh/verification/cold-start.py",
            ),
        ]

        for rel, old, new, expected_mention in cases:
            with self.subTest(rel=rel, old=old):
                root = self._stage_fixture()
                target = root / rel
                content = target.read_text(encoding="utf-8")
                self.assertIn(old, content, f"fixture {rel} missing {old!r}")
                target.write_text(content.replace(old, new, 1), encoding="utf-8")
                errors = checker.check_nsh_versions(root)
                self.assertTrue(errors, f"expected lint failure when mutating {rel}")
                self.assertTrue(
                    any(expected_mention in err for err in errors),
                    f"expected {expected_mention!r} in {errors}",
                )

    def test_duplicate_nsh_core_in_cargo_lock_fails(self):
        root = self._stage_fixture()
        lock = root / "clients/nsh/verification/Cargo.lock"
        lock.write_text(
            lock.read_text(encoding="utf-8")
            + '\n[[package]]\nname = "nsh-core"\nversion = "0.10.0"\n',
            encoding="utf-8",
        )
        errors = checker.check_nsh_versions(root)
        self.assertTrue(any("duplicate" in err and "nsh-core" in err for err in errors), errors)

    def test_stale_or_missing_platform_patch_fails(self):
        root = self._stage_fixture()
        patches = root / "clients/nsh/patches"
        (patches / "nsh-platform-macos-0.9.0.patch").write_text("", encoding="utf-8")
        errors = checker.check_nsh_versions(root)
        self.assertTrue(any("stale platform patch" in err for err in errors), errors)

        root2 = self._stage_fixture()
        for p in (root2 / "clients/nsh/patches").glob("nsh-platform-macos-*.patch"):
            p.unlink()
        errors2 = checker.check_nsh_versions(root2)
        self.assertTrue(any("missing matching platform patch" in err for err in errors2), errors2)

    def test_other_workflow_drift_fails(self):
        root = self._stage_fixture()
        other = root / ".github/workflows/other.yml"
        other.write_text("env:\n  NSH_VERSION: '0.9.0'\n", encoding="utf-8")
        errors = checker.check_nsh_versions(root)
        self.assertTrue(any(".github/workflows/other.yml" in err for err in errors), errors)
