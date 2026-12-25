import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "check-gate-delta.py"
BUDGET = "clients/gui/bundle-budget.json"
P0 = "clients/gui/scripts/reading-stream-p0.test.mjs"
REFERENCES_BASELINE = "scripts/check-references-baseline.json"
ACTIVE = '#[tokio::test(flavor = "current_thread")]\nasync fn keeps_running() {}\n'
MANUAL = '#[test]\n#[ignore = "manual fixture"]\nfn external() {}\n'


class GateDelta(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.git("init", "-q")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.budget = {
            "schemaVersion": 1,
            "totalJsBytes": 100,
            "entries": {"index.html": 50},
            "lazyChunks": {"shared": 20, "old-hash": 10},
            "forbiddenInitialModules": ["heavy.ts"],
        }
        self.write(BUDGET, json.dumps(self.budget))
        self.write(P0, "test()")
        self.write("src/tests.rs", ACTIVE + MANUAL)
        self.write(
            "src/modules.rs",
            "mod a { #[test] fn same() {} } mod b { #[test] #[ignore] fn same() {} }",
        )
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD")
        self.git("commit", "--allow-empty", "-qm", "branch")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, text=True).strip()

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    def check(self, code, *args, base=None):
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), "--base", self.base if base is None else base, *args],
            cwd=self.root,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        self.assertEqual(proc.returncode, code, proc.stdout)
        return proc.stdout

    def test_requires_distinct_base(self):
        for base in ("", "missing", "HEAD", self.git("rev-parse", "HEAD")):
            with self.subTest(base=base):
                self.assertIn("base", self.check(2, base=base))

    def test_budget_tightening_and_chunk_rotation(self):
        self.write(
            BUDGET,
            json.dumps(
                dict(
                    self.budget,
                    totalJsBytes=99,
                    entries={"index.html": 49},
                    lazyChunks={"shared": 19, "new-hash": 40},
                    forbiddenInitialModules=["heavy.ts", "new.ts"],
                )
            ),
        )
        self.check(0)

    def test_budget_weakenings_and_invalid_fields(self):
        for key, value in (
            ("totalJsBytes", 101),
            ("entries", {"index.html": 51}),
            ("entries", {}),
            ("lazyChunks", {"shared": 21}),
            ("forbiddenInitialModules", []),
            ("forbiddenInitialModules", ["heavy.ts", 7]),
            ("totalJsBytes", True),
            ("entries", {"index.html": "10"}),
            ("lazyChunks", None),
            ("schemaVersion", 2),
        ):
            with self.subTest(key=key, value=value):
                self.write(BUDGET, json.dumps({**self.budget, key: value}))
                self.assertIn(key, self.check(1))
        for key in self.budget:
            self.write(BUDGET, json.dumps({k: v for k, v in self.budget.items() if k != key}))
            self.assertIn(key, self.check(1))

    def test_active_to_ignored_even_with_reason_or_offsetting_removal(self):
        for attr in ("#[ignore]", '#[ignore = "temporary"]'):
            self.write(
                "src/tests.rs",
                attr + "\n" + ACTIVE + MANUAL.replace('#[ignore = "manual fixture"]', ""),
            )
            self.assertIn("keeps_running", self.check(1))

    def test_module_names_do_not_mask_each_other(self):
        self.write(
            "src/modules.rs",
            'mod a { #[test] #[ignore = "r"] fn same() {} } mod b { #[test] #[ignore] fn same() {} }',
        )
        self.assertIn("a::same", self.check(1))

    def test_file_rename_preserves_test_identity(self):
        self.git("mv", "src/tests.rs", "src/other tests.rs")
        self.write("src/other tests.rs", '#[ignore = "later"]\n' + ACTIVE + MANUAL)
        self.assertIn("keeps_running", self.check(1, "--files", "src/other tests.rs"))

    def test_manual_and_non_code(self):
        self.write(
            "src/tests.rs",
            ACTIVE
            + MANUAL
            + """
/* #[test] #[ignore] fn disabled() {} */
const EXAMPLE: &str = r#"#[test] #[ignore] fn disabled() {}"#;
// #[ignore]
#[test] fn normal() {}
""",
        )
        self.assertNotIn("external", self.check(0))
        self.write("src/new.rs", MANUAL)
        self.assertIn("external", self.check(0))
        self.write("src/new.rs", "#[test]\n#[ignore]\nfn new_test() {}")
        self.assertIn("new_test", self.check(1))
        self.check(0, "--files", "src/tests.rs")

    def test_frozen_path_removal_and_scoping(self):
        for path in (P0, BUDGET):
            (self.root / path).unlink()
            self.assertIn(path, self.check(1, "--files", path))
        self.check(0, "--files", "src/tests.rs")

    def test_standalone_smoke_allowlist_subset_ratchet(self):
        # 基线尚无 standaloneSmokeAllowlist 键时允许初始化。
        self.write(REFERENCES_BASELINE, json.dumps({"orphanScripts": []}))
        self.git("add", REFERENCES_BASELINE)
        self.git("commit", "-qm", "baseline without allowlist")
        base_without = self.git("rev-parse", "HEAD")
        self.write(
            REFERENCES_BASELINE,
            json.dumps(
                {
                    "orphanScripts": [],
                    "standaloneSmokeAllowlist": [
                        "scripts/a-smoke.py",
                        "scripts/b-smoke.py",
                    ],
                }
            ),
        )
        self.git("add", REFERENCES_BASELINE)
        self.git("commit", "-qm", "init allowlist")
        self.check(0, base=base_without)

        # 基线已有 standaloneSmokeAllowlist 后：纯删通过，新增或同数换名必失败。
        base_with = self.git("rev-parse", "HEAD")
        self.git("commit", "--allow-empty", "-qm", "next")

        self.write(
            REFERENCES_BASELINE,
            json.dumps(
                {
                    "orphanScripts": [],
                    "standaloneSmokeAllowlist": ["scripts/a-smoke.py"],
                }
            ),
        )
        self.check(0, base=base_with)

        for bad, expected in (
            (
                {
                    "orphanScripts": [],
                    "standaloneSmokeAllowlist": ["scripts/a-smoke.py", "scripts/c-smoke.py"],
                },
                "scripts/c-smoke.py",
            ),
            (
                {
                    "orphanScripts": [],
                    "standaloneSmokeAllowlist": [
                        "scripts/a-smoke.py",
                        "scripts/b-smoke.py",
                        "scripts/c-smoke.py",
                    ],
                },
                "scripts/c-smoke.py",
            ),
            ({"orphanScripts": []}, "removed standaloneSmokeAllowlist"),
        ):
            with self.subTest(bad=bad):
                self.write(REFERENCES_BASELINE, json.dumps(bad))
                self.assertIn(expected, self.check(1, base=base_with))
