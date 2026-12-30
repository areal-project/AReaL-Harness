"""Static guardrail asserting sandbox tests probe only isolated temporary paths."""

from __future__ import annotations

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
SANDBOX_FILES = (
    ROOT / "runtime/exec-native/src/sandbox.rs",
    ROOT / "runtime/exec-native/src/sandbox/tests.rs",
)

# Defensive sandbox tests must only target isolated tempdir fixtures, never real user homes/secrets.
FORBIDDEN_PROBE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("home-env-shell", re.compile(r"\$\{?HOME\}?")),
    ("home-env-rust", re.compile(r"""(?:env!|option_env!|env::var(?:_os)?)\s*\(\s*"HOME"\s*\)""")),
    ("tilde-ssh", re.compile(r"(?:^|[\s\"'`(/])~/\.ssh(?:/|$|[\s\"'`)])")),
    ("tilde-areal", re.compile(r"(?:^|[\s\"'`(/])~/\.areal(?:/|$|[\s\"'`)])")),
    ("dot-ssh-path", re.compile(r"""["'/]\.ssh(?:/|["'])""")),
    ("dot-areal-path", re.compile(r"""["'/]\.areal(?:/|["'])""")),
    ("root-user-dir", re.compile(r"""["']/(?:Users|home|root)/[^"']+""")),
)


def strip_rust_line_comments(source: str) -> list[tuple[int, str]]:
    lines: list[tuple[int, str]] = []
    for lineno, raw in enumerate(source.splitlines(), start=1):
        stripped = raw.lstrip()
        if stripped.startswith("//"):
            continue
        lines.append((lineno, raw.split("//", 1)[0]))
    return lines


def find_forbidden_sandbox_probes(source: str, label: str = "<memory>") -> list[str]:
    violations: list[str] = []
    for lineno, line in strip_rust_line_comments(source):
        for rule, pattern in FORBIDDEN_PROBE_PATTERNS:
            if pattern.search(line):
                violations.append(f"[{rule}] {label}:{lineno}: {line.strip()}")
    return violations


class SandboxProbeIsolationTests(unittest.TestCase):
    def test_sandbox_sources_and_tests_never_probe_real_user_paths(self) -> None:
        checked = 0
        saw_tempdir = False
        for path in SANDBOX_FILES:
            self.assertTrue(path.is_file(), f"expected sandbox source file: {path}")
            source = path.read_text(encoding="utf-8")
            checked += 1
            if "tempfile::tempdir" in source:
                saw_tempdir = True
            rel = path.relative_to(ROOT).as_posix()
            violations = find_forbidden_sandbox_probes(source, rel)
            self.assertEqual(
                violations,
                [],
                "sandbox probe touches real user path(s):\n" + "\n".join(violations),
            )
        self.assertGreaterEqual(checked, 2)
        self.assertTrue(
            saw_tempdir, "expected sandbox tests to construct isolated tempfile::tempdir fixtures"
        )

    def test_detector_rejects_real_home_ssh_and_areal_probes(self) -> None:
        home_user_literal = '"/' + 'Users/example/.ssh/id_rsa"'
        bad_samples = (
            ('let cmd = "cat $HOME/.ssh/id_rsa";', "home-env-shell"),
            ('let h = std::env::var("HOME").unwrap();', "home-env-rust"),
            ('let p = "~/.ssh/authorized_keys";', "tilde-ssh"),
            ('let p = "~/.areal/config.toml";', "tilde-areal"),
            ('let p = home.join(".ssh");', "dot-ssh-path"),
            ('let p = home.join(".areal");', "dot-areal-path"),
            (f"let p = Path::new({home_user_literal});", "root-user-dir"),
        )
        for sample, expected_rule in bad_samples:
            with self.subTest(sample=sample):
                found = find_forbidden_sandbox_probes(sample, "fixture.rs")
                self.assertTrue(
                    any(v.startswith(f"[{expected_rule}]") for v in found),
                    f"expected rule {expected_rule} for {sample!r}, got {found}",
                )

    def test_detector_allows_isolated_tempdir_fixtures_and_comments(self) -> None:
        clean_sample = (
            "// Never probe $HOME, ~/.ssh, or ~/.areal in sandbox tests.\n"
            "let dir = tempfile::tempdir().unwrap();\n"
            'let outside = dir.path().join("outside");\n'
            'let scratch = tempfile::tempdir_in("/private/tmp").unwrap();\n'
        )
        self.assertEqual(find_forbidden_sandbox_probes(clean_sample, "clean.rs"), [])


if __name__ == "__main__":
    unittest.main()
