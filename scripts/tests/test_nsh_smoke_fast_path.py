"""Unit tests for clients/nsh/scripts/smoke.sh fast path and rustup PATH coordination (Item 245)."""

from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SMOKE_SCRIPT = ROOT / "clients/nsh/scripts/smoke.sh"
NSH_MANIFEST = ROOT / "clients/nsh/nsh.json"

STUB_WITH_CI_ENV = """#!/usr/bin/env bash
# Self-contained stub reproducing .agents/scripts/with-ci-env.sh section 5b
# (rustup vs huacnlee-cargo PATH re-prioritization and warning contract).
_areal_stub_with_ci_env() {
  local in_nsh=0
  case "$PWD" in
    */clients/nsh|*/clients/nsh/*) in_nsh=1 ;;
  esac

  local huacnlee_bin="$HOME/.local/share/huacnlee-cargo/bin"
  local nsh_cargo_home="${CARGO_HOME:-${HOME:+$HOME/.cargo}}"
  local nsh_target_dir="${nsh_cargo_home:+$nsh_cargo_home/nsh-target}"

  if [ "${AREAL_USE_RUSTUP_CARGO:-0}" != "1" ]; then
    if [ -x "$huacnlee_bin/cargo" ]; then
      local rustup_ahead="" seen_huacnlee=0 p_rem p_entry p_trimmed p_filtered="" p_sep=""
      p_rem="$PATH:"
      while [ -n "$p_rem" ]; do
        p_entry=${p_rem%%:*}
        p_rem=${p_rem#*:}
        p_trimmed="${p_entry%/}"
        if [ "$p_trimmed" = "$huacnlee_bin" ]; then
          seen_huacnlee=1
          continue
        fi
        if [ "$seen_huacnlee" = "0" ] && [ -z "$rustup_ahead" ]; then
          case "$p_trimmed" in
            */.rustup/bin|*/.rustup/toolchains/*/bin|*/rustup/bin)
              rustup_ahead="$p_trimmed"
              ;;
          esac
        fi
        p_filtered="$p_filtered$p_sep$p_entry"
        p_sep=:
      done
      if [ -n "$rustup_ahead" ]; then
        echo "[with-ci-env] WARN: rustup bin ($rustup_ahead) precedes huacnlee-cargo in PATH while AREAL_USE_RUSTUP_CARGO!=1; re-prioritizing $huacnlee_bin to keep ~/.cargo/targets shared." >&2
      fi
      export PATH="$huacnlee_bin${p_filtered:+:$p_filtered}"
    elif [ "$in_nsh" = "1" ] && [ -z "${CARGO_TARGET_DIR:-}" ] && [ -n "$nsh_target_dir" ]; then
      export CARGO_TARGET_DIR="$nsh_target_dir"
    fi
  else
    if [ "$in_nsh" = "0" ]; then
      echo "[with-ci-env] WARN: AREAL_USE_RUSTUP_CARGO=1 invoked outside clients/nsh (cwd=$PWD)." >&2
    fi
    if [ -z "${CARGO_TARGET_DIR:-}" ] && [ -n "$nsh_target_dir" ]; then
      export CARGO_TARGET_DIR="$nsh_target_dir"
    fi
    case ":$PATH:" in
      *":$huacnlee_bin:"*)
        local r_rem="$PATH:" r_entry r_trimmed r_filtered="" r_sep="" has_other_cargo=0
        while [ -n "$r_rem" ]; do
          r_entry=${r_rem%%:*}
          r_rem=${r_rem#*:}
          r_trimmed="${r_entry%/}"
          if [ "$r_trimmed" = "$huacnlee_bin" ]; then
            continue
          fi
          if [ -n "$r_trimmed" ] && [ -x "$r_trimmed/cargo" ]; then
            has_other_cargo=1
          fi
          r_filtered="$r_filtered$r_sep$r_entry"
          r_sep=:
        done
        if [ "$has_other_cargo" = "1" ]; then
          export PATH="$r_filtered"
        fi
        ;;
    esac
  fi

  export AREAL_WITH_CI_ENV_ACTIVE=1
}
_areal_stub_with_ci_env
unset -f _areal_stub_with_ci_env
"""


def _expected_smoke_versions() -> tuple[str, str]:
    text = SMOKE_SCRIPT.read_text(encoding="utf-8")
    m = re.search(r'"(nsh [0-9.]+)".*"(rustc [0-9.]+)"', text)
    if not m:
        raise AssertionError("failed to extract expected nsh/rustc versions from smoke.sh")
    return m.group(1), m.group(2)


def _write_exec(path: Path, content: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    path.chmod(0o755)
    return path


class NshSmokeFastPathTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.base = Path(self._tmp.name)
        self.nsh_ver, self.rustc_ver = _expected_smoke_versions()

    def _build_fixture(self, *, source_with_ci_env: bool = False) -> dict[str, Path]:
        repo = self.base / "repo"
        nsh_dir = repo / "clients/nsh"
        home = self.base / "home"
        cargo_home = self.base / "cargo-home"
        stub_bin = self.base / "stub-bin"
        huacnlee_bin = home / ".local/share/huacnlee-cargo/bin"
        rustup_bin = home / ".rustup/bin"
        log_file = self.base / "calls.jsonl"

        for d in (
            nsh_dir / "scripts",
            nsh_dir / "verification",
            nsh_dir / "tests",
            repo / ".agents/scripts",
            home,
            cargo_home,
            stub_bin,
            huacnlee_bin,
            rustup_bin,
        ):
            d.mkdir(parents=True, exist_ok=True)

        shutil.copy2(SMOKE_SCRIPT, nsh_dir / "scripts/smoke.sh")
        shutil.copy2(NSH_MANIFEST, nsh_dir / "nsh.json")
        _write_exec(repo / ".agents/scripts/with-ci-env.sh", STUB_WITH_CI_ENV)

        # Keep real python3 reachable ahead of system PATH.
        python_link = stub_bin / "python3"
        python_link.symlink_to(Path(sys.executable))

        # Stub uname to deterministically emulate Darwin arm64 on any host OS.
        _write_exec(
            stub_bin / "uname",
            "#!/bin/sh\n"
            'case "${1:-}" in\n'
            '  -s|"") echo "Darwin" ;;\n'
            '  -m) echo "arm64" ;;\n'
            '  -sm|-ms) echo "Darwin arm64" ;;\n'
            '  *) echo "Darwin" ;;\n'
            "esac\n",
        )
        _write_exec(stub_bin / "npm", "#!/bin/sh\nexit 0\n")
        _write_exec(
            stub_bin / "node",
            '#!/bin/sh\nif [ "${1:-}" = "-p" ]; then echo "24.22.1"; exit 0; fi\nexit 0\n',
        )
        _write_exec(
            stub_bin / "nsh",
            f"#!/bin/sh\n"
            f'if [ "${{1:-}}" = "--version" ]; then echo "{self.nsh_ver} (stub)"; exit 0; fi\n'
            f"exit 0\n",
        )

        # Stub huacnlee-cargo (must be overridden by prefer_rustup_cargo_for_nsh).
        _write_exec(
            huacnlee_bin / "cargo",
            "#!/bin/sh\n"
            'if [ "${1:-}" = "--version" ]; then echo "cargo 1.102.0 (huacnlee/cargo 0.103.0-5)"; exit 0; fi\n'
            "exit 0\n",
        )

        # Stub stock rustup cargo + rustc + rustup.
        rustup_cargo = _write_exec(
            rustup_bin / "cargo",
            "#!/bin/sh\n"
            'if [ "${1:-}" = "--version" ]; then echo "cargo 1.100.0 (stock)"; exit 0; fi\n'
            "exit 0\n",
        )
        _write_exec(
            rustup_bin / "rustc",
            f"#!/bin/sh\n"
            f'if [ "${{1:-}}" = "--version" ]; then echo "{self.rustc_ver} (stock)"; exit 0; fi\n'
            f"exit 0\n",
        )
        _write_exec(
            rustup_bin / "rustup",
            f"#!/bin/sh\n"
            f'if [ "${{1:-}}" = "which" ] && [ "${{2:-}}" = "cargo" ]; then echo "{rustup_cargo}"; exit 0; fi\n'
            f"exit 1\n",
        )

        # Stub scripts/nsh.sh: optionally sources ../../.agents/scripts/with-ci-env.sh just like
        # bootstrap_ci_env() in the real clients/nsh/scripts/nsh.sh, then records env & args.
        ci_env_hook = (
            'if [[ "${AREAL_WITH_CI_ENV_ACTIVE:-0}" != "1" ]]; then\n'
            '  source "../../.agents/scripts/with-ci-env.sh"\n'
            "fi\n"
            if source_with_ci_env
            else ""
        )
        _write_exec(
            nsh_dir / "scripts/nsh.sh",
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            f"{ci_env_hook}"
            f'printf "nsh.sh\\t%s\\t%s\\t%s\\t%s\\n" '
            '"$(command -v cargo 2>/dev/null || true)" '
            '"${AREAL_USE_RUSTUP_CARGO:-}" '
            '"${CARGO_TARGET_DIR:-}" '
            f'"$*" >> "{log_file}"\n',
        )

        # Stub verification/cold-start.py: records invocation without running Cargo or macOS log stream.
        _write_exec(
            nsh_dir / "verification/cold-start.py",
            "import os, shutil, sys\n"
            f"log_path = {str(log_file)!r}\n"
            'line = "\\t".join([\n'
            '    "cold-start.py",\n'
            '    shutil.which("cargo") or "",\n'
            '    os.environ.get("AREAL_USE_RUSTUP_CARGO", ""),\n'
            '    os.environ.get("CARGO_TARGET_DIR", ""),\n'
            '    " ".join(sys.argv[1:]),\n'
            ']) + "\\n"\n'
            'with open(log_path, "a", encoding="utf-8") as fh:\n'
            "    fh.write(line)\n",
        )

        return {
            "repo": repo,
            "nsh_dir": nsh_dir,
            "smoke": nsh_dir / "scripts/smoke.sh",
            "home": home,
            "cargo_home": cargo_home,
            "stub_bin": stub_bin,
            "huacnlee_bin": huacnlee_bin,
            "rustup_bin": rustup_bin,
            "rustup_cargo": rustup_cargo,
            "log_file": log_file,
        }

    def _run_smoke(
        self,
        fixture: dict[str, Path],
        args: list[str],
        *,
        extra_env: dict[str, str] | None = None,
        rustup_first: bool = False,
    ) -> tuple[subprocess.CompletedProcess[str], list[dict]]:
        fixture["log_file"].unlink(missing_ok=True)
        path_parts = [str(fixture["stub_bin"])]
        if rustup_first:
            path_parts.extend([str(fixture["rustup_bin"]), str(fixture["huacnlee_bin"])])
        else:
            path_parts.extend([str(fixture["huacnlee_bin"]), str(fixture["rustup_bin"])])
        path_parts.extend(["/usr/bin", "/bin"])

        env = {
            "HOME": str(fixture["home"]),
            "CARGO_HOME": str(fixture["cargo_home"]),
            "PATH": ":".join(path_parts),
            "TMPDIR": str(self.base),
            "AREAL_DISABLE_LOCAL_SIGN": "1",
        }
        if extra_env:
            env.update(extra_env)

        proc = subprocess.run(
            ["bash", str(fixture["smoke"]), *args],
            cwd=fixture["repo"],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        records: list[dict] = []
        if fixture["log_file"].is_file():
            for line in fixture["log_file"].read_text(encoding="utf-8").splitlines():
                if line.strip():
                    tool, cargo_bin, use_rustup, target_dir, args_str = line.split("\t", 4)
                    records.append(
                        {
                            "tool": tool,
                            "cargo": cargo_bin,
                            "AREAL_USE_RUSTUP_CARGO": use_rustup or None,
                            "CARGO_TARGET_DIR": target_dir or None,
                            "argv": args_str.split() if args_str else [],
                        }
                    )
        return proc, records

    def test_local_require_nsh_uses_fast_path_and_exports_rustup_env(self) -> None:
        fixture = self._build_fixture()
        proc, records = self._run_smoke(fixture, ["--require-nsh"])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

        tools_and_args = [(r["tool"], r["argv"]) for r in records]
        self.assertIn(("nsh.sh", ["check", "."]), tools_and_args)
        self.assertIn(("nsh.sh", ["build", ".", "-o", ".nsh/smoke-app"]), tools_and_args)
        self.assertIn(("nsh.sh", ["test", "."]), tools_and_args)
        self.assertFalse(
            any(r["tool"] == "cold-start.py" for r in records),
            f"local smoke.sh --require-nsh must not invoke cold-start.py: {records}",
        )

        expected_target = str(fixture["cargo_home"] / "nsh-target")
        test_record = next(
            r for r in records if r["tool"] == "nsh.sh" and r["argv"] == ["test", "."]
        )
        self.assertEqual(test_record["AREAL_USE_RUSTUP_CARGO"], "1")
        self.assertEqual(test_record["CARGO_TARGET_DIR"], expected_target)
        self.assertEqual(test_record["cargo"], str(fixture["rustup_cargo"]))

    def test_cold_start_opt_ins_invoke_cold_start_py(self) -> None:
        fixture = self._build_fixture()
        cases = (
            ("cli-flag", ["--require-nsh", "--cold-start"], {}),
            ("env-opt-in", ["--require-nsh"], {"AREAL_NSH_COLD_START": "1"}),
            ("github-actions", ["--require-nsh"], {"GITHUB_ACTIONS": "true"}),
        )
        for label, args, extra_env in cases:
            with self.subTest(case=label):
                proc, records = self._run_smoke(fixture, args, extra_env=extra_env)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                tools_and_args = [(r["tool"], r["argv"]) for r in records]
                self.assertIn(("cold-start.py", ["test"]), tools_and_args)
                self.assertNotIn(("nsh.sh", ["test", "."]), tools_and_args)

    def test_github_actions_can_opt_out_with_cold_start_zero(self) -> None:
        fixture = self._build_fixture()
        proc, records = self._run_smoke(
            fixture,
            ["--require-nsh"],
            extra_env={"GITHUB_ACTIONS": "true", "AREAL_NSH_COLD_START": "0"},
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        tools_and_args = [(r["tool"], r["argv"]) for r in records]
        self.assertIn(("nsh.sh", ["test", "."]), tools_and_args)
        self.assertNotIn(("cold-start.py", ["test"]), tools_and_args)

    def test_conflicting_cold_start_flags_exit_2(self) -> None:
        fixture = self._build_fixture()
        for bad_args, extra in (
            (["--cold-start", "--skip-visual"], {}),
            (["--cold-start", "--manifest-only"], {}),
            (["--cold-start", "--skip-visual"], {"AREAL_NSH_FULL_VISUAL": "1"}),
        ):
            with self.subTest(args=bad_args, extra=extra):
                proc, records = self._run_smoke(fixture, bad_args, extra_env=extra)
                self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
                self.assertIn("--cold-start conflicts with", proc.stderr)
                self.assertEqual(records, [])

        help_proc, _ = self._run_smoke(fixture, ["--help"])
        self.assertEqual(help_proc.returncode, 0, help_proc.stdout + help_proc.stderr)
        self.assertIn("--cold-start", help_proc.stdout)

    def test_prefer_rustup_cargo_with_ci_env_produces_zero_path_ping_pong_warnings(self) -> None:
        fixture = self._build_fixture(source_with_ci_env=True)
        expected_target = str(fixture["cargo_home"] / "nsh-target")

        for label, rustup_first, extra_env in (
            ("huacnlee-first-unset", False, {}),
            ("huacnlee-first-zero", False, {"AREAL_USE_RUSTUP_CARGO": "0"}),
            ("rustup-already-first-unset", True, {}),
            ("rustup-already-first-zero", True, {"AREAL_USE_RUSTUP_CARGO": "0"}),
        ):
            with self.subTest(case=label):
                proc, records = self._run_smoke(
                    fixture,
                    ["--require-nsh"],
                    extra_env=extra_env,
                    rustup_first=rustup_first,
                )
                combined = proc.stdout + proc.stderr
                self.assertEqual(proc.returncode, 0, combined)
                self.assertNotIn("[with-ci-env] WARN", combined)
                self.assertEqual(len(records), 3, records)
                for rec in records:
                    self.assertEqual(rec["AREAL_USE_RUSTUP_CARGO"], "1", rec)
                    self.assertEqual(rec["CARGO_TARGET_DIR"], expected_target, rec)
                    self.assertEqual(rec["cargo"], str(fixture["rustup_cargo"]), rec)

        # Control check: prove the fixture reproduces the real with-ci-env WARN ping-pong when
        # rustup precedes huacnlee-cargo without AREAL_USE_RUSTUP_CARGO=1.
        control = subprocess.run(
            [
                "bash",
                "-c",
                'source "../../.agents/scripts/with-ci-env.sh" && command -v cargo',
            ],
            cwd=fixture["nsh_dir"],
            env={
                "HOME": str(fixture["home"]),
                "CARGO_HOME": str(fixture["cargo_home"]),
                "PATH": f"{fixture['stub_bin']}:{fixture['rustup_bin']}:{fixture['huacnlee_bin']}:/usr/bin:/bin",
                "TMPDIR": str(self.base),
                "AREAL_DISABLE_LOCAL_SIGN": "1",
            },
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(control.returncode, 0, control.stdout + control.stderr)
        self.assertIn("[with-ci-env] WARN: rustup bin", control.stderr)
        self.assertEqual(control.stdout.strip(), str(fixture["huacnlee_bin"] / "cargo"))


if __name__ == "__main__":
    unittest.main()
