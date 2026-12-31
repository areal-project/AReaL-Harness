"""Deterministic unit tests for Item 245 fast NSH verify.sh & check-nsh-macos.sh env."""

from __future__ import annotations

import json
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
VERIFY_SH = ROOT / "clients/nsh/verification/verify.sh"
CHECK_NSH_MACOS_SH = ROOT / "scripts/check-nsh-macos.sh"
NSH_TEST_CACHE_PY = ROOT / "clients/nsh/scripts/nsh_test_cache.py"

LONGBRIDGE_REV = "dd2ea6f530912af43a46eae66582a07fb851571e"


def _write_executable(path: Path, content: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    path.chmod(0o755)
    return path


class NshVerifyFastEnvTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="areal-nsh-verify-fast-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()
        self.repo = self.tmp / "repo"
        self.nsh_root = self.repo / "clients/nsh"
        self.home = self.tmp / "home"
        self.cargo_home = self.tmp / "cargo-home"
        self.bin_dir = self.tmp / "bin"
        self.rustup_bin = self.home / ".rustup/bin"
        self.huacnlee_bin = self.home / ".local/share/huacnlee-cargo/bin"
        self.cargo_log = self.tmp / "cargo.jsonl"
        self.lock_log = self.tmp / "local-cargo.jsonl"
        self.nsh_sh_log = self.tmp / "nsh-sh.jsonl"
        self.node_log = self.tmp / "node.jsonl"

        for d in (
            self.nsh_root / "verification",
            self.nsh_root / "scripts",
            self.nsh_root / "ext/areal-nsh-native",
            self.repo / "scripts",
            self.repo / ".agents/scripts",
            self.home,
            self.cargo_home,
            self.bin_dir,
            self.rustup_bin,
            self.huacnlee_bin,
        ):
            d.mkdir(parents=True, exist_ok=True)

        shutil.copy2(VERIFY_SH, self.nsh_root / "verification/verify.sh")
        (self.nsh_root / "verification/verify.sh").chmod(0o755)
        shutil.copy2(NSH_TEST_CACHE_PY, self.nsh_root / "scripts/nsh_test_cache.py")
        shutil.copy2(CHECK_NSH_MACOS_SH, self.repo / "scripts/check-nsh-macos.sh")
        (self.repo / "scripts/check-nsh-macos.sh").chmod(0o755)

        (self.nsh_root / "nsh.json").write_text(
            json.dumps(
                {
                    "dependencies": {
                        "nsh-longbridge": {
                            "github": "longbridge/nsh-longbridge",
                            "rev": LONGBRIDGE_REV,
                        }
                    }
                }
            )
            + "\n",
            encoding="utf-8",
        )
        (self.nsh_root / "nsh.lock").write_text(
            json.dumps(
                {
                    "packages": [
                        {
                            "name": "nsh-longbridge",
                            "commit": LONGBRIDGE_REV,
                            "source": f"git+https://github.com/longbridge/nsh-longbridge?rev={LONGBRIDGE_REV}",
                        }
                    ]
                }
            )
            + "\n",
            encoding="utf-8",
        )

        self._install_stubs()

    def _install_stubs(self) -> None:
        _write_executable(
            self.repo / ".agents/scripts/local-linker-wrapper.sh",
            "#!/bin/sh\nexit 0\n",
        )
        _write_executable(
            self.repo / ".agents/scripts/with-ci-env.sh",
            f"""#!/usr/bin/env bash
export CARGO_PROFILE_DEV_STRIP="${{CARGO_PROFILE_DEV_STRIP:-none}}"
export CARGO_PROFILE_TEST_STRIP="${{CARGO_PROFILE_TEST_STRIP:-none}}"
export CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER="${{CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER:-{self.repo}/.agents/scripts/local-linker-wrapper.sh}}"
export CARGO_BUILD_JOBS="${{CARGO_BUILD_JOBS:-8}}"
export RUST_TEST_THREADS="${{RUST_TEST_THREADS:-4}}"
if [[ -z "${{RUSTC_WRAPPER:-}}" && "${{AREAL_ENABLE_SCCACHE:-0}}" != "1" ]]; then
  export AREAL_DISABLE_SCCACHE=1
fi
export AREAL_WITH_CI_ENV_ACTIVE=1
""",
        )

        # Fake huacnlee cargo that should be bypassed on Darwin in favor of stock rustup cargo
        _write_executable(
            self.huacnlee_bin / "cargo",
            f"""#!{sys.executable}
import sys
if sys.argv[1:2] == ["--version"]:
    print("cargo 1.100.0 (huacnlee-stub)")
    raise SystemExit(0)
print("ERROR: huacnlee cargo should not be invoked by verify.sh on Darwin", file=sys.stderr)
raise SystemExit(99)
""",
        )

        # Stock rustup cargo + rustc + sccache + nm + node
        cargo_stub = f"""#!{sys.executable}
import json, os, pathlib, sys

args = sys.argv[1:]
if args[:1] == ["--version"]:
    print("cargo 1.100.0 (stock-stub)")
    raise SystemExit(0)

def opt(flag, default=""):
    for idx, tok in enumerate(args):
        if tok == flag and idx + 1 < len(args):
            return args[idx + 1]
        if tok.startswith(flag + "="):
            return tok.split("=", 1)[1]
    return default

log_path = os.environ.get("TEST_CARGO_LOG")
if log_path:
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({{
            "exe": sys.argv[0],
            "args": args,
            "cwd": os.getcwd(),
            "target_dir": os.environ.get("CARGO_TARGET_DIR"),
            "lock_held": os.environ.get("_AREAL_BUILD_LOCK_HELD"),
            "rustc_wrapper": os.environ.get("RUSTC_WRAPPER"),
            "sccache_dir": os.environ.get("SCCACHE_DIR"),
            "sccache_uds": os.environ.get("SCCACHE_SERVER_UDS"),
            "cargo_incremental": os.environ.get("CARGO_INCREMENTAL"),
            "dev_strip": os.environ.get("CARGO_PROFILE_DEV_STRIP"),
            "test_strip": os.environ.get("CARGO_PROFILE_TEST_STRIP"),
            "linker": os.environ.get("CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER"),
            "build_jobs": os.environ.get("CARGO_BUILD_JOBS"),
        }}) + "\\n")

sub = args[0] if args else ""
manifest = opt("--manifest-path")
target_dir = pathlib.Path(os.environ.get("CARGO_TARGET_DIR") or (pathlib.Path.cwd() / "target"))

if sub == "tree":
    if os.environ.get("TEST_TREE_LEAK") == "1" and "-e" in args:
        print("nsh-testing v0.11.1")
    else:
        print("areal-nsh-native v0.1.0")
    raise SystemExit(0)

if sub == "metadata":
    if "--no-deps" in args:
        print(json.dumps({{"target_directory": str(target_dir)}}))
        raise SystemExit(0)
    core_ver = os.environ.get("TEST_CORE_VER", "0.11.1")
    base_ver = os.environ.get("TEST_BASE_VER", core_ver)
    packages = [
        {{"name": "nsh-core", "version": core_ver, "source": "registry+https://github.com/rust-lang/crates.io-index"}},
        {{"name": "nsh-base", "version": base_ver, "source": "registry+https://github.com/rust-lang/crates.io-index"}},
    ]
    if "verification/Cargo.toml" in manifest:
        retargeted = pathlib.Path(".nsh") / f"nsh-longbridge-{LONGBRIDGE_REV[:12]}-0.11.1" / "Cargo.toml"
        packages.extend([
            {{"name": "nsh-host-verification", "version": "0.1.0", "source": None}},
            {{"name": "nsh-longbridge", "version": "0.1.0", "source": None, "manifest_path": str(retargeted)}},
        ])
    print(json.dumps({{"packages": packages, "target_directory": str(target_dir)}}))
    raise SystemExit(0)

if sub == "build":
    if "--features" in args and "ui-probe" in args:
        if os.environ.get("TEST_ALLOW_UI_PROBE") == "1":
            raise SystemExit(0)
        print("error: package `areal-nsh-native` does not contain feature `ui-probe`", file=sys.stderr)
        raise SystemExit(101)
    if "--release" in args and "ext/areal-nsh-native/Cargo.toml" in manifest:
        out = target_dir / "release" / "libareal_nsh_native.rlib"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text("stub-rlib\\n", encoding="utf-8")
    elif "verification/Cargo.toml" in manifest:
        out = target_dir / "debug" / "nsh-host-verification"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text("#!/bin/sh\\nexit 0\\n", encoding="utf-8")
        out.chmod(0o755)
    raise SystemExit(0)

raise SystemExit(0)
"""
        _write_executable(self.rustup_bin / "cargo", cargo_stub)
        _write_executable(
            self.rustup_bin / "rustc",
            f"""#!{sys.executable}
import sys
if "--version" in sys.argv:
    print("rustc 1.100.0 (stock-stub)")
raise SystemExit(0)
""",
        )
        _write_executable(
            self.bin_dir / "sccache",
            f"""#!{sys.executable}
import sys
if sys.argv[1:2] == ["--version"]:
    print("sccache 0.10.0-stub")
    raise SystemExit(0)
if "--version" in sys.argv:
    print("rustc 1.100.0 (via-sccache)")
    raise SystemExit(0)
raise SystemExit(0)
""",
        )
        _write_executable(
            self.bin_dir / "nm",
            f"""#!{sys.executable}
import os, sys
if os.environ.get("TEST_NM_LEAK") == "1":
    print("0000000000000000 T _areal_ui_probe_entry")
else:
    print("0000000000000000 T _areal_nsh_native_entry")
""",
        )
        _write_executable(
            self.bin_dir / "node",
            f"""#!{sys.executable}
import json, os, sys
log_path = os.environ.get("TEST_NODE_LOG")
if log_path:
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({{
            "args": sys.argv[1:],
            "target_dir": os.environ.get("CARGO_TARGET_DIR"),
        }}) + "\\n")
""",
        )

        # Stub scripts/local-cargo.py recording --lock-exec invocations
        _write_executable(
            self.repo / "scripts/local-cargo.py",
            f"""#!{sys.executable}
import json, os, subprocess, sys
args = sys.argv[1:]
assert args[:1] == ["--lock-exec"], f"expected --lock-exec, got {{args}}"
rest = args[1:]
if rest[:1] == ["--"]:
    rest = rest[1:]
log_path = os.environ.get("TEST_LOCK_LOG")
if log_path:
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({{
            "cmd": rest,
            "target_dir": os.environ.get("CARGO_TARGET_DIR"),
            "lock_held_in": os.environ.get("_AREAL_BUILD_LOCK_HELD"),
            "rustc_wrapper": os.environ.get("RUSTC_WRAPPER"),
            "sccache_uds": os.environ.get("SCCACHE_SERVER_UDS"),
            "cargo_incremental": os.environ.get("CARGO_INCREMENTAL"),
        }}) + "\\n")
env = dict(os.environ)
env["_AREAL_BUILD_LOCK_HELD"] = "1"
raise SystemExit(subprocess.run(rest, env=env).returncode)
""",
        )

        # Stub clients/nsh/scripts/nsh.sh recording prepare-longbridge / test-native / build
        _write_executable(
            self.nsh_root / "scripts/nsh.sh",
            f"""#!{sys.executable}
import json, os, sys
log_path = os.environ.get("TEST_NSH_SH_LOG")
if log_path:
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({{
            "args": sys.argv[1:],
            "target_dir": os.environ.get("CARGO_TARGET_DIR"),
            "lock_held": os.environ.get("_AREAL_BUILD_LOCK_HELD"),
            "rustc_wrapper": os.environ.get("RUSTC_WRAPPER"),
            "sccache_uds": os.environ.get("SCCACHE_SERVER_UDS"),
            "cargo_incremental": os.environ.get("CARGO_INCREMENTAL"),
        }}) + "\\n")
""",
        )

    def _base_env(self, *, include_huacnlee_first: bool = True, **extra: str) -> dict[str, str]:
        path_parts = [str(self.bin_dir)]
        if include_huacnlee_first and platform.system() == "Darwin":
            path_parts.append(str(self.huacnlee_bin))
        else:
            path_parts.append(str(self.rustup_bin))
        path_parts.extend([str(Path(sys.executable).parent), "/usr/bin", "/bin"])
        env = {
            "HOME": str(self.home),
            "CARGO_HOME": str(self.cargo_home),
            "PATH": ":".join(path_parts),
            "TMPDIR": str(self.tmp),
            "TEST_CARGO_LOG": str(self.cargo_log),
            "TEST_LOCK_LOG": str(self.lock_log),
            "TEST_NSH_SH_LOG": str(self.nsh_sh_log),
            "TEST_NODE_LOG": str(self.node_log),
        }
        env.update(extra)
        return env

    def _read_jsonl(self, path: Path) -> list[dict]:
        if not path.exists():
            return []
        return [
            json.loads(line)
            for line in path.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    def _clear_logs(self) -> None:
        for p in (self.cargo_log, self.lock_log, self.nsh_sh_log, self.node_log):
            if p.exists():
                p.unlink()

    def _run_verify(
        self, *args: str, env_extra: dict[str, str] | None = None
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["bash", str(self.nsh_root / "verification/verify.sh"), *args],
            cwd=self.nsh_root,
            env=self._base_env(**(env_extra or {})),
            capture_output=True,
            text=True,
            timeout=20,
        )

    def test_verify_rust_tests_routes_targets_cache_and_lock_exec(self) -> None:
        expected_ws_target = str(self.cargo_home / "targets")
        expected_nsh_target = str(self.cargo_home / "nsh-target")

        for label, extra in (
            ("unset CARGO_TARGET_DIR", {}),
            ("inherited nsh-target", {"CARGO_TARGET_DIR": expected_nsh_target}),
        ):
            with self.subTest(label):
                self._clear_logs()
                res = self._run_verify("rust-tests", env_extra=extra)
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)

                cargo_calls = self._read_jsonl(self.cargo_log)
                lock_calls = self._read_jsonl(self.lock_log)
                nsh_calls = self._read_jsonl(self.nsh_sh_log)

                # 1) Workspace crate (areal-client-transport) routed to shared targets under --lock-exec
                ws_clippy = [
                    c
                    for c in cargo_calls
                    if c["args"][:1] == ["clippy"] and "areal-client-transport" in c["args"]
                ]
                ws_test = [
                    c
                    for c in cargo_calls
                    if c["args"][:1] == ["test"] and "areal-client-transport" in c["args"]
                ]
                self.assertEqual(len(ws_clippy), 1, cargo_calls)
                self.assertEqual(len(ws_test), 1, cargo_calls)
                for call in (ws_clippy[0], ws_test[0]):
                    self.assertEqual(call["target_dir"], expected_ws_target)
                    self.assertNotEqual(call["target_dir"], expected_nsh_target)
                    self.assertEqual(call["lock_held"], "1")
                    self.assertEqual(call["rustc_wrapper"], str(self.bin_dir / "sccache"))
                    self.assertTrue(call["sccache_uds"])
                    self.assertEqual(call["cargo_incremental"], "0")
                    self.assertEqual(call["dev_strip"], "none")
                    self.assertEqual(call["test_strip"], "none")
                    self.assertEqual(call["build_jobs"], "8")
                    if platform.system() == "Darwin":
                        self.assertEqual(
                            Path(call["exe"]).resolve(), (self.rustup_bin / "cargo").resolve()
                        )

                # 2) ext/areal-nsh-native routed through scripts/nsh.sh test-native (no bare cargo build/test)
                self.assertIn(
                    ["prepare-longbridge"],
                    [c["args"] for c in nsh_calls],
                )
                test_native_calls = [c for c in nsh_calls if c["args"] == ["test-native"]]
                self.assertEqual(len(test_native_calls), 1, nsh_calls)
                self.assertEqual(test_native_calls[0]["target_dir"], expected_nsh_target)
                self.assertIsNone(test_native_calls[0]["lock_held"])

                # 3) verification routed through a SINGLE cargo test --locked --all-targets under --lock-exec
                verif_tests = [
                    c
                    for c in cargo_calls
                    if c["args"][:1] == ["test"] and "verification/Cargo.toml" in c["args"]
                ]
                self.assertEqual(len(verif_tests), 1, cargo_calls)
                self.assertIn("--all-targets", verif_tests[0]["args"])
                self.assertIn("--locked", verif_tests[0]["args"])
                self.assertEqual(verif_tests[0]["target_dir"], expected_nsh_target)
                self.assertEqual(verif_tests[0]["lock_held"], "1")
                self.assertEqual(verif_tests[0]["rustc_wrapper"], str(self.bin_dir / "sccache"))
                self.assertTrue(verif_tests[0]["sccache_uds"])
                self.assertEqual(verif_tests[0]["cargo_incremental"], "0")

                # 4) ZERO redundant `cargo build` calls and ZERO bare `cargo test` for ext/areal-nsh-native
                build_calls = [c for c in cargo_calls if c["args"][:1] == ["build"]]
                self.assertEqual(
                    build_calls, [], f"rust-tests must not run separate cargo build: {build_calls}"
                )
                ext_direct_tests = [
                    c
                    for c in cargo_calls
                    if c["args"][:1] == ["test"] and "ext/areal-nsh-native/Cargo.toml" in c["args"]
                ]
                self.assertEqual(
                    ext_direct_tests,
                    [],
                    f"ext/areal-nsh-native must run via scripts/nsh.sh test-native: {ext_direct_tests}",
                )

                # 5) Exactly 3 --lock-exec calls (clippy uds, test uds, test --all-targets verification)
                self.assertEqual(len(lock_calls), 3, lock_calls)
                self.assertEqual(lock_calls[0]["cmd"][:2], ["cargo", "clippy"])
                self.assertEqual(lock_calls[1]["cmd"][:2], ["cargo", "test"])
                self.assertEqual(lock_calls[2]["cmd"][:3], ["cargo", "test", "--locked"])
                self.assertIn("--all-targets", lock_calls[2]["cmd"])

                # 6) cargo tree -d and cargo metadata ran for BOTH manifests in nsh-target
                tree_manifests = [
                    c["args"][c["args"].index("--manifest-path") + 1]
                    for c in cargo_calls
                    if c["args"][:1] == ["tree"] and "-d" in c["args"]
                ]
                meta_manifests = [
                    c["args"][c["args"].index("--manifest-path") + 1]
                    for c in cargo_calls
                    if c["args"][:1] == ["metadata"]
                ]
                self.assertEqual(
                    tree_manifests,
                    ["ext/areal-nsh-native/Cargo.toml", "verification/Cargo.toml"],
                )
                self.assertEqual(
                    meta_manifests,
                    ["ext/areal-nsh-native/Cargo.toml", "verification/Cargo.toml"],
                )

    def test_verify_rust_preserves_graph_guards_and_release_symbol_ui_probe_checks(self) -> None:
        # 1) Full `verify.sh rust` happy path
        res = self._run_verify("rust")
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        cargo_calls = self._read_jsonl(self.cargo_log)
        lock_calls = self._read_jsonl(self.lock_log)

        release_builds = [
            c
            for c in cargo_calls
            if c["args"][:2] == ["build", "--release"]
            and "ext/areal-nsh-native/Cargo.toml" in c["args"]
            and "--features" not in c["args"]
        ]
        ui_probe_builds = [
            c
            for c in cargo_calls
            if c["args"][:2] == ["build", "--release"] and "ui-probe" in c["args"]
        ]
        self.assertEqual(len(release_builds), 1, cargo_calls)
        self.assertEqual(release_builds[0]["target_dir"], str(self.cargo_home / "nsh-target"))
        self.assertEqual(release_builds[0]["lock_held"], "1")
        self.assertEqual(len(ui_probe_builds), 1, cargo_calls)
        self.assertTrue(
            any(c["cmd"][:3] == ["cargo", "build", "--release"] for c in lock_calls),
            lock_calls,
        )
        self.assertTrue(
            any(
                c["args"][:1] == ["tree"]
                and "-e" in c["args"]
                and "normal,build,features" in c["args"]
                for c in cargo_calls
            ),
            cargo_calls,
        )

        # 2) Graph guard catches inconsistent nsh-base
        self._clear_logs()
        res_bad_base = self._run_verify("rust-tests", env_extra={"TEST_BASE_VER": "0.10.0"})
        self.assertNotEqual(res_bad_base.returncode, 0)
        self.assertIn("inconsistent nsh-base graph", res_bad_base.stderr)

        # 3) Graph guard catches unexpected nsh-core version
        self._clear_logs()
        res_bad_core = self._run_verify("rust-tests", env_extra={"TEST_CORE_VER": "0.10.0"})
        self.assertNotEqual(res_bad_core.returncode, 0)
        self.assertIn("unexpected nsh-core graph", res_bad_core.stderr)

        # 4) Release symbol check catches leaked debug symbol
        self._clear_logs()
        res_nm_leak = self._run_verify("rust", env_extra={"TEST_NM_LEAK": "1"})
        self.assertNotEqual(res_nm_leak.returncode, 0)
        self.assertIn("unexpected debug dependency or symbol", res_nm_leak.stderr)

        # 5) ui-probe rejection guard fails if feature is accepted
        self._clear_logs()
        res_ui_probe = self._run_verify("rust", env_extra={"TEST_ALLOW_UI_PROBE": "1"})
        self.assertNotEqual(res_ui_probe.returncode, 0)
        self.assertIn("unexpected ui-probe feature", res_ui_probe.stderr)

    def test_verify_respects_ci_reentrant_lock_private_target_and_caller_overrides(self) -> None:
        # 1) CI=true with explicit non-nsh-target preserves target & CI sccache env
        ci_target = str(self.tmp / "ci-target")
        res_ci = self._run_verify(
            "rust-tests",
            env_extra={
                "CI": "true",
                "CARGO_TARGET_DIR": ci_target,
                "RUSTC_WRAPPER": "/ci/custom-sccache",
                "CARGO_INCREMENTAL": "1",
            },
        )
        self.assertEqual(res_ci.returncode, 0, res_ci.stdout + res_ci.stderr)
        cargo_calls = self._read_jsonl(self.cargo_log)
        for call in cargo_calls:
            self.assertEqual(call["target_dir"], ci_target)
            self.assertEqual(call["rustc_wrapper"], "/ci/custom-sccache")
            self.assertIsNone(call["sccache_uds"])
            self.assertEqual(call["cargo_incremental"], "1")

        # 2) _AREAL_BUILD_LOCK_HELD=1 skips local-cargo.py --lock-exec
        self._clear_logs()
        res_reentrant = self._run_verify(
            "rust-tests",
            env_extra={"_AREAL_BUILD_LOCK_HELD": "1"},
        )
        self.assertEqual(res_reentrant.returncode, 0, res_reentrant.stdout + res_reentrant.stderr)
        self.assertEqual(self._read_jsonl(self.lock_log), [])

        # 3) Private /tmp CARGO_TARGET_DIR without escape hatch warns & overrides NSH to shared nsh-target
        self._clear_logs()
        private_dir = "/tmp/areal-verify-private-test-target"
        res_priv = self._run_verify("rust-tests", env_extra={"CARGO_TARGET_DIR": private_dir})
        self.assertEqual(res_priv.returncode, 0, res_priv.stdout + res_priv.stderr)
        self.assertIn("overriding private temp CARGO_TARGET_DIR", res_priv.stderr)
        nsh_calls = self._read_jsonl(self.nsh_sh_log)
        test_native = [c for c in nsh_calls if c["args"] == ["test-native"]][0]
        self.assertEqual(test_native["target_dir"], str(self.cargo_home / "nsh-target"))

        # 4) Explicit AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR=1 preserves private target dir
        self._clear_logs()
        res_allow = self._run_verify(
            "rust-tests",
            env_extra={
                "CARGO_TARGET_DIR": private_dir,
                "AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR": "1",
            },
        )
        self.assertEqual(res_allow.returncode, 0, res_allow.stdout + res_allow.stderr)
        nsh_calls = self._read_jsonl(self.nsh_sh_log)
        test_native = [c for c in nsh_calls if c["args"] == ["test-native"]][0]
        self.assertEqual(test_native["target_dir"], private_dir)

        # 5) Explicit caller AREAL_DISABLE_SCCACHE=1 outside with-ci-env.sh disables sccache
        self._clear_logs()
        res_no_sc = self._run_verify("rust-tests", env_extra={"AREAL_DISABLE_SCCACHE": "1"})
        self.assertEqual(res_no_sc.returncode, 0, res_no_sc.stdout + res_no_sc.stderr)
        cargo_calls = self._read_jsonl(self.cargo_log)
        for call in cargo_calls:
            self.assertIsNone(call["rustc_wrapper"])

    def test_verify_host_routes_through_canonical_env_and_lock_exec(self) -> None:
        areal_bin_dir = self.tmp / "areal-bin"
        areal_bin_dir.mkdir()
        res = self._run_verify(
            "host",
            env_extra={"AREAL_TEST_BIN_DIR": str(areal_bin_dir)},
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        lock_calls = self._read_jsonl(self.lock_log)
        self.assertEqual(len(lock_calls), 1, lock_calls)
        self.assertEqual(
            lock_calls[0]["cmd"],
            ["cargo", "build", "--locked", "--manifest-path", "verification/Cargo.toml"],
        )
        self.assertEqual(lock_calls[0]["target_dir"], str(self.cargo_home / "nsh-target"))
        self.assertEqual(lock_calls[0]["rustc_wrapper"], str(self.bin_dir / "sccache"))
        self.assertTrue(lock_calls[0]["sccache_uds"])
        self.assertEqual(lock_calls[0]["cargo_incremental"], "0")
        node_calls = self._read_jsonl(self.node_log)
        self.assertEqual(len(node_calls), 1, node_calls)
        self.assertEqual(node_calls[0]["args"][0], "verification/local-host-e2e.mjs")

    def test_check_nsh_macos_local_uses_shared_nsh_target_and_honors_overrides(self) -> None:
        # Build a valid tar.gz archive containing executable nsh/bin/nsh
        archive_src = self.tmp / "archive-src"
        nsh_bin_in_archive = _write_executable(
            archive_src / "nsh/bin/nsh",
            "#!/bin/sh\necho 'nsh 0.11.1 (test-local)'\n",
        )
        self.assertTrue(nsh_bin_in_archive.is_file())
        archive_path = self.tmp / "nsh-macos-arm64.tar.gz"
        with tarfile.open(archive_path, "w:gz") as tf:
            tf.add(archive_src / "nsh", arcname="nsh")

        # Stub shasum so check-nsh-macos.sh --local passes checksum without real 50MB tarball
        _write_executable(self.bin_dir / "shasum", "#!/bin/sh\nexit 0\n")
        _write_executable(self.bin_dir / "npm", "#!/bin/sh\nexit 0\n")
        _write_executable(self.bin_dir / "rustup", "#!/bin/sh\nexit 0\n")
        _write_executable(self.bin_dir / "git", "#!/bin/sh\nexit 0\n")
        _write_executable(self.nsh_root / "node_modules/.bin/tsc", "#!/bin/sh\nexit 0\n")
        _write_executable(self.repo / "scripts/sync-nsh-types.py", "#!/usr/bin/env python3\n")

        check_log = self.tmp / "check-nsh-macos.jsonl"
        step_recorder = f"""#!/usr/bin/env bash
"{sys.executable}" - "$0" "$@" <<'PY'
import json, os, sys
with open(os.environ["TEST_CHECK_LOG"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "script": sys.argv[1],
        "args": sys.argv[2:],
        "target_dir": os.environ.get("CARGO_TARGET_DIR"),
    }}) + "\\n")
PY
"""
        _write_executable(self.nsh_root / "scripts/smoke.sh", step_recorder)
        _write_executable(self.nsh_root / "scripts/nsh.sh", step_recorder)
        _write_executable(self.nsh_root / "verification/verify.sh", step_recorder)

        def run_check_local(**extra: str) -> list[dict]:
            if check_log.exists():
                check_log.unlink()
            env = {
                "HOME": str(self.home),
                "CARGO_HOME": str(self.cargo_home),
                "PATH": f"{self.bin_dir}:{Path(sys.executable).parent}:/usr/bin:/bin",
                "TMPDIR": str(self.tmp),
                "NSH_ARCHIVE": str(archive_path),
                "TEST_CHECK_LOG": str(check_log),
            }
            env.update(extra)
            res = subprocess.run(
                ["bash", str(self.repo / "scripts/check-nsh-macos.sh"), "--local"],
                cwd=self.repo,
                env=env,
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
            return self._read_jsonl(check_log)

        # 1) Default --local with CARGO_HOME set -> uses shared $CARGO_HOME/nsh-target (NOT $PWD/target)
        expected_shared = str(self.cargo_home / "nsh-target")
        private_pwd_target = str(self.nsh_root / "target")
        records = run_check_local()
        self.assertGreaterEqual(len(records), 4, records)
        for rec in records:
            self.assertEqual(rec["target_dir"], expected_shared, rec)
            self.assertNotEqual(rec["target_dir"], private_pwd_target, rec)

        # 2) Explicit caller CARGO_TARGET_DIR is honored
        explicit_target = str(self.tmp / "explicit-target")
        records_explicit = run_check_local(CARGO_TARGET_DIR=explicit_target)
        for rec in records_explicit:
            self.assertEqual(rec["target_dir"], explicit_target, rec)

        # 3) CI=true with unset CARGO_TARGET_DIR preserves $PWD/target
        records_ci = run_check_local(CI="true")
        for rec in records_ci:
            self.assertEqual(rec["target_dir"], private_pwd_target, rec)


if __name__ == "__main__":
    unittest.main()
