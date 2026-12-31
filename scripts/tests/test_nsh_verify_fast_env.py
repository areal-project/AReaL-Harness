"""Deterministic unit tests for Item 245 fast NSH verify.sh & check-nsh-macos.sh env."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
VERIFY_SH = ROOT / "clients/nsh/verification/verify.sh"
CHECK_NSH_MACOS_SH = ROOT / "scripts/check-nsh-macos.sh"
NSH_SH = ROOT / "clients/nsh/scripts/nsh.sh"
NSH_TEST_CACHE_PY = ROOT / "clients/nsh/scripts/nsh_test_cache.py"
LOCAL_CARGO_PY = ROOT / "scripts/local-cargo.py"

LONGBRIDGE_REV = "dd2ea6f530912af43a46eae66582a07fb851571e"
PINNED_LONGBRIDGE_SOURCE_SHA256 = "642f2f43b81c100d0d9949074184ca7876ca0664e498720c1ac7a5969d61ab4d"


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
            "allow_private_target_dir": os.environ.get("AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR"),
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
        # 1) CI=true with explicit non-nsh-target preserves target, propagates private-target
        #    permission to NSH children, and preserves CI sccache env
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
        nsh_calls_ci = self._read_jsonl(self.nsh_sh_log)
        test_native_ci = [c for c in nsh_calls_ci if c["args"] == ["test-native"]][0]
        self.assertEqual(test_native_ci["target_dir"], ci_target)
        self.assertEqual(test_native_ci["allow_private_target_dir"], "1")

        # 2) Stale/unverified _AREAL_BUILD_LOCK_HELD=1 still delegates to local-cargo.py --lock-exec
        self._clear_logs()
        res_stale_marker = self._run_verify(
            "rust-tests",
            env_extra={"_AREAL_BUILD_LOCK_HELD": "1"},
        )
        self.assertEqual(
            res_stale_marker.returncode, 0, res_stale_marker.stdout + res_stale_marker.stderr
        )
        stale_lock_calls = self._read_jsonl(self.lock_log)
        self.assertEqual(len(stale_lock_calls), 3, stale_lock_calls)
        self.assertTrue(all(c["lock_held_in"] == "1" for c in stale_lock_calls), stale_lock_calls)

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

    def _wait_for_path(self, path: Path, timeout_s: float = 5.0) -> None:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if path.exists():
                return
            time.sleep(0.02)
        self.fail(f"timed out waiting for {path}")

    def _wait_for_file_contains(self, path: Path, needle: str, timeout_s: float = 5.0) -> str:
        deadline = time.monotonic() + timeout_s
        last_text = ""
        while time.monotonic() < deadline:
            if path.exists():
                last_text = path.read_text(encoding="utf-8", errors="replace")
                if needle in last_text:
                    return last_text
            time.sleep(0.02)
        self.fail(f"timed out waiting for {needle!r} in {path}; got:\n{last_text}")

    def test_verify_real_local_cargo_rejects_stale_lock_marker_and_allows_verified_reentry(
        self,
    ) -> None:
        shutil.copy2(LOCAL_CARGO_PY, self.repo / "scripts/local-cargo.py")
        (self.repo / "scripts/local-cargo.py").chmod(0o755)
        lock_prefix = str(self.tmp / "verify-real-lock")
        lock_env_common = {
            "AREAL_BUILD_LOCK_PREFIX": lock_prefix,
            "AREAL_BUILD_SLOTS": "1",
            "AREAL_BUILD_LOCK_GRACE_SECS": "0.5",
        }

        # 1) Unverified stale _AREAL_BUILD_LOCK_HELD=1 must NOT bypass real local-cargo.py:
        #    while an unrelated holder occupies the only slot, verify.sh must reject the stale
        #    marker and wait for the build slot before completing.
        holder_ready = self.tmp / "holder-ready"
        holder = subprocess.Popen(
            [
                sys.executable,
                str(self.repo / "scripts/local-cargo.py"),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                f"from pathlib import Path; import time; Path({str(holder_ready)!r}).write_text('held'); time.sleep(10)",
            ],
            cwd=self.nsh_root,
            env=self._base_env(**lock_env_common),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(lambda: holder.kill() if holder.poll() is None else None)
        self._wait_for_path(holder_ready)

        stale_stderr_file = self.tmp / "verify-stale-lock.stderr"
        self._clear_logs()
        with stale_stderr_file.open("w", encoding="utf-8") as stderr_fh:
            verify_proc = subprocess.Popen(
                ["bash", str(self.nsh_root / "verification/verify.sh"), "rust-tests"],
                cwd=self.nsh_root,
                env=self._base_env(_AREAL_BUILD_LOCK_HELD="1", **lock_env_common),
                stdout=subprocess.PIPE,
                stderr=stderr_fh,
                text=True,
            )
        self.addCleanup(lambda: verify_proc.kill() if verify_proc.poll() is None else None)

        self._wait_for_file_contains(stale_stderr_file, "waiting for build slot")
        self.assertIsNone(
            verify_proc.poll(),
            "verify.sh with unverified _AREAL_BUILD_LOCK_HELD=1 must wait while slot 0 is held",
        )
        holder.terminate()
        holder.wait(timeout=5)

        stdout_stale, _ = verify_proc.communicate(timeout=20)
        stderr_stale = stale_stderr_file.read_text(encoding="utf-8")
        self.assertEqual(verify_proc.returncode, 0, stdout_stale + stderr_stale)
        self.assertIn("ignoring unverified re-entrant lock token", stderr_stale)
        self.assertIn("waiting for build slot", stderr_stale)
        stale_cargo_calls = self._read_jsonl(self.cargo_log)
        self.assertTrue(
            any(c["args"][:1] == ["clippy"] for c in stale_cargo_calls), stale_cargo_calls
        )
        self.assertTrue(
            any(
                "verification/Cargo.toml" in c["args"] and c["args"][:1] == ["test"]
                for c in stale_cargo_calls
            ),
            stale_cargo_calls,
        )

        # 2) Live verified reentrant parent holding the only slot (AREAL_BUILD_SLOTS=1)
        #    reuses the parent slot without deadlocking or waiting.
        self._clear_logs()
        res_reentrant = subprocess.run(
            [
                sys.executable,
                str(self.repo / "scripts/local-cargo.py"),
                "--lock-exec",
                "--",
                "bash",
                str(self.nsh_root / "verification/verify.sh"),
                "rust-tests",
            ],
            cwd=self.nsh_root,
            env=self._base_env(**lock_env_common),
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(res_reentrant.returncode, 0, res_reentrant.stdout + res_reentrant.stderr)
        self.assertIn("reusing parent build slot", res_reentrant.stderr)
        self.assertNotIn("ignoring unverified re-entrant lock token", res_reentrant.stderr)
        self.assertNotIn("waiting for build slot", res_reentrant.stderr)
        reentrant_cargo_calls = self._read_jsonl(self.cargo_log)
        self.assertTrue(
            any(c["args"][:1] == ["clippy"] for c in reentrant_cargo_calls), reentrant_cargo_calls
        )
        self.assertTrue(
            any(
                "verification/Cargo.toml" in c["args"] and c["args"][:1] == ["test"]
                for c in reentrant_cargo_calls
            ),
            reentrant_cargo_calls,
        )

    def _seed_prepared_longbridge(self) -> None:
        dest = self.nsh_root / ".nsh" / f"nsh-longbridge-{LONGBRIDGE_REV[:12]}-0.11.1"
        (dest / "src").mkdir(parents=True, exist_ok=True)
        cargo_toml = dest / "Cargo.toml"
        lib_rs = dest / "src/lib.rs"
        cargo_toml.write_text(
            '[package]\nname = "nsh-longbridge"\nversion = "0.1.0"\n', encoding="utf-8"
        )
        lib_rs.write_text("pub fn stub() {}\n", encoding="utf-8")
        h = hashlib.sha256()
        for rel, p in (("Cargo.toml", cargo_toml), ("src/lib.rs", lib_rs)):
            data = p.read_bytes()
            h.update(f"{rel}\0{len(data)}\0".encode("utf-8"))
            h.update(data)
        (dest / ".nsh-longbridge-stamp.json").write_text(
            json.dumps(
                {
                    "commit": LONGBRIDGE_REV,
                    "version": "0.11.1",
                    "source_sha256": PINNED_LONGBRIDGE_SOURCE_SHA256,
                    "prepared_sha256": h.hexdigest(),
                }
            )
            + "\n",
            encoding="utf-8",
        )

    def test_verify_real_nsh_sh_preserves_ci_temp_target_dir_and_redirects_non_ci_private_tmp(
        self,
    ) -> None:
        shutil.copy2(NSH_SH, self.nsh_root / "scripts/nsh.sh")
        (self.nsh_root / "scripts/nsh.sh").chmod(0o755)
        self._seed_prepared_longbridge()

        macos_src = self.tmp / "nsh-platform-macos-src"
        macos_src.mkdir(parents=True, exist_ok=True)
        _write_executable(
            self.nsh_root / "scripts/nsh_patch.py",
            f"#!{sys.executable}\nprint({str(macos_src)!r})\n",
        )

        nsh_cargo_log = self.tmp / "nsh-cargo.jsonl"
        _write_executable(
            self.nsh_root / "scripts/nsh-cargo",
            f"""#!{sys.executable}
import json, os, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import nsh_test_cache
nsh_test_cache.enforce_shared_target_dir(os.environ)
with open(os.environ["TEST_NSH_CARGO_LOG"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "args": sys.argv[1:],
        "target_dir": os.environ.get("CARGO_TARGET_DIR"),
        "allow_private_target_dir": os.environ.get("AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR"),
    }}) + "\\n")
""",
        )

        expected_shared = str(self.cargo_home / "nsh-target")
        ci_target = "/tmp/areal-ci-target-verify-test"

        # 1) Under CI with an explicit /tmp CARGO_TARGET_DIR, REAL nsh.sh test-native (and
        #    nsh_test_cache.enforce_shared_target_dir) must keep /tmp/ci-target without overriding
        #    back to $CARGO_HOME/nsh-target.
        for label, ci_env in (
            ("CI=true", {"CI": "true"}),
            ("CI=1", {"CI": "1"}),
            ("GITHUB_ACTIONS=true", {"GITHUB_ACTIONS": "true"}),
        ):
            with self.subTest(label):
                self._clear_logs()
                if nsh_cargo_log.exists():
                    nsh_cargo_log.unlink()
                res = self._run_verify(
                    "rust-tests",
                    env_extra={
                        **ci_env,
                        "CARGO_TARGET_DIR": ci_target,
                        "TEST_NSH_CARGO_LOG": str(nsh_cargo_log),
                    },
                )
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertNotIn("overriding private temp CARGO_TARGET_DIR", res.stderr)
                for call in self._read_jsonl(self.cargo_log):
                    self.assertEqual(call["target_dir"], ci_target, call)
                if platform.system() == "Darwin":
                    nsh_cargo_calls = self._read_jsonl(nsh_cargo_log)
                    self.assertEqual(len(nsh_cargo_calls), 1, nsh_cargo_calls)
                    self.assertIn("ext/areal-nsh-native/Cargo.toml", nsh_cargo_calls[0]["args"])
                    self.assertEqual(nsh_cargo_calls[0]["target_dir"], ci_target)
                    self.assertEqual(nsh_cargo_calls[0]["allow_private_target_dir"], "1")

        # 2) Non-CI private /tmp CARGO_TARGET_DIR still redirects to shared $CARGO_HOME/nsh-target
        #    through both verify.sh and real nsh.sh.
        self._clear_logs()
        if nsh_cargo_log.exists():
            nsh_cargo_log.unlink()
        private_target = "/tmp/areal-non-ci-private-target-test"
        res_non_ci = self._run_verify(
            "rust-tests",
            env_extra={
                "CARGO_TARGET_DIR": private_target,
                "TEST_NSH_CARGO_LOG": str(nsh_cargo_log),
            },
        )
        self.assertEqual(res_non_ci.returncode, 0, res_non_ci.stdout + res_non_ci.stderr)
        self.assertIn(
            "[verify.sh] WARN: overriding private temp CARGO_TARGET_DIR", res_non_ci.stderr
        )
        if platform.system() == "Darwin":
            nsh_cargo_calls = self._read_jsonl(nsh_cargo_log)
            self.assertEqual(len(nsh_cargo_calls), 1, nsh_cargo_calls)
            self.assertEqual(nsh_cargo_calls[0]["target_dir"], expected_shared)
            self.assertIsNone(nsh_cargo_calls[0]["allow_private_target_dir"])

            # Direct non-CI invocation of real nsh.sh test-native with private /tmp also redirects
            # (proving the Darwin target-selection guard in real nsh.sh is active in this harness).
            nsh_cargo_log.unlink()
            res_direct_nsh = subprocess.run(
                ["bash", str(self.nsh_root / "scripts/nsh.sh"), "test-native"],
                cwd=self.nsh_root,
                env=self._base_env(
                    CARGO_TARGET_DIR=private_target,
                    TEST_NSH_CARGO_LOG=str(nsh_cargo_log),
                ),
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(
                res_direct_nsh.returncode, 0, res_direct_nsh.stdout + res_direct_nsh.stderr
            )
            self.assertIn(
                "[nsh.sh] WARN: overriding private temp CARGO_TARGET_DIR",
                res_direct_nsh.stderr,
            )
            direct_calls = self._read_jsonl(nsh_cargo_log)
            self.assertEqual(len(direct_calls), 1, direct_calls)
            self.assertEqual(direct_calls[0]["target_dir"], expected_shared)

    def test_check_nsh_macos_and_verify_graph_real_nsh_sh_ci_temp_target_dir(self) -> None:
        shutil.copy2(NSH_SH, self.nsh_root / "scripts/nsh.sh")
        (self.nsh_root / "scripts/nsh.sh").chmod(0o755)
        self._seed_prepared_longbridge()

        macos_src = self.tmp / "nsh-platform-macos-src"
        macos_src.mkdir(parents=True, exist_ok=True)
        _write_executable(
            self.nsh_root / "scripts/nsh_patch.py",
            f"#!{sys.executable}\nprint({str(macos_src)!r})\n",
        )

        nsh_cargo_log = self.tmp / "check-macos-nsh-cargo.jsonl"
        nsh_cli_log = self.tmp / "check-macos-nsh-cli.jsonl"
        smoke_log = self.tmp / "check-macos-smoke.jsonl"

        _write_executable(
            self.nsh_root / "scripts/nsh-cargo",
            f"""#!{sys.executable}
import json, os, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import nsh_test_cache
nsh_test_cache.enforce_shared_target_dir(os.environ)
with open(os.environ["TEST_NSH_CARGO_LOG"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "args": sys.argv[1:],
        "target_dir": os.environ.get("CARGO_TARGET_DIR"),
        "allow_private_target_dir": os.environ.get("AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR"),
    }}) + "\\n")
if sys.argv[1:2] == ["metadata"]:
    print(json.dumps({{
        "packages": [
            {{
                "name": "nsh-core",
                "version": "0.11.1",
                "source": "registry+https://github.com/rust-lang/crates.io-index",
            }},
            {{
                "name": "nsh-platform-macos",
                "version": "0.11.1",
                "source": None,
                "manifest_path": str(Path(os.environ["NSH_MACOS_SOURCE"]) / "Cargo.toml"),
            }},
        ]
    }}))
""",
        )

        _write_executable(
            self.bin_dir / "nsh",
            f"""#!{sys.executable}
import json, os, sys
if sys.argv[1:] == ["--version"]:
    print("nsh 0.11.1 (test-ci)")
    raise SystemExit(0)
with open(os.environ["TEST_NSH_CLI_LOG"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "args": sys.argv[1:],
        "target_dir": os.environ.get("CARGO_TARGET_DIR"),
        "allow_private_target_dir": os.environ.get("AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR"),
    }}) + "\\n")
""",
        )
        _write_executable(
            self.nsh_root / "scripts/smoke.sh",
            f"""#!/usr/bin/env bash
"{sys.executable}" - "$@" <<'PY'
import json, os, sys
with open(os.environ["TEST_SMOKE_LOG"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "args": sys.argv[1:],
        "target_dir": os.environ.get("CARGO_TARGET_DIR"),
        "allow_private_target_dir": os.environ.get("AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR"),
    }}) + "\\n")
PY
""",
        )
        _write_executable(self.bin_dir / "npm", "#!/bin/sh\nexit 0\n")
        _write_executable(
            self.bin_dir / "rustup",
            f"""#!{sys.executable}
import sys
if sys.argv[1:3] == ["which", "cargo"]:
    print({str(self.rustup_bin / "cargo")!r})
""",
        )
        _write_executable(self.bin_dir / "git", "#!/bin/sh\nexit 0\n")
        _write_executable(self.nsh_root / "node_modules/.bin/tsc", "#!/bin/sh\nexit 0\n")
        _write_executable(self.repo / "scripts/sync-nsh-types.py", "#!/usr/bin/env python3\n")

        def clear_extra_logs() -> None:
            self._clear_logs()
            for p in (nsh_cargo_log, nsh_cli_log, smoke_log):
                if p.exists():
                    p.unlink()

        extra_log_env = {
            "TEST_NSH_CARGO_LOG": str(nsh_cargo_log),
            "TEST_NSH_CLI_LOG": str(nsh_cli_log),
            "TEST_SMOKE_LOG": str(smoke_log),
        }
        expected_shared = str(self.cargo_home / "nsh-target")
        ci_target = "/tmp/areal-ci-check-nsh-macos-target"

        # 1) Under CI with explicit /tmp CARGO_TARGET_DIR, REAL scripts/check-nsh-macos.sh ->
        #    REAL scripts/nsh.sh (build, build-macos-backend, verify-graph, test-native) keeps
        #    ci_target uniformly without splitting across $CARGO_HOME/nsh-target.
        for label, ci_env in (
            ("CI=true", {"CI": "true"}),
            ("CI=1", {"CI": "1"}),
            ("GITHUB_ACTIONS=true", {"GITHUB_ACTIONS": "true"}),
        ):
            with self.subTest(f"check-nsh-macos {label}"):
                clear_extra_logs()
                res = subprocess.run(
                    ["bash", str(self.repo / "scripts/check-nsh-macos.sh")],
                    cwd=self.repo,
                    env=self._base_env(**ci_env, CARGO_TARGET_DIR=ci_target, **extra_log_env),
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertNotIn("overriding private temp CARGO_TARGET_DIR", res.stderr)

                cli_calls = self._read_jsonl(nsh_cli_log)
                self.assertEqual(len(cli_calls), 1, cli_calls)
                self.assertEqual(cli_calls[0]["args"][:1], ["build"])
                self.assertEqual(cli_calls[0]["target_dir"], ci_target)
                self.assertEqual(cli_calls[0]["allow_private_target_dir"], "1")

                smoke_calls = self._read_jsonl(smoke_log)
                self.assertEqual(len(smoke_calls), 1, smoke_calls)
                self.assertEqual(smoke_calls[0]["target_dir"], ci_target)
                self.assertEqual(smoke_calls[0]["allow_private_target_dir"], "1")

                for call in self._read_jsonl(self.cargo_log):
                    self.assertEqual(call["target_dir"], ci_target, call)

                if platform.system() == "Darwin":
                    nsh_cargo_calls = self._read_jsonl(nsh_cargo_log)
                    self.assertEqual(len(nsh_cargo_calls), 4, nsh_cargo_calls)
                    self.assertEqual(nsh_cargo_calls[0]["args"][:1], ["build"])
                    self.assertEqual(nsh_cargo_calls[1]["args"][:1], ["metadata"])
                    self.assertEqual(nsh_cargo_calls[2]["args"][:1], ["metadata"])
                    self.assertEqual(nsh_cargo_calls[3]["args"][:1], ["test"])
                    for call in nsh_cargo_calls:
                        self.assertEqual(call["target_dir"], ci_target, call)
                        self.assertEqual(call["allow_private_target_dir"], "1", call)

            with self.subTest(f"verify-graph direct {label}"):
                clear_extra_logs()
                res_vg = self._run_verify(
                    "verify-graph",
                    env_extra={**ci_env, "CARGO_TARGET_DIR": ci_target, **extra_log_env},
                )
                self.assertEqual(res_vg.returncode, 0, res_vg.stdout + res_vg.stderr)
                self.assertNotIn("overriding private temp CARGO_TARGET_DIR", res_vg.stderr)
                if platform.system() == "Darwin":
                    vg_calls = self._read_jsonl(nsh_cargo_log)
                    self.assertEqual(len(vg_calls), 2, vg_calls)
                    for call in vg_calls:
                        self.assertEqual(call["args"][:1], ["metadata"])
                        self.assertEqual(call["target_dir"], ci_target, call)
                        self.assertEqual(call["allow_private_target_dir"], "1", call)

        # 2) Non-CI private /tmp CARGO_TARGET_DIR must STILL redirect to $CARGO_HOME/nsh-target
        #    through both scripts/check-nsh-macos.sh and verification/verify.sh verify-graph.
        private_target = "/tmp/areal-non-ci-check-nsh-macos-target"
        clear_extra_logs()
        res_non_ci = subprocess.run(
            ["bash", str(self.repo / "scripts/check-nsh-macos.sh")],
            cwd=self.repo,
            env=self._base_env(CARGO_TARGET_DIR=private_target, **extra_log_env),
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(res_non_ci.returncode, 0, res_non_ci.stdout + res_non_ci.stderr)
        if platform.system() == "Darwin":
            self.assertIn(
                "[nsh.sh] WARN: overriding private temp CARGO_TARGET_DIR", res_non_ci.stderr
            )
            cli_calls = self._read_jsonl(nsh_cli_log)
            self.assertEqual(len(cli_calls), 1, cli_calls)
            self.assertEqual(cli_calls[0]["target_dir"], expected_shared)
            self.assertIsNone(cli_calls[0]["allow_private_target_dir"])

            nsh_cargo_calls = self._read_jsonl(nsh_cargo_log)
            self.assertEqual(len(nsh_cargo_calls), 4, nsh_cargo_calls)
            for call in nsh_cargo_calls:
                self.assertEqual(call["target_dir"], expected_shared, call)
                self.assertIsNone(call["allow_private_target_dir"], call)

        clear_extra_logs()
        res_vg_non_ci = self._run_verify(
            "verify-graph",
            env_extra={"CARGO_TARGET_DIR": private_target, **extra_log_env},
        )
        self.assertEqual(res_vg_non_ci.returncode, 0, res_vg_non_ci.stdout + res_vg_non_ci.stderr)
        if platform.system() == "Darwin":
            self.assertIn(
                "[nsh.sh] WARN: overriding private temp CARGO_TARGET_DIR", res_vg_non_ci.stderr
            )
            vg_calls = self._read_jsonl(nsh_cargo_log)
            self.assertEqual(len(vg_calls), 2, vg_calls)
            for call in vg_calls:
                self.assertEqual(call["target_dir"], expected_shared, call)
                self.assertIsNone(call["allow_private_target_dir"], call)


if __name__ == "__main__":
    unittest.main()
