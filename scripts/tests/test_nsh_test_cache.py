"""Cross-worktree NSH native test binary cache and /tmp CARGO_TARGET_DIR guard tests."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = ROOT / "clients/nsh/scripts"


def _write_executable(path: Path, content: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    path.chmod(0o755)
    return path


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _create_worktree_fixture(
    worktree_root: Path,
    *,
    platform_source: Path,
    fake_bin: Path,
    package: str = "nsh-app-areal-nsh-native-e9ecc04b-describe",
) -> dict[str, Path]:
    """Create a realistic minimal worktree layout matching clients/nsh + repo path deps."""
    nsh_root = worktree_root / "clients/nsh"
    scripts = nsh_root / "scripts"
    scripts.mkdir(parents=True, exist_ok=True)
    for name in ("nsh.sh", "nsh-cargo", "nsh_patch.py", "nsh_test_cache.py"):
        src = SCRIPTS_DIR / name
        if src.exists():
            shutil.copy2(src, scripts / name)
            if name in ("nsh.sh", "nsh-cargo"):
                (scripts / name).chmod(0o755)

    # Repo-level local Cargo files & path dependencies of areal-nsh-native
    (worktree_root / "Cargo.toml").write_text(
        '[workspace]\nmembers = ["core/protocol"]\n', encoding="utf-8"
    )
    (worktree_root / "Cargo.lock").write_text("# root lock\nversion = 4\n", encoding="utf-8")
    (worktree_root / "rust-toolchain.toml").write_text(
        '[toolchain]\nchannel = "1.100.0"\n', encoding="utf-8"
    )
    (worktree_root / "core/protocol/src").mkdir(parents=True, exist_ok=True)
    (worktree_root / "core/protocol/Cargo.toml").write_text(
        '[package]\nname = "areal-protocol"\nversion = "0.1.0"\n', encoding="utf-8"
    )
    (worktree_root / "core/protocol/src/lib.rs").write_text(
        "pub fn proto() -> u32 { 1 }\n", encoding="utf-8"
    )
    (worktree_root / "core/host-protocol/generated").mkdir(parents=True, exist_ok=True)
    (worktree_root / "core/host-protocol/Cargo.toml").write_text(
        '[package]\nname = "areal-host-protocol"\nversion = "0.1.0"\n', encoding="utf-8"
    )
    (worktree_root / "core/host-protocol/generated/host_protocol.rs").write_text(
        "pub const VER: u32 = 1;\n", encoding="utf-8"
    )
    (worktree_root / "clients/client-core/src").mkdir(parents=True, exist_ok=True)
    (worktree_root / "clients/client-core/Cargo.toml").write_text(
        '[package]\nname = "areal-client-core"\nversion = "0.1.0"\n', encoding="utf-8"
    )
    (worktree_root / "clients/client-core/src/lib.rs").write_text(
        "pub fn core() {}\n", encoding="utf-8"
    )
    (worktree_root / "clients/client-transport/src").mkdir(parents=True, exist_ok=True)
    (worktree_root / "clients/client-transport/Cargo.toml").write_text(
        '[package]\nname = "areal-client-transport"\nversion = "0.1.0"\n', encoding="utf-8"
    )
    (worktree_root / "clients/client-transport/src/lib.rs").write_text(
        "pub fn tx() {}\n", encoding="utf-8"
    )

    # NSH native extension + mode-a + patches + metadata
    ext = nsh_root / "ext/areal-nsh-native"
    (ext / "src").mkdir(parents=True, exist_ok=True)
    (ext / "mode-a/src").mkdir(parents=True, exist_ok=True)
    (ext / "Cargo.toml").write_text(
        '[package]\nname = "areal-nsh-native"\nversion = "0.1.0"\n', encoding="utf-8"
    )
    (ext / "Cargo.lock").write_text("# ext lock\nversion = 4\n", encoding="utf-8")
    (ext / "src/lib.rs").write_text(
        'pub fn native_hello() -> &\'static str { "v1" }\n', encoding="utf-8"
    )
    (ext / "mode-a/Cargo.toml").write_text(
        '[package]\nname = "areal-mode-a"\nversion = "0.1.0"\n', encoding="utf-8"
    )
    (ext / "mode-a/src/lib.rs").write_text("pub fn mode_a() -> u32 { 1 }\n", encoding="utf-8")
    patches = nsh_root / "patches"
    patches.mkdir(parents=True, exist_ok=True)
    (patches / "nsh-platform-macos-0.11.1.patch").write_text(
        "--- a/src/lib.rs\n+++ b/src/lib.rs\n", encoding="utf-8"
    )
    (nsh_root / "rust-toolchain.toml").write_text(
        '[toolchain]\nchannel = "1.100.0"\n', encoding="utf-8"
    )
    (nsh_root / "nsh.lock").write_text('{"version": 2, "packages": []}\n', encoding="utf-8")

    # Generated .nsh/rust workspace containing unique worktree paths (exactly like nsh CLI generates)
    ws = nsh_root / ".nsh/rust"
    (ws / "app-crates/areal-nsh-native").mkdir(parents=True, exist_ok=True)
    (ws / "hack").mkdir(parents=True, exist_ok=True)
    (ws / "describe").mkdir(parents=True, exist_ok=True)
    (ws / "test").mkdir(parents=True, exist_ok=True)
    (ws / "macos-host").mkdir(parents=True, exist_ok=True)

    (ws / "Cargo.toml").write_text(
        textwrap.dedent(
            f"""\
            [workspace]
            resolver = "3"
            members = ["hack", "describe", "test", "macos-host"]
            [patch.crates-io]
            areal-mode-a = {{ path = "{platform_source / "mode-a"}" }}
            """
        ),
        encoding="utf-8",
    )
    (ws / "Cargo.lock").write_text(
        '# generated lock\nversion = 4\n[[package]]\nname = "areal-nsh-native"\nversion = "0.1.0"\n',
        encoding="utf-8",
    )
    (ws / "app-crates/areal-nsh-native/Cargo.toml").write_text(
        textwrap.dedent(
            f"""\
            # Generated by nsh from {ext / "Cargo.toml"}: do not edit.
            [package]
            name = "areal-nsh-native"
            version = "0.1.0"
            edition = "2024"
            [lib]
            name = "areal_nsh_native"
            path = "{ext / "src/lib.rs"}"
            [dependencies]
            "areal-client-core" = {{ path = "{worktree_root / "clients/client-core"}" }}
            "areal-client-transport" = {{ path = "{worktree_root / "clients/client-transport"}" }}
            "areal-mode-a" = {{ path = "{ext / "mode-a"}" }}
            "areal-protocol" = {{ path = "{worktree_root / "core/protocol"}" }}
            """
        ),
        encoding="utf-8",
    )
    (ws / "hack/Cargo.toml").write_text(
        '[package]\nname = "nsh-app-areal-nsh-native-e9ecc04b-hack"\nversion = "0.0.0"\n',
        encoding="utf-8",
    )
    (ws / "hack/lib.rs").write_text("", encoding="utf-8")

    for member, suffix in (
        ("describe", "describe"),
        ("test", "test"),
        ("macos-host", "macos-host"),
    ):
        pkg_name = f"nsh-app-areal-nsh-native-e9ecc04b-{suffix}"
        (ws / member / "Cargo.toml").write_text(
            textwrap.dedent(
                f"""\
                [package]
                name = "{pkg_name}"
                version = "0.0.0"
                edition = "2024"
                [dependencies]
                app_areal_nsh_native = {{ package = "areal-nsh-native", path = "{ws / "app-crates/areal-nsh-native"}" }}
                workspace-hack = {{ package = "nsh-app-areal-nsh-native-e9ecc04b-hack", path = "../hack" }}
                """
            ),
            encoding="utf-8",
        )
        (ws / member / "main.rs").write_text(
            f"fn main() {{ println!({suffix!r}); }}\n", encoding="utf-8"
        )

    # Copy local-cargo.py + desktop-schemas.py into fixture so lock behavior is testable
    (worktree_root / "scripts").mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / "scripts/local-cargo.py", worktree_root / "scripts/local-cargo.py")
    shutil.copy2(ROOT / "scripts/desktop-schemas.py", worktree_root / "scripts/desktop-schemas.py")

    return {
        "worktree": worktree_root,
        "nsh_root": nsh_root,
        "nsh_cargo": scripts / "nsh-cargo",
        "nsh_sh": scripts / "nsh.sh",
        "manifest": ws / "Cargo.toml",
        "ext": ext,
        "patches": patches,
        "ws": ws,
    }


class NshTestBinaryCacheTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="areal-nsh-test-cache-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()
        self.home = self.tmp / "home"
        self.cargo_home = self.home / ".cargo"
        self.shared_target = self.cargo_home / "nsh-target"
        self.cache_dir = self.tmp / "test-cache"
        self.lock_prefix = str(self.tmp / "build.lock")
        self.cargo_log = self.tmp / "cargo-calls.jsonl"
        self.rustc_log = self.tmp / "rustc-calls.log"

        self.platform_source = self.tmp / "platform-macos"
        (self.platform_source / "src").mkdir(parents=True)
        (self.platform_source / "mode-a/src").mkdir(parents=True)
        (self.platform_source / "Cargo.toml").write_text(
            '[package]\nname = "nsh-platform-macos"\n', encoding="utf-8"
        )
        (self.platform_source / "src/lib.rs").write_text("pub fn macos() {}\n", encoding="utf-8")
        (self.platform_source / "mode-a/Cargo.toml").write_text(
            '[package]\nname = "areal-mode-a"\n', encoding="utf-8"
        )
        (self.platform_source / "mode-a/src/lib.rs").write_text(
            "pub fn mode_a() -> u32 { 1 }\n", encoding="utf-8"
        )

        self.bin_dir = self.tmp / "bin"
        self.bin_dir.mkdir()
        self._install_fake_tools()

        self.wt_a = _create_worktree_fixture(
            self.tmp / "worktree-alpha",
            platform_source=self.platform_source,
            fake_bin=self.bin_dir,
        )
        self.wt_b = _create_worktree_fixture(
            self.tmp / "worktree-beta",
            platform_source=self.platform_source,
            fake_bin=self.bin_dir,
        )

    def _install_fake_tools(self) -> None:
        _write_executable(
            self.bin_dir / "rustc",
            f"""#!{sys.executable}
import os, pathlib, sys
if "--version" in sys.argv:
    print("rustc 1.100.0 (test-commit 2026-11-09)")
    if "--verbose" in sys.argv:
        print("binary: rustc")
        print("commit-hash: test-commit")
        print("host: aarch64-apple-darwin")
        print("release: 1.100.0")
    raise SystemExit(0)
with open(os.environ["TEST_RUSTC_LOG"], "a", encoding="utf-8") as fh:
    fh.write(" ".join(sys.argv[1:]) + "\\n")
""",
        )
        _write_executable(
            self.bin_dir / "nsh",
            f"""#!{sys.executable}
import os, sys
if sys.argv[1:2] == ["--version"]:
    print("nsh 0.11.1 (test)")
    raise SystemExit(0)
print(
    "nsh-ran",
    " ".join(sys.argv[1:]),
    "LOCK_HELD=" + os.environ.get("_AREAL_BUILD_LOCK_HELD", "0"),
    "TARGET=" + os.environ.get("CARGO_TARGET_DIR", "unset"),
    "CARGO=" + os.environ.get("CARGO", "unset"),
)
""",
        )
        _write_executable(
            self.bin_dir / "cargo",
            f"""#!{sys.executable}
import hashlib, json, os, pathlib, sys, time

args = sys.argv[1:]
if args[:1] == ["--version"]:
    print("cargo 1.100.0 (stock-test)")
    raise SystemExit(0)

# Strip leading --config pairs to find subcommand
i = 0
while i < len(args):
    if args[i] == "--config":
        i += 2
    elif args[i].startswith("--config="):
        i += 1
    else:
        break
sub = args[i] if i < len(args) else ""

def opt(flag, default=""):
    for idx, tok in enumerate(args):
        if tok == flag and idx + 1 < len(args):
            return args[idx + 1]
        if tok.startswith(flag + "="):
            return tok.split("=", 1)[1]
    return default

def all_opts(flag):
    out = []
    for idx, tok in enumerate(args):
        if tok == flag and idx + 1 < len(args):
            out.append(args[idx + 1])
        elif tok.startswith(flag + "="):
            out.append(tok.split("=", 1)[1])
    return out

def wait_for_file(path_str):
    if not path_str:
        return
    p = pathlib.Path(path_str)
    deadline = time.monotonic() + 10.0
    while not p.exists() and time.monotonic() < deadline:
        time.sleep(0.02)

log_path = pathlib.Path(os.environ["TEST_CARGO_LOG"])
with log_path.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "args": args,
        "sub": sub,
        "rustc_wrapper": os.environ.get("RUSTC_WRAPPER"),
        "sccache_dir": os.environ.get("SCCACHE_DIR"),
        "sccache_server_uds": os.environ.get("SCCACHE_SERVER_UDS"),
        "sccache_server_port": os.environ.get("SCCACHE_SERVER_PORT"),
        "cargo_incremental": os.environ.get("CARGO_INCREMENTAL"),
        "linker": os.environ.get("CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER"),
        "lock_held": os.environ.get("_AREAL_BUILD_LOCK_HELD"),
        "target_dir": os.environ.get("CARGO_TARGET_DIR"),
    }}) + "\\n")

before_sig = os.environ.get("TEST_CARGO_BEFORE_READ_SIGNAL", "")
if before_sig:
    pathlib.Path(before_sig).write_text("ready\\n", encoding="utf-8")
wait_for_file(os.environ.get("TEST_CARGO_BEFORE_READ_WAIT", ""))

sleep_s = float(os.environ.get("TEST_CARGO_SLEEP_S", "0"))
if sleep_s > 0:
    time.sleep(sleep_s)

if sub in ("build", "rustc"):
    pkg = opt("-p") or opt("--package")
    profile = opt("--profile") or ("release" if "--release" in args else "debug")
    triple = opt("--target")
    manifest = pathlib.Path(opt("--manifest-path"))
    if os.environ.get("TEST_CARGO_MUTATE_LOCK") == "1":
        lock_file = manifest.parent / "Cargo.lock"
        lock_file.write_text(
            lock_file.read_text(encoding="utf-8") + "# mutated-during-build\\n",
            encoding="utf-8",
        )
    target_dir = pathlib.Path(os.environ["CARGO_TARGET_DIR"])
    out_dir = target_dir / triple / profile if triple else target_dir / profile
    out_dir.mkdir(parents=True, exist_ok=True)
    exe = out_dir / pkg
    # Deterministic content based on ext source + features + flags + configs + package + build nonce
    nonce = os.environ.get("TEST_BUILD_NONCE", "1")
    features = opt("--features")
    rf = os.environ.get("RUSTFLAGS", "")
    brf = os.environ.get("CARGO_BUILD_RUSTFLAGS", "")
    trf = os.environ.get("CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS", "")
    cargo_home_cfg = pathlib.Path(os.environ.get("CARGO_HOME", "")) / "config.toml"
    chcfg = (
        hashlib.sha256(cargo_home_cfg.read_bytes()).hexdigest()[:12]
        if cargo_home_cfg.is_file()
        else "none"
    )
    fcfg_hashes = []
    for cfg_arg in all_opts("--config"):
        cfg_path = pathlib.Path(cfg_arg)
        if cfg_path.is_file():
            fcfg_hashes.append(hashlib.sha256(cfg_path.read_bytes()).hexdigest()[:12])
    fcfg = ",".join(fcfg_hashes) if fcfg_hashes else "none"
    ext_src = manifest.parents[2] / "ext/areal-nsh-native/src/lib.rs"
    body = (
        "#!/bin/sh\\n"
        f"echo built pkg={{pkg}} features={{features}} nonce={{nonce}} "
        f"src={{hashlib.sha256(ext_src.read_bytes()).hexdigest()[:12]}} "
        f"rf={{rf}} brf={{brf}} trf={{trf}} chcfg={{chcfg}} fcfg={{fcfg}}\\n"
    )
    exe.write_text(body, encoding="utf-8")
    exe.chmod(0o755)
    msg = {{
        "reason": "compiler-artifact",
        "package_id": f"path+file://{{manifest.parent}}#{{pkg}}@0.0.0",
        "manifest_path": str(manifest),
        "target": {{
            "kind": ["bin"],
            "crate_types": ["bin"],
            "name": pkg,
            "src_path": str(manifest.parent / "main.rs"),
            "edition": "2024",
            "doc": True,
            "doctest": False,
            "test": True,
        }},
        "profile": {{"opt_level": "0", "debuginfo": 2, "test": False}},
        "features": [f for f in features.split(",") if f],
        "filenames": [str(exe)],
        "executable": str(exe),
        "fresh": False,
    }}
    print(json.dumps(msg))
    print(json.dumps({{"reason": "build-finished", "success": True}}))
    sys.stdout.flush()
    after_sig = os.environ.get("TEST_CARGO_AFTER_WRITE_SIGNAL", "")
    if after_sig:
        pathlib.Path(after_sig).write_text("written\\n", encoding="utf-8")
    wait_for_file(os.environ.get("TEST_CARGO_AFTER_WRITE_WAIT", ""))
""",
        )

    def _env(self, **extra: str) -> dict[str, str]:
        env = {
            "HOME": str(self.home),
            "CARGO_HOME": str(self.cargo_home),
            "CARGO_TARGET_DIR": str(self.shared_target),
            "NSH_MACOS_SOURCE": str(self.platform_source),
            "AREAL_NSH_TEST_CACHE_DIR": str(self.cache_dir),
            "AREAL_BUILD_LOCK_PREFIX": self.lock_prefix,
            "AREAL_NSH_SCCACHE": "0",
            "PATH": f"{self.bin_dir}:{Path(sys.executable).parent}:/usr/bin:/bin",
            "TEST_CARGO_LOG": str(self.cargo_log),
            "TEST_RUSTC_LOG": str(self.rustc_log),
            "CI": "",
            "GITHUB_ACTIONS": "",
        }
        env.update(extra)
        return env

    def _cargo_calls(self) -> list[dict]:
        if not self.cargo_log.exists():
            return []
        return [
            json.loads(line)
            for line in self.cargo_log.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    def _run_nsh_cargo(
        self,
        wt: dict[str, Path],
        *,
        package: str = "nsh-app-areal-nsh-native-e9ecc04b-describe",
        extra_args: list[str] | None = None,
        env_extra: dict[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        cmd = [
            sys.executable,
            str(wt["nsh_cargo"]),
            "build",
            "--manifest-path",
            str(wt["manifest"]),
            "-p",
            package,
            "--message-format=json-render-diagnostics",
            *(extra_args or []),
        ]
        return subprocess.run(
            cmd,
            cwd=wt["nsh_root"],
            env=self._env(**(env_extra or {})),
            capture_output=True,
            text=True,
            timeout=20,
        )

    def _parse_json_messages(self, stdout: str) -> list[dict]:
        return [json.loads(line) for line in stdout.splitlines() if line.startswith("{")]

    def test_cache_hit_across_two_worktrees_zero_cargo_and_exact_json(self):
        # Worktree A: cold miss builds once and populates cache
        target_a = self.tmp / "target-a"
        target_b = self.tmp / "target-b"
        res_a = self._run_nsh_cargo(
            self.wt_a,
            env_extra={
                "CARGO_TARGET_DIR": str(target_a),
                "AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR": "1",
            },
        )
        self.assertEqual(res_a.returncode, 0, res_a.stdout + res_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)
        bin_a = target_a / "debug/nsh-app-areal-nsh-native-e9ecc04b-describe"
        self.assertTrue(bin_a.is_file())
        sha_a = _sha256_file(bin_a)

        # Worktree B (different path, fresh target_dir): MUST hit cache with 0 cargo invocations!
        res_b = self._run_nsh_cargo(
            self.wt_b,
            env_extra={
                "CARGO_TARGET_DIR": str(target_b),
                "AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR": "1",
            },
        )
        self.assertEqual(res_b.returncode, 0, res_b.stdout + res_b.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 1, "worktree B must NOT invoke cargo on cache hit"
        )

        bin_b = target_b / "debug/nsh-app-areal-nsh-native-e9ecc04b-describe"
        self.assertTrue(bin_b.is_file())
        self.assertFalse(bin_b.is_symlink())
        self.assertTrue(os.access(bin_b, os.X_OK))
        self.assertEqual(_sha256_file(bin_b), sha_a)

        messages = self._parse_json_messages(res_b.stdout)
        artifacts = [m for m in messages if m.get("reason") == "compiler-artifact"]
        finished = [m for m in messages if m.get("reason") == "build-finished"]
        self.assertEqual(len(artifacts), 1, res_b.stdout)
        self.assertEqual(
            artifacts[0]["target"]["name"], "nsh-app-areal-nsh-native-e9ecc04b-describe"
        )
        self.assertEqual(Path(artifacts[0]["executable"]).resolve(), bin_b.resolve())
        self.assertTrue(artifacts[0]["fresh"])
        self.assertEqual(finished, [{"reason": "build-finished", "success": True}])

    def test_invalidation_on_native_source_patch_features_package_and_repo_dep(self):
        # Initial warm build
        res1 = self._run_nsh_cargo(self.wt_a)
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        # 1) 1-byte change in ext/areal-nsh-native/src/lib.rs -> MISS
        lib_rs = self.wt_a["ext"] / "src/lib.rs"
        lib_rs.write_text(lib_rs.read_text(encoding="utf-8").replace("v1", "v2"), encoding="utf-8")
        res2 = self._run_nsh_cargo(self.wt_a)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(len(self._cargo_calls()), 2)

        # 2) 1-byte change in clients/nsh/patches/*.patch -> MISS
        patch_file = self.wt_a["patches"] / "nsh-platform-macos-0.11.1.patch"
        patch_file.write_text(patch_file.read_text(encoding="utf-8") + " ", encoding="utf-8")
        res3 = self._run_nsh_cargo(self.wt_a)
        self.assertEqual(res3.returncode, 0, res3.stderr)
        self.assertEqual(len(self._cargo_calls()), 3)

        # 3) Cargo features change -> MISS
        res4 = self._run_nsh_cargo(self.wt_a, extra_args=["--features", "isolated-verification"])
        self.assertEqual(res4.returncode, 0, res4.stderr)
        self.assertEqual(len(self._cargo_calls()), 4)

        # 4) Package name change (-macos-host vs -describe) -> MISS
        res5 = self._run_nsh_cargo(
            self.wt_a, package="nsh-app-areal-nsh-native-e9ecc04b-macos-host"
        )
        self.assertEqual(res5.returncode, 0, res5.stderr)
        self.assertEqual(len(self._cargo_calls()), 5)

        # 5) 1-byte change in repo path-dep core/protocol/src/lib.rs -> MISS
        proto_rs = self.wt_a["worktree"] / "core/protocol/src/lib.rs"
        proto_rs.write_text("pub fn proto() -> u32 { 2 }\n", encoding="utf-8")
        res6 = self._run_nsh_cargo(
            self.wt_a, package="nsh-app-areal-nsh-native-e9ecc04b-macos-host"
        )
        self.assertEqual(res6.returncode, 0, res6.stderr)
        self.assertEqual(len(self._cargo_calls()), 6)

    def test_corrupted_binary_or_ready_json_fails_closed_and_rebuilds(self):
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-macos-host"
        res1 = self._run_nsh_cargo(self.wt_a, package=pkg, env_extra={"TEST_BUILD_NONCE": "orig"})
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        pkg_cache = self.cache_dir / pkg
        entries = [p for p in pkg_cache.iterdir() if p.is_dir() and len(p.name) == 64]
        self.assertEqual(len(entries), 1)
        entry = entries[0]
        cached_bin = entry / "payload" / pkg
        ready_json = entry / ".ready.json"
        self.assertTrue(cached_bin.is_file())
        self.assertTrue(ready_json.is_file())

        # Corrupt cached binary bytes -> MUST rebuild
        cached_bin.write_bytes(cached_bin.read_bytes() + b"corrupt")
        res2 = self._run_nsh_cargo(
            self.wt_b, package=pkg, env_extra={"TEST_BUILD_NONCE": "rebuilt1"}
        )
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 2, "corrupted binary must trigger fail-closed rebuild"
        )
        self.assertIn(b"rebuilt1", (self.shared_target / "debug" / pkg).read_bytes())

        # Corrupt .ready.json -> MUST rebuild
        ready_json.write_text("{not-json", encoding="utf-8")
        res3 = self._run_nsh_cargo(
            self.wt_b, package=pkg, env_extra={"TEST_BUILD_NONCE": "rebuilt2"}
        )
        self.assertEqual(res3.returncode, 0, res3.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 3, "corrupted .ready.json must trigger fail-closed rebuild"
        )
        self.assertIn(b"rebuilt2", (self.shared_target / "debug" / pkg).read_bytes())

    def test_cache_disabled_escape_hatch_bypasses_cache(self):
        res1 = self._run_nsh_cargo(self.wt_a)
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        res2 = self._run_nsh_cargo(self.wt_b, env_extra={"AREAL_NSH_TEST_CACHE": "0"})
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(len(self._cargo_calls()), 2, "AREAL_NSH_TEST_CACHE=0 must bypass cache")

    def test_concurrent_flock_deduplicates_cold_build_retains_lru_and_cleans_stale_locks(self):
        import fcntl

        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        # 4 concurrent cold builds for the exact same key across wt_a and wt_b -> only 1 cargo build!
        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = [
                pool.submit(
                    self._run_nsh_cargo,
                    self.wt_a if idx % 2 == 0 else self.wt_b,
                    package=pkg,
                    env_extra={"TEST_CARGO_SLEEP_S": "0.2"},
                )
                for idx in range(4)
            ]
            results = [f.result() for f in futs]
        for res in results:
            self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            1,
            f"concurrent same-key misses should coalesce via flock, got {self._cargo_calls()}",
        )

        pkg_cache = self.cache_dir / pkg
        warm_entries = [p for p in pkg_cache.iterdir() if p.is_dir() and len(p.name) == 64]
        self.assertEqual(len(warm_entries), 1)
        main_digest = warm_entries[0].name

        # Inject two orphaned .lock files (no matching entry dir): one unheld, one actively locked.
        orphan_unheld = pkg_cache / f".{'a' * 64}.lock"
        orphan_held = pkg_cache / f".{'b' * 64}.lock"
        orphan_unheld.write_text("", encoding="utf-8")
        orphan_held.write_text("", encoding="utf-8")
        held_fd = os.open(orphan_held, os.O_RDWR)
        self.addCleanup(lambda: os.close(held_fd))
        fcntl.flock(held_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

        # Simulate 8 concurrent feature-branch native edits: warm main entry MUST survive (>=8 LRU)!
        lib_rs = self.wt_a["ext"] / "src/lib.rs"
        orig_src = lib_rs.read_text(encoding="utf-8")
        for idx in range(1, 9):
            lib_rs.write_text(
                f'pub fn native_hello() -> &\'static str {{ "branch-{idx}" }}\n', encoding="utf-8"
            )
            time.sleep(0.005)
            res = self._run_nsh_cargo(self.wt_a, package=pkg)
            self.assertEqual(res.returncode, 0, res.stderr)

        self.assertTrue(
            (pkg_cache / main_digest).is_dir(),
            "warm main cache entry must not be evicted by 8 concurrent feature-branch builds",
        )
        # Worktree B (still on original main source) MUST still hit warm main entry with 0 cargo!
        calls_before_hit = len(self._cargo_calls())
        res_main_hit = self._run_nsh_cargo(self.wt_b, package=pkg)
        self.assertEqual(res_main_hit.returncode, 0, res_main_hit.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            calls_before_hit,
            "warm main entry must remain a cache hit after 8 branch builds",
        )

        # Create 3 more generations (12 total > default 10 cap) -> LRU retains exactly 10 entries,
        # removes evicted & unheld orphaned .lock files, and NEVER deletes the actively held lock!
        for idx in range(9, 12):
            lib_rs.write_text(
                f'pub fn native_hello() -> &\'static str {{ "branch-{idx}" }}\n', encoding="utf-8"
            )
            time.sleep(0.005)
            res = self._run_nsh_cargo(self.wt_a, package=pkg)
            self.assertEqual(res.returncode, 0, res.stderr)

        lib_rs.write_text(orig_src, encoding="utf-8")
        generations = [p for p in pkg_cache.iterdir() if p.is_dir() and len(p.name) == 64]
        self.assertEqual(
            len(generations), 10, f"expected 10-generation LRU retention, found {len(generations)}"
        )
        self.assertTrue(
            (pkg_cache / main_digest).is_dir(),
            "recently touched main entry must stay protected by LRU recency",
        )
        self.assertFalse(orphan_unheld.exists(), "unheld orphaned .lock file must be cleaned up")
        self.assertTrue(orphan_held.exists(), "actively held .lock file must NEVER be deleted")
        live_names = {p.name for p in generations}
        leftover_locks = [
            p.name
            for p in pkg_cache.glob(".*.lock")
            if p != orphan_held and p.name[1:-5] not in live_names
        ]
        self.assertEqual(
            leftover_locks, [], f"evicted generation .lock files must be removed: {leftover_locks}"
        )

    def _run_built_exe(self, exe: Path) -> str:
        res = subprocess.run([str(exe)], capture_output=True, text=True, timeout=10, check=True)
        return res.stdout.strip()

    def _uname_stub_dir(self, os_name: str) -> Path:
        stub_dir = self.tmp / f"uname-{os_name.lower()}"
        _write_executable(stub_dir / "uname", f"#!/bin/sh\necho {os_name}\n")
        return stub_dir

    def test_cross_key_concurrent_hit_does_not_overwrite_and_poison_in_progress_miss(self):
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        exe_path = self.shared_target / "debug" / pkg

        # 1) Warm Key A into shared target/profile/package path.
        res_a1 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={"RUSTFLAGS": "-Cdebug-assertions=yes", "TEST_BUILD_NONCE": "keyA"},
        )
        self.assertEqual(res_a1.returncode, 0, res_a1.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)
        self.assertIn("nonce=keyA", self._run_built_exe(exe_path))

        # 2) Start Key B (cold miss) targeting the SAME destination path; pause Cargo AFTER
        #    writing Key B's binary and BEFORE nsh_test_cache hashes & publishes it.
        sig_written = self.tmp / "b-written.sig"
        go_resume = self.tmp / "b-resume.go"
        with ThreadPoolExecutor(max_workers=2) as pool:
            fut_b = pool.submit(
                self._run_nsh_cargo,
                self.wt_b,
                package=pkg,
                env_extra={
                    "RUSTFLAGS": "-Cdebug-assertions=no",
                    "TEST_BUILD_NONCE": "keyB",
                    "TEST_CARGO_AFTER_WRITE_SIGNAL": str(sig_written),
                    "TEST_CARGO_AFTER_WRITE_WAIT": str(go_resume),
                },
            )
            deadline = time.monotonic() + 10.0
            while not sig_written.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(sig_written.exists(), "Key B cargo never reached post-write pause")

            # 3) While Key B is paused before publication, run Key A (a cache HIT) targeting the
            #    exact same destination path. Key A MUST NOT overwrite Key B's binary before B
            #    captures & publishes it.
            fut_a = pool.submit(
                self._run_nsh_cargo,
                self.wt_a,
                package=pkg,
                env_extra={"RUSTFLAGS": "-Cdebug-assertions=yes", "TEST_BUILD_NONCE": "keyA-hit"},
            )
            time.sleep(0.2)
            go_resume.write_text("go\n", encoding="utf-8")

            res_b1 = fut_b.result(timeout=20)
            res_a2 = fut_a.result(timeout=20)

        self.assertEqual(res_b1.returncode, 0, res_b1.stderr)
        self.assertEqual(res_a2.returncode, 0, res_a2.stderr)
        self.assertEqual(len(self._cargo_calls()), 2, "Key A second run must still be a cache hit")

        # 4) Subsequent Key B hit MUST materialize Key B's own binary (NOT Key A's)!
        res_b2 = self._run_nsh_cargo(
            self.wt_b,
            package=pkg,
            env_extra={"RUSTFLAGS": "-Cdebug-assertions=no", "TEST_BUILD_NONCE": "keyB-hit"},
        )
        self.assertEqual(res_b2.returncode, 0, res_b2.stderr)
        self.assertEqual(len(self._cargo_calls()), 2, "Key B second run must be a cache hit")
        b_out = self._run_built_exe(exe_path)
        self.assertIn("nonce=keyB", b_out, f"Key B cache entry was poisoned by Key A: {b_out}")
        self.assertIn("rf=-Cdebug-assertions=no", b_out)

        # Verify both cached entries have distinct binary digests.
        pkg_cache = self.cache_dir / pkg
        cached_shas = {
            _sha256_file(entry / "payload" / pkg)
            for entry in pkg_cache.iterdir()
            if entry.is_dir() and len(entry.name) == 64
        }
        self.assertEqual(len(cached_shas), 2, "Key A and Key B must store distinct binaries")

    def test_cross_root_concurrent_hit_does_not_overwrite_and_poison_in_progress_miss(self):
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        exe_path = self.shared_target / "debug" / pkg
        cache_b = self.tmp / "cache-b"

        # 1) Warm Key A into cache A targeting shared CARGO_TARGET_DIR.
        res_a1 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={"RUSTFLAGS": "-Cdebug-assertions=yes", "TEST_BUILD_NONCE": "keyA"},
        )
        self.assertEqual(res_a1.returncode, 0, res_a1.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        # 2) Start Key B (cold miss) using a DIFFERENT cache root (cache_b) against the SAME
        #    CARGO_TARGET_DIR; pause after fake Cargo writes Key B's binary.
        sig_written = self.tmp / "b-cross-root-written.sig"
        go_resume = self.tmp / "b-cross-root-resume.go"
        with ThreadPoolExecutor(max_workers=2) as pool:
            fut_b = pool.submit(
                self._run_nsh_cargo,
                self.wt_b,
                package=pkg,
                env_extra={
                    "AREAL_NSH_TEST_CACHE_DIR": str(cache_b),
                    "RUSTFLAGS": "-Cdebug-assertions=no",
                    "TEST_BUILD_NONCE": "keyB",
                    "TEST_CARGO_AFTER_WRITE_SIGNAL": str(sig_written),
                    "TEST_CARGO_AFTER_WRITE_WAIT": str(go_resume),
                },
            )
            deadline = time.monotonic() + 10.0
            while not sig_written.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(sig_written.exists(), "Key B cargo never reached post-write pause")

            # 3) Concurrent Key A hit from cache A MUST serialize on the target-dir lock.
            fut_a = pool.submit(
                self._run_nsh_cargo,
                self.wt_a,
                package=pkg,
                env_extra={"RUSTFLAGS": "-Cdebug-assertions=yes", "TEST_BUILD_NONCE": "keyA-hit"},
            )
            time.sleep(0.2)
            go_resume.write_text("go\n", encoding="utf-8")

            res_b1 = fut_b.result(timeout=20)
            res_a2 = fut_a.result(timeout=20)

        self.assertEqual(res_b1.returncode, 0, res_b1.stderr)
        self.assertEqual(res_a2.returncode, 0, res_a2.stderr)
        self.assertEqual(len(self._cargo_calls()), 2)

        # 4) Subsequent Key B hit from cache B MUST materialize Key B (zero cross-key poisoning).
        res_b2 = self._run_nsh_cargo(
            self.wt_b,
            package=pkg,
            env_extra={
                "AREAL_NSH_TEST_CACHE_DIR": str(cache_b),
                "RUSTFLAGS": "-Cdebug-assertions=no",
                "TEST_BUILD_NONCE": "keyB-hit",
            },
        )
        self.assertEqual(res_b2.returncode, 0, res_b2.stderr)
        self.assertEqual(len(self._cargo_calls()), 2)
        b_out = self._run_built_exe(exe_path)
        self.assertIn("nonce=keyB", b_out, f"Key B cache entry was poisoned across roots: {b_out}")
        self.assertIn("rf=-Cdebug-assertions=no", b_out)
        dest_locks = list(self.shared_target.glob(".nsh-test-cache-dest-*.lock"))
        self.assertEqual(len(dest_locks), 1, f"expected target-dir dest lock, found {dest_locks}")

    def test_source_and_lockfile_mutations_during_miss_do_not_poison_original_key(self):
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        exe_path = self.shared_target / "debug" / pkg
        lib_rs = self.wt_a["ext"] / "src/lib.rs"
        orig_src = lib_rs.read_text(encoding="utf-8")
        orig_sha = hashlib.sha256(orig_src.encode("utf-8")).hexdigest()[:12]

        # 1) Mutate ext/areal-nsh-native/src/lib.rs while Cargo is running.
        sig_started = self.tmp / "p12-started.sig"
        go_compile = self.tmp / "p12-go.sig"
        with ThreadPoolExecutor(max_workers=1) as pool:
            fut = pool.submit(
                self._run_nsh_cargo,
                self.wt_a,
                package=pkg,
                env_extra={
                    "TEST_CARGO_BEFORE_READ_SIGNAL": str(sig_started),
                    "TEST_CARGO_BEFORE_READ_WAIT": str(go_compile),
                },
            )
            deadline = time.monotonic() + 10.0
            while not sig_started.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(sig_started.exists(), "Cargo never started")
            lib_rs.write_text(orig_src + "// edited mid-build\n", encoding="utf-8")
            go_compile.write_text("go\n", encoding="utf-8")
            res1 = fut.result(timeout=20)

        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        # 2) Restore original source and rerun -> MUST NOT hit a poisoned entry!
        lib_rs.write_text(orig_src, encoding="utf-8")
        res2 = self._run_nsh_cargo(self.wt_a, package=pkg)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            2,
            "mutated mid-build output must NOT poison original key",
        )
        out2 = self._run_built_exe(exe_path)
        self.assertIn(f"src={orig_sha}", out2, f"expected clean original build, got: {out2}")

        # 3) Mutate generated .nsh/rust/Cargo.lock during Cargo compilation -> MUST NOT poison key!
        pkg_lock = "nsh-app-areal-nsh-native-e9ecc04b-test"
        lock_file = self.wt_a["ws"] / "Cargo.lock"
        orig_lock = lock_file.read_text(encoding="utf-8")
        res_lock1 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg_lock,
            env_extra={"TEST_CARGO_MUTATE_LOCK": "1"},
        )
        self.assertEqual(res_lock1.returncode, 0, res_lock1.stderr)
        self.assertEqual(len(self._cargo_calls()), 3)

        # Restoring original Cargo.lock MUST miss (not hit the mutated-lock build).
        lock_file.write_text(orig_lock, encoding="utf-8")
        res_lock2 = self._run_nsh_cargo(self.wt_a, package=pkg_lock)
        self.assertEqual(res_lock2.returncode, 0, res_lock2.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            4,
            "Cargo.lock mutation during compilation must not poison pre-build key",
        )

    def test_effective_cargo_flags_and_configs_invalidate_cache(self):
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-test"
        exe_path = self.shared_target / "debug" / pkg

        # 1) Warm default build
        res1 = self._run_nsh_cargo(self.wt_a, package=pkg)
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        # 2) CARGO_BUILD_RUSTFLAGS change -> MUST miss and match AREAL_NSH_TEST_CACHE=0 output!
        res2 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={"CARGO_BUILD_RUSTFLAGS": "-Cdebug-assertions=no"},
        )
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(len(self._cargo_calls()), 2, "CARGO_BUILD_RUSTFLAGS must invalidate cache")
        cached_out = self._run_built_exe(exe_path)
        self.assertIn("brf=-Cdebug-assertions=no", cached_out)

        res2_uncached = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={
                "CARGO_BUILD_RUSTFLAGS": "-Cdebug-assertions=no",
                "AREAL_NSH_TEST_CACHE": "0",
            },
        )
        self.assertEqual(res2_uncached.returncode, 0, res2_uncached.stderr)
        self.assertEqual(len(self._cargo_calls()), 3)
        self.assertEqual(cached_out, self._run_built_exe(exe_path))

        # 3) CARGO_TARGET_*_RUSTFLAGS change -> MUST miss
        res3 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={"CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS": "-Copt-level=2"},
        )
        self.assertEqual(res3.returncode, 0, res3.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 4, "CARGO_TARGET_*_RUSTFLAGS must invalidate cache"
        )
        self.assertIn("trf=-Copt-level=2", self._run_built_exe(exe_path))

        # 4) $CARGO_HOME/config.toml creation and content edit -> MUST miss each time
        self.cargo_home.mkdir(parents=True, exist_ok=True)
        cargo_cfg = self.cargo_home / "config.toml"
        cargo_cfg.write_text(
            '[build]\nrustflags = ["-C", "debug-assertions=no"]\n', encoding="utf-8"
        )
        res4 = self._run_nsh_cargo(self.wt_a, package=pkg)
        self.assertEqual(res4.returncode, 0, res4.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 5, "$CARGO_HOME/config.toml creation must invalidate cache"
        )
        cargo_cfg.write_text('[build]\nrustflags = ["-C", "opt-level=1"]\n', encoding="utf-8")
        res5 = self._run_nsh_cargo(self.wt_a, package=pkg)
        self.assertEqual(res5.returncode, 0, res5.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 6, "$CARGO_HOME/config.toml edit must invalidate cache"
        )
        cargo_cfg.unlink()

        # 5) File-valued --config <path>: same file hits, edited content misses!
        extra_cfg = self.tmp / "extra-cargo-config.toml"
        extra_cfg.write_text('[build]\nrustflags = ["-C", "opt-level=1"]\n', encoding="utf-8")
        res6 = self._run_nsh_cargo(self.wt_a, package=pkg, extra_args=["--config", str(extra_cfg)])
        self.assertEqual(res6.returncode, 0, res6.stderr)
        self.assertEqual(len(self._cargo_calls()), 7)
        res6_hit = self._run_nsh_cargo(
            self.wt_b, package=pkg, extra_args=["--config", str(extra_cfg)]
        )
        self.assertEqual(res6_hit.returncode, 0, res6_hit.stderr)
        self.assertEqual(len(self._cargo_calls()), 7, "unchanged --config file should hit cache")

        extra_cfg.write_text('[build]\nrustflags = ["-C", "opt-level=3"]\n', encoding="utf-8")
        res7 = self._run_nsh_cargo(self.wt_b, package=pkg, extra_args=["--config", str(extra_cfg)])
        self.assertEqual(res7.returncode, 0, res7.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 8, "edited --config file content must invalidate cache"
        )

    def test_cargo_config_include_bypasses_cache_fail_closed(self):
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        self.cargo_home.mkdir(parents=True, exist_ok=True)
        (self.cargo_home / "flags.toml").write_text(
            '[build]\nrustflags = ["-Cdebug-assertions=yes"]\n', encoding="utf-8"
        )
        (self.cargo_home / "config.toml").write_text('include = ["flags.toml"]\n', encoding="utf-8")

        res1 = self._run_nsh_cargo(self.wt_a, package=pkg)
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertIn("bypassing cache", res1.stderr)
        self.assertIn("include", res1.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        res2 = self._run_nsh_cargo(self.wt_a, package=pkg)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertIn("bypassing cache", res2.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            2,
            "config with top-level include must bypass cache on every invocation",
        )
        self.assertFalse((self.cache_dir / pkg).exists())

    def test_private_tmp_target_dir_blocked_in_nsh_cargo_and_overridden_in_nsh_sh(self):
        private_tmp = "/tmp/areal-private-nsh-target-test"
        # 1) Direct nsh-cargo with private /tmp CARGO_TARGET_DIR MUST fail closed
        res_bad = self._run_nsh_cargo(
            self.wt_a,
            env_extra={"CARGO_TARGET_DIR": private_tmp},
        )
        self.assertNotEqual(
            res_bad.returncode, 0, "nsh-cargo must reject private /tmp CARGO_TARGET_DIR"
        )
        self.assertIn("AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR", res_bad.stderr)
        self.assertEqual(len(self._cargo_calls()), 0)

        # 2) On Darwin (explicitly stubbed via uname), nsh.sh overrides private /tmp
        #    CARGO_TARGET_DIR back to $CARGO_HOME/nsh-target with warning and does NOT hold
        #    _AREAL_BUILD_LOCK_HELD across `nsh test`!
        fake_patch_archive = (
            self.cargo_home
            / "registry/cache/index.crates.io-1949cf8c6b5b557f/nsh-platform-macos-0.11.1.crate"
        )
        fake_patch_archive.parent.mkdir(parents=True, exist_ok=True)
        # Prepare a matching patch crate for nsh.sh
        import tarfile

        src_dir = self.tmp / "nsh-platform-macos-0.11.1"
        (src_dir / "src").mkdir(parents=True)
        (src_dir / "src/lib.rs").write_text("old\n", encoding="utf-8")
        (src_dir / "Cargo.toml").write_text("[package]\n", encoding="utf-8")
        (self.wt_a["patches"] / "nsh-platform-macos-0.11.1.patch").write_text(
            "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-old\n+new\n"
            "--- a/Cargo.toml\n+++ b/Cargo.toml\n@@ -1 +1,3 @@\n [package]\n"
            '+[dependencies.areal-mode-a]\n+path = "../../ext/areal-nsh-native/mode-a"\n',
            encoding="utf-8",
        )
        with tarfile.open(fake_patch_archive, "w:gz") as tar:
            tar.add(src_dir, arcname="nsh-platform-macos-0.11.1")
        nsh_sh = self.wt_a["nsh_sh"]
        nsh_sh.write_text(
            nsh_sh.read_text(encoding="utf-8").replace(
                "0a0336c791ce8c021382a6bebb69ff37c6d2aa427c8112e8faf0a3bcb1e80b03",
                _sha256_file(fake_patch_archive),
            ),
            encoding="utf-8",
        )
        darwin_bin = self._uname_stub_dir("Darwin")
        darwin_env = self._env(
            CARGO_TARGET_DIR=private_tmp,
            AREAL_NSH_PATCH_CACHE_DIR=str(self.tmp / "patch-cache"),
        )
        darwin_env["PATH"] = f"{darwin_bin}:{darwin_env['PATH']}"
        res_sh = subprocess.run(
            ["bash", str(nsh_sh), "test", "tests/Sample.test.tsx"],
            cwd=self.wt_a["nsh_root"],
            env=darwin_env,
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(res_sh.returncode, 0, res_sh.stdout + res_sh.stderr)
        self.assertIn("WARN", res_sh.stderr)
        self.assertIn(f"TARGET={self.shared_target}", res_sh.stdout)
        self.assertIn(f"CARGO={self.wt_a['nsh_cargo']}", res_sh.stdout)
        self.assertIn(
            "LOCK_HELD=0",
            res_sh.stdout,
            "nsh.sh test must NOT hold global build lock across nsh test",
        )

    def test_nsh_sh_linux_passthrough_preserves_target_dir_without_darwin_warning(self):
        private_tmp = "/tmp/areal-private-nsh-target-test"
        linux_bin = self._uname_stub_dir("Linux")
        linux_env = self._env(CARGO_TARGET_DIR=private_tmp)
        linux_env["PATH"] = f"{linux_bin}:{linux_env['PATH']}"
        res_sh = subprocess.run(
            ["bash", str(self.wt_a["nsh_sh"]), "test", "tests/Sample.test.tsx"],
            cwd=self.wt_a["nsh_root"],
            env=linux_env,
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(res_sh.returncode, 0, res_sh.stdout + res_sh.stderr)
        self.assertNotIn("WARN", res_sh.stderr)
        self.assertIn(f"TARGET={private_tmp}", res_sh.stdout)
        self.assertIn("CARGO=unset", res_sh.stdout)
        self.assertIn("LOCK_HELD=0", res_sh.stdout)

    def test_cache_hit_does_not_wait_on_saturated_local_cargo_lock(self):
        # Populate cache first
        res1 = self._run_nsh_cargo(self.wt_a)
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        # Saturate the 1-slot local-cargo.py build semaphore with a sleeping holder!
        holder = subprocess.Popen(
            [
                sys.executable,
                str(self.wt_a["worktree"] / "scripts/local-cargo.py"),
                "--lock-exec",
                "--",
                sys.executable,
                "-c",
                "import time; time.sleep(10)",
            ],
            env=self._env(AREAL_BUILD_SLOTS="1"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(lambda: holder.kill() if holder.poll() is None else None)
        time.sleep(0.25)

        # Worktree B cache HIT must finish immediately without waiting on the saturated lock!
        started = time.monotonic()
        res2 = self._run_nsh_cargo(
            self.wt_b,
            env_extra={"AREAL_BUILD_SLOTS": "1"},
        )
        elapsed = time.monotonic() - started
        holder.terminate()
        holder.wait(timeout=5)

        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)
        self.assertLess(elapsed, 3.0, f"cache hit waited on local-cargo lock ({elapsed:.2f}s)")

    def test_cold_miss_enables_sccache_when_healthy_and_respects_disable(self):
        fake_sccache = _write_executable(
            self.bin_dir / "sccache",
            f"""#!{sys.executable}
import sys
if sys.argv[1:2] == ["--version"]:
    print("sccache 0.10.0")
    raise SystemExit(0)
if len(sys.argv) >= 3 and sys.argv[2] == "--version":
    print("rustc 1.100.0")
    raise SystemExit(0)
raise SystemExit(0)
""",
        )
        # Under with-ci-env.sh (which sets AREAL_DISABLE_SCCACHE=1 for huacnlee/cargo),
        # cold stock-rustup nsh-cargo misses MUST activate sccache!
        res = self._run_nsh_cargo(
            self.wt_a,
            env_extra={
                "AREAL_NSH_SCCACHE": "",
                "AREAL_DISABLE_SCCACHE": "1",
                "AREAL_WITH_CI_ENV_ACTIVE": "1",
                "SCCACHE_DIR": str(self.tmp / "sccache-dir"),
            },
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        calls = self._cargo_calls()
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["rustc_wrapper"], str(fake_sccache))
        self.assertEqual(calls[0]["lock_held"], "1")

        # Explicit AREAL_NSH_SCCACHE=0 disables sccache on cold miss.
        res2 = self._run_nsh_cargo(
            self.wt_a,
            package="nsh-app-areal-nsh-native-e9ecc04b-macos-host",
            env_extra={
                "AREAL_NSH_SCCACHE": "0",
                "AREAL_WITH_CI_ENV_ACTIVE": "1",
            },
        )
        self.assertEqual(res2.returncode, 0, res2.stderr)
        calls = self._cargo_calls()
        self.assertEqual(len(calls), 2)
        self.assertIsNone(calls[1]["rustc_wrapper"])

    def test_cross_path_tsx_edit_hits_cache_with_zero_rustc_under_5s(self):
        # Simulate two distinct worktrees running full describe + test + macos-host builds,
        # where worktree B edits a .tsx file and touches ZERO Rust files.
        (self.wt_a["nsh_root"] / "src").mkdir(exist_ok=True)
        (self.wt_b["nsh_root"] / "src").mkdir(exist_ok=True)
        (self.wt_a["nsh_root"] / "src/App.tsx").write_text(
            "export const v = 1;\n", encoding="utf-8"
        )
        (self.wt_b["nsh_root"] / "src/App.tsx").write_text(
            "export const v = 1;\n", encoding="utf-8"
        )

        for pkg in (
            "nsh-app-areal-nsh-native-e9ecc04b-describe",
            "nsh-app-areal-nsh-native-e9ecc04b-test",
            "nsh-app-areal-nsh-native-e9ecc04b-macos-host",
        ):
            res = self._run_nsh_cargo(self.wt_a, package=pkg)
            self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(len(self._cargo_calls()), 3)

        # 1-line TSX edit in worktree B
        (self.wt_b["nsh_root"] / "src/App.tsx").write_text(
            "export const v = 2;\n", encoding="utf-8"
        )

        started = time.monotonic()
        for pkg in (
            "nsh-app-areal-nsh-native-e9ecc04b-describe",
            "nsh-app-areal-nsh-native-e9ecc04b-test",
            "nsh-app-areal-nsh-native-e9ecc04b-macos-host",
        ):
            res = self._run_nsh_cargo(self.wt_b, package=pkg)
            self.assertEqual(res.returncode, 0, res.stderr)
        elapsed = time.monotonic() - started

        self.assertEqual(
            len(self._cargo_calls()), 3, "pure-TSX edit in worktree B must run 0 cargo builds"
        )
        self.assertFalse(
            self.rustc_log.exists(), "pure-TSX edit in worktree B must run 0 rustc compiles"
        )
        self.assertLess(elapsed, 5.0, f"cross-path cache hit took {elapsed:.2f}s >= 5s")

    def test_digest_stable_across_nsh_home_patch_cache_root_lock_profile_env_and_linker_path(self):
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        # Build a real primary git repo + linked git worktree so local-linker-wrapper.sh
        # canonicalization is exercised end-to-end (both keying and child execution path).
        primary_root = self.tmp / "git-primary"
        linked_root = self.tmp / "git-linked"
        primary_root.mkdir()
        git_env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        subprocess.run(
            ["git", "init", "-b", "main"],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        (primary_root / ".gitkeep").write_text("init\n", encoding="utf-8")
        subprocess.run(
            ["git", "add", ".gitkeep"],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["git", "commit", "-m", "init"],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["git", "worktree", "add", "-b", "wt-linked", str(linked_root)],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        git_wt_a = _create_worktree_fixture(
            primary_root, platform_source=self.platform_source, fake_bin=self.bin_dir
        )
        git_wt_b = _create_worktree_fixture(
            linked_root, platform_source=self.platform_source, fake_bin=self.bin_dir
        )

        # Create two distinct NSH_HOME trees with identical nsh-icon 0.2.5 sources + icon.svg asset
        nsh_home_a = self.tmp / "nsh-home-bins/0.11.1"
        nsh_home_b = self.tmp / "nsh-home-dot-nsh"
        for nh in (nsh_home_a, nsh_home_b):
            icon_dir = nh / "nshms/nsh-icon/0.2.5"
            (icon_dir / "src").mkdir(parents=True)
            (icon_dir / "Cargo.toml").write_text(
                '[package]\nname = "nsh-icon"\nversion = "0.2.5"\n', encoding="utf-8"
            )
            (icon_dir / "icon.svg").write_text("<svg>same</svg>\n", encoding="utf-8")
            (icon_dir / "src/lib.rs").write_text(
                'pub const ICON: &str = include_str!("../icon.svg");\n', encoding="utf-8"
            )

        # Write app-crates/nsh-icon/Cargo.toml pointing to each worktree's NSH_HOME
        for wt, nh in ((git_wt_a, nsh_home_a), (git_wt_b, nsh_home_b)):
            icon_manifest = wt["ws"] / "app-crates/nsh-icon/Cargo.toml"
            icon_manifest.parent.mkdir(parents=True, exist_ok=True)
            icon_manifest.write_text(
                textwrap.dedent(
                    f"""\
                    # Generated by nsh from {nh / "nshms/nsh-icon/0.2.5/Cargo.toml"}: do not edit.
                    [package]
                    name = "nsh-icon"
                    version = "0.2.5"
                    [lib]
                    name = "nsh_icon"
                    path = "{nh / "nshms/nsh-icon/0.2.5/src/lib.rs"}"
                    """
                ),
                encoding="utf-8",
            )
            ws_toml = wt["ws"] / "Cargo.toml"
            ws_toml.write_text(
                ws_toml.read_text(encoding="utf-8")
                + f'nsh-icon = {{ path = "{icon_manifest.parent}" }}\n',
                encoding="utf-8",
            )
            desc_toml = wt["ws"] / "describe/Cargo.toml"
            desc_toml.write_text(
                desc_toml.read_text(encoding="utf-8")
                + f'app_nsh_icon = {{ package = "nsh-icon", path = "{icon_manifest.parent}" }}\n',
                encoding="utf-8",
            )

        # Create identical local-linker-wrapper.sh at primary and linked git worktree paths
        linker_primary = _write_executable(
            primary_root / ".agents/scripts/local-linker-wrapper.sh",
            '#!/bin/sh\nexec /usr/bin/cc "$@"\n',
        )
        linker_linked = _write_executable(
            linked_root / ".agents/scripts/local-linker-wrapper.sh",
            '#!/bin/sh\nexec /usr/bin/cc "$@"\n',
        )

        # Mutate unrelated repo-root Cargo.lock in worktree B (NSH uses .nsh/rust/Cargo.lock!)
        (linked_root / "Cargo.lock").write_text(
            "# root lock bumped by unrelated host crate\nversion = 4\n", encoding="utf-8"
        )

        # Warm linked worktree first using its own worktree linker path -> child Cargo MUST receive
        # the canonicalized primary linker path!
        res_a = self._run_nsh_cargo(
            git_wt_b,
            package=pkg,
            env_extra={
                "NSH_HOME": str(nsh_home_b),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_linked),
                "CARGO_PROFILE_DEV_STRIP": "none",
                "CARGO_PROFILE_TEST_STRIP": "none",
                "CARGO_PROFILE_RELEASE_LOCAL_STRIP": "none",
                "CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP": "none",
            },
        )
        self.assertEqual(res_a.returncode, 0, res_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)
        self.assertEqual(self._cargo_calls()[-1]["linker"], str(linker_primary.resolve()))

        # Primary worktree has different NSH_HOME, different retargeted patch-cache dir hash,
        # primary linker path (canonicalized match), different repo-root Cargo.lock, and lacks
        # unrelated CARGO_PROFILE_RELEASE_LOCAL_* / CARGO_PROFILE_TEST_* vars -> MUST HIT!
        res_b = self._run_nsh_cargo(
            git_wt_a,
            package=pkg,
            env_extra={
                "NSH_HOME": str(nsh_home_a),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_primary),
                "CARGO_PROFILE_DEV_STRIP": "none",
            },
        )
        self.assertEqual(res_b.returncode, 0, res_b.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            1,
            "identical native inputs with different NSH_HOME/canonical linker/root Cargo.lock must hit",
        )

        # Fail-closed counterexample 1: 1-byte edit to external compile-time asset icon.svg -> MUST MISS!
        (nsh_home_a / "nshms/nsh-icon/0.2.5/icon.svg").write_text(
            "<svg>changed</svg>\n", encoding="utf-8"
        )
        res_miss_asset = self._run_nsh_cargo(
            git_wt_a,
            package=pkg,
            env_extra={
                "NSH_HOME": str(nsh_home_a),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_primary),
                "CARGO_PROFILE_DEV_STRIP": "none",
            },
        )
        self.assertEqual(res_miss_asset.returncode, 0, res_miss_asset.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 2, "external nshms compile-time asset edit must miss cache"
        )

        # Fail-closed counterexample 1b: edit to file under node_modules/ in external crate -> MUST MISS!
        nm_icon = nsh_home_a / "nshms/nsh-icon/0.2.5/node_modules/icons/logo.svg"
        nm_icon.parent.mkdir(parents=True, exist_ok=True)
        nm_icon.write_text("<svg>nm-a</svg>\n", encoding="utf-8")
        res_nm_a = self._run_nsh_cargo(
            git_wt_a,
            package=pkg,
            env_extra={
                "NSH_HOME": str(nsh_home_a),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_primary),
                "CARGO_PROFILE_DEV_STRIP": "none",
            },
        )
        self.assertEqual(res_nm_a.returncode, 0, res_nm_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 3)

        nm_icon.write_text("<svg>nm-b</svg>\n", encoding="utf-8")
        res_nm_b = self._run_nsh_cargo(
            git_wt_a,
            package=pkg,
            env_extra={
                "NSH_HOME": str(nsh_home_a),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_primary),
                "CARGO_PROFILE_DEV_STRIP": "none",
            },
        )
        self.assertEqual(res_nm_b.returncode, 0, res_nm_b.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            4,
            "external nshms node_modules compile-time asset edit must miss cache",
        )

        # Fail-closed counterexample 1c: external crate reading CARGO_MANIFEST_DIR/Cargo.toml
        # across two homes MUST decline normalization and miss cache!
        for nh in (nsh_home_a, nsh_home_b):
            (nh / "nshms/nsh-icon/0.2.5/src/lib.rs").write_text(
                'pub const ICON: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml"));\n',
                encoding="utf-8",
            )
            (nh / "nshms/nsh-icon/0.2.5/icon.svg").write_text("<svg>same</svg>\n", encoding="utf-8")
            nm_copy = nh / "nshms/nsh-icon/0.2.5/node_modules/icons/logo.svg"
            nm_copy.parent.mkdir(parents=True, exist_ok=True)
            nm_copy.write_text("<svg>nm-same</svg>\n", encoding="utf-8")
        res_manifest_a = self._run_nsh_cargo(
            git_wt_a,
            package=pkg,
            env_extra={
                "NSH_HOME": str(nsh_home_a),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_primary),
                "CARGO_PROFILE_DEV_STRIP": "none",
            },
        )
        self.assertEqual(res_manifest_a.returncode, 0, res_manifest_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 5)

        res_manifest_b = self._run_nsh_cargo(
            git_wt_b,
            package=pkg,
            env_extra={
                "NSH_HOME": str(nsh_home_b),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_linked),
                "CARGO_PROFILE_DEV_STRIP": "none",
            },
        )
        self.assertEqual(res_manifest_b.returncode, 0, res_manifest_b.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            6,
            "external crate referencing CARGO_MANIFEST_DIR/Cargo.toml must not collide across homes",
        )

        # Fail-closed counterexample 2: 1-byte edit to nsh-icon/src/lib.rs -> MUST MISS!
        (nsh_home_a / "nshms/nsh-icon/0.2.5/src/lib.rs").write_text(
            'pub const ICON: &str = "v2";\n', encoding="utf-8"
        )
        res_miss1 = self._run_nsh_cargo(
            git_wt_a,
            package=pkg,
            env_extra={
                "NSH_HOME": str(nsh_home_a),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_primary),
                "CARGO_PROFILE_DEV_STRIP": "none",
            },
        )
        self.assertEqual(res_miss1.returncode, 0, res_miss1.stderr)
        self.assertEqual(len(self._cargo_calls()), 7, "external nshms source edit must miss cache")

        # Fail-closed counterexample 3: 1-byte edit to linked worktree linker script -> MUST MISS
        # AND child Cargo must run the modified linked linker (NOT primary)!
        linker_linked.write_text('#!/bin/sh\n# modified\nexec /usr/bin/cc "$@"\n', encoding="utf-8")
        res_miss2 = self._run_nsh_cargo(
            git_wt_b,
            package=pkg,
            env_extra={
                "NSH_HOME": str(nsh_home_b),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_linked),
                "CARGO_PROFILE_DEV_STRIP": "none",
            },
        )
        self.assertEqual(res_miss2.returncode, 0, res_miss2.stderr)
        self.assertEqual(len(self._cargo_calls()), 8, "linker script edit must miss cache")
        self.assertEqual(self._cargo_calls()[-1]["linker"], str(linker_linked))

        # Fail-closed counterexample 4: active profile env change (CARGO_PROFILE_DEV_STRIP) -> MISS!
        res_miss3 = self._run_nsh_cargo(
            git_wt_a,
            package=pkg,
            env_extra={
                "NSH_HOME": str(nsh_home_a),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_primary),
                "CARGO_PROFILE_DEV_STRIP": "symbols",
            },
        )
        self.assertEqual(res_miss3.returncode, 0, res_miss3.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 9, "active CARGO_PROFILE_DEV_STRIP edit must miss cache"
        )

    def test_profile_inheritance_and_custom_profile_env_fail_closed(self):
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        ws_toml = self.wt_a["ws"] / "Cargo.toml"
        ws_toml.write_text(
            ws_toml.read_text(encoding="utf-8")
            + textwrap.dedent(
                """\

                [profile.describe]
                inherits = "dev"

                [profile.test-fast]
                inherits = "dev"
                """
            ),
            encoding="utf-8",
        )

        # Pair 1: --profile describe with [profile.describe] inherits = "dev" -> toggling
        # CARGO_PROFILE_DEV_DEBUG_ASSERTIONS MUST miss cache!
        res1 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            extra_args=["--profile", "describe"],
            env_extra={"CARGO_PROFILE_DEV_DEBUG_ASSERTIONS": "true"},
        )
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        res2 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            extra_args=["--profile", "describe"],
            env_extra={"CARGO_PROFILE_DEV_DEBUG_ASSERTIONS": "false"},
        )
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            2,
            "CARGO_PROFILE_DEV_DEBUG_ASSERTIONS must invalidate --profile describe when inherits=dev",
        )

        # Pair 2: --profile test-fast with [profile.test-fast] inherits = "dev" -> toggling
        # CARGO_PROFILE_TEST_FAST_DEBUG_ASSERTIONS MUST NOT collide with TEST and MUST miss cache!
        res3 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            extra_args=["--profile", "test-fast"],
            env_extra={"CARGO_PROFILE_TEST_FAST_DEBUG_ASSERTIONS": "true"},
        )
        self.assertEqual(res3.returncode, 0, res3.stderr)
        self.assertEqual(len(self._cargo_calls()), 3)

        res4 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            extra_args=["--profile", "test-fast"],
            env_extra={"CARGO_PROFILE_TEST_FAST_DEBUG_ASSERTIONS": "false"},
        )
        self.assertEqual(res4.returncode, 0, res4.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            4,
            "CARGO_PROFILE_TEST_FAST_DEBUG_ASSERTIONS must invalidate --profile test-fast",
        )

        # Config override fail-closed: when .cargo/config.toml defines [profile.*], retain ALL
        # CARGO_PROFILE_* env vars so even seemingly inactive profile vars miss cache.
        dot_cargo = self.wt_a["ws"] / ".cargo"
        dot_cargo.mkdir(parents=True, exist_ok=True)
        (dot_cargo / "config.toml").write_text(
            '[profile.describe]\ninherits = "release"\n', encoding="utf-8"
        )
        res5 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            extra_args=["--profile", "describe"],
            env_extra={"CARGO_PROFILE_TEST_STRIP": "none"},
        )
        self.assertEqual(res5.returncode, 0, res5.stderr)
        self.assertEqual(len(self._cargo_calls()), 5)

        res6 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            extra_args=["--profile", "describe"],
            env_extra={"CARGO_PROFILE_TEST_STRIP": "symbols"},
        )
        self.assertEqual(res6.returncode, 0, res6.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            6,
            ".cargo/config.toml profile override must retain all CARGO_PROFILE_* fail-closed",
        )

    def test_arbitrary_linker_paths_with_identical_bytes_do_not_collide(self):
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        wrapper = '#!/bin/sh\nexec /usr/bin/cc "-Wl,-rpath,$(dirname "$0")/lib" "$@"\n'
        linker_a = _write_executable(self.tmp / "opt/a/cc", wrapper)
        linker_b = _write_executable(self.tmp / "opt/b/cc", wrapper)

        res_a = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={"CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_a)},
        )
        self.assertEqual(res_a.returncode, 0, res_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)
        self.assertEqual(self._cargo_calls()[-1]["linker"], str(linker_a))

        res_b = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={"CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_b)},
        )
        self.assertEqual(res_b.returncode, 0, res_b.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            2,
            "arbitrary linkers with same basename and bytes at different paths must miss cache",
        )
        self.assertEqual(self._cargo_calls()[-1]["linker"], str(linker_b))

        # Parent-directory symlink aliases pointing to the exact same regular linker script
        # must also preserve distinct raw invocation paths because $(dirname "$0") differs.
        real_linker = _write_executable(self.tmp / "opt/real/cc", wrapper)
        alias_a = self.tmp / "opt/alias-a"
        alias_b = self.tmp / "opt/alias-b"
        alias_a.symlink_to(real_linker.parent, target_is_directory=True)
        alias_b.symlink_to(real_linker.parent, target_is_directory=True)

        res_alias_a = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={"CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(alias_a / "cc")},
        )
        self.assertEqual(res_alias_a.returncode, 0, res_alias_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 3)
        self.assertEqual(self._cargo_calls()[-1]["linker"], str(alias_a / "cc"))

        res_alias_b = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={"CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(alias_b / "cc")},
        )
        self.assertEqual(res_alias_b.returncode, 0, res_alias_b.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            4,
            "arbitrary linkers via distinct symlinked parent directories must miss cache",
        )
        self.assertEqual(self._cargo_calls()[-1]["linker"], str(alias_b / "cc"))

    def test_nsh_home_never_rewrites_rustflags_or_rust_source_literals(self):
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        home_a = str(self.tmp / "sdk/a")
        home_b = str(self.tmp / "sdk/b")

        # Pair 4: RUSTFLAGS containing NSH_HOME rpath must stay distinct!
        res_rf_a = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={
                "NSH_HOME": home_a,
                "RUSTFLAGS": f"-C link-arg=-Wl,-rpath,{home_a}/lib",
            },
        )
        self.assertEqual(res_rf_a.returncode, 0, res_rf_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        res_rf_b = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={
                "NSH_HOME": home_b,
                "RUSTFLAGS": f"-C link-arg=-Wl,-rpath,{home_b}/lib",
            },
        )
        self.assertEqual(res_rf_b.returncode, 0, res_rf_b.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            2,
            "RUSTFLAGS containing distinct NSH_HOME operands must miss cache",
        )

        # Pair 5: Rust source literal containing NSH_HOME must stay distinct!
        main_rs = self.wt_a["ws"] / "describe/main.rs"
        main_rs.write_text(f'fn main() {{ println!("{home_a}/lib"); }}\n', encoding="utf-8")
        res_lit_a = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={"NSH_HOME": home_a},
        )
        self.assertEqual(res_lit_a.returncode, 0, res_lit_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 3)

        main_rs.write_text(f'fn main() {{ println!("{home_b}/lib"); }}\n', encoding="utf-8")
        res_lit_b = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={"NSH_HOME": home_b},
        )
        self.assertEqual(res_lit_b.returncode, 0, res_lit_b.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            4,
            "Rust source literal containing distinct NSH_HOME values must miss cache",
        )

    def test_sccache_env_sets_deterministic_uds_disables_incremental_and_handles_existing_wrapper(
        self,
    ):
        fake_sccache = _write_executable(
            self.bin_dir / "sccache",
            f"""#!{sys.executable}
import sys
if sys.argv[1:2] == ["--version"]:
    print("sccache 0.23.0")
    raise SystemExit(0)
if len(sys.argv) >= 3 and sys.argv[2] == "--version":
    print("rustc 1.100.0")
    raise SystemExit(0)
raise SystemExit(0)
""",
        )
        sccache_dir = self.tmp / "shared-sccache"

        # 1) Auto-enabled sccache on cold miss sets deterministic short UDS + CARGO_INCREMENTAL=0
        res1 = self._run_nsh_cargo(
            self.wt_a,
            package="nsh-app-areal-nsh-native-e9ecc04b-describe",
            env_extra={
                "AREAL_NSH_SCCACHE": "",
                "AREAL_DISABLE_SCCACHE": "1",
                "AREAL_WITH_CI_ENV_ACTIVE": "1",
                "SCCACHE_DIR": str(sccache_dir),
            },
        )
        self.assertEqual(res1.returncode, 0, res1.stderr)
        call1 = self._cargo_calls()[-1]
        self.assertEqual(call1["rustc_wrapper"], str(fake_sccache))
        self.assertEqual(call1["sccache_dir"], str(sccache_dir))
        self.assertEqual(call1["cargo_incremental"], "0")
        self.assertIsNotNone(call1["sccache_server_uds"])
        self.assertLessEqual(len(call1["sccache_server_uds"].encode("utf-8")), 96)
        uds_parent = Path(call1["sccache_server_uds"]).parent
        uds_st = uds_parent.lstat()
        self.assertTrue(stat.S_ISDIR(uds_st.st_mode))
        self.assertEqual(stat.S_IMODE(uds_st.st_mode), 0o700)
        if hasattr(os, "getuid"):
            self.assertEqual(uds_st.st_uid, os.getuid())

        # 2) Second worktree with same SCCACHE_DIR gets the EXACT same SCCACHE_SERVER_UDS!
        res2 = self._run_nsh_cargo(
            self.wt_b,
            package="nsh-app-areal-nsh-native-e9ecc04b-test",
            env_extra={
                "AREAL_NSH_SCCACHE": "",
                "AREAL_WITH_CI_ENV_ACTIVE": "1",
                "SCCACHE_DIR": str(sccache_dir),
                "TMPDIR": str(self.tmp / "different-tmpdir"),
            },
        )
        self.assertEqual(res2.returncode, 0, res2.stderr)
        call2 = self._cargo_calls()[-1]
        self.assertEqual(call2["sccache_server_uds"], call1["sccache_server_uds"])
        self.assertEqual(call2["cargo_incremental"], "0")

        # 3) Caller who ALREADY set RUSTC_WRAPPER=sccache still gets UDS + CARGO_INCREMENTAL=0
        res3 = self._run_nsh_cargo(
            self.wt_a,
            package="nsh-app-areal-nsh-native-e9ecc04b-macos-host",
            env_extra={
                "AREAL_NSH_SCCACHE": "",
                "RUSTC_WRAPPER": str(fake_sccache),
                "SCCACHE_DIR": str(sccache_dir),
            },
        )
        self.assertEqual(res3.returncode, 0, res3.stderr)
        call3 = self._cargo_calls()[-1]
        self.assertEqual(call3["rustc_wrapper"], str(fake_sccache))
        self.assertEqual(call3["sccache_server_uds"], call1["sccache_server_uds"])
        self.assertEqual(call3["cargo_incremental"], "0")

        # 4) Explicit SCCACHE_SERVER_PORT is respected (never clobbered by auto UDS)
        res4 = self._run_nsh_cargo(
            self.wt_a,
            package="nsh-app-areal-nsh-native-e9ecc04b-macos-host",
            extra_args=["--features", "isolated-verification"],
            env_extra={
                "AREAL_NSH_SCCACHE": "",
                "RUSTC_WRAPPER": str(fake_sccache),
                "SCCACHE_DIR": str(sccache_dir),
                "SCCACHE_SERVER_PORT": "4299",
            },
        )
        self.assertEqual(res4.returncode, 0, res4.stderr)
        call4 = self._cargo_calls()[-1]
        self.assertEqual(call4["sccache_server_port"], "4299")
        self.assertIsNone(call4["sccache_server_uds"])

    def test_sccache_uds_dir_fails_closed_on_insecure_mode_or_symlink(self):
        import importlib.util

        spec = importlib.util.spec_from_file_location(
            "nsh_test_cache_uds_test", SCRIPTS_DIR / "nsh_test_cache.py"
        )
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        uid = os.getuid() if hasattr(os, "getuid") else 0
        base = self.tmp / "uds-base"
        base.mkdir()
        bad_mode = base / "areal-sccache-badmode"
        bad_mode.mkdir(mode=0o755)
        os.chmod(bad_mode, 0o755)
        self.assertIsNone(mod._ensure_private_uds_dir(base, bad_mode.name, uid))

        real_dir = base / "real-target"
        real_dir.mkdir(mode=0o700)
        os.chmod(real_dir, 0o700)
        sym_dir = base / "areal-sccache-symlink"
        sym_dir.symlink_to(real_dir)
        self.assertIsNone(mod._ensure_private_uds_dir(base, sym_dir.name, uid))

        good_dir = mod._ensure_private_uds_dir(base, "areal-sccache-good", uid)
        self.assertEqual(good_dir, base / "areal-sccache-good")
        st = good_dir.lstat()
        self.assertTrue(stat.S_ISDIR(st.st_mode))
        self.assertEqual(stat.S_IMODE(st.st_mode), 0o700)

    def test_same_target_dir_concurrent_misses_do_not_consume_second_global_build_slot(self):
        # Two concurrent cold misses against the SAME CARGO_TARGET_DIR for DIFFERENT packages
        # (-describe and -test) must serialize on target_dir BEFORE acquiring a global build slot,
        # leaving the 2nd local-cargo.py slot completely free for unrelated heavy builds!
        # Block Build 2's fake Cargo on entry too so removing target serialization reliably fails
        # BOTH the sig2 check AND the slot availability probe.
        sig1_started = self.tmp / "slot-test-build1-started.sig"
        go1_resume = self.tmp / "slot-test-build1-go.sig"
        sig2_started = self.tmp / "slot-test-build2-started.sig"
        go2_resume = self.tmp / "slot-test-build2-go.sig"
        with ThreadPoolExecutor(max_workers=2) as pool:
            try:
                fut1 = pool.submit(
                    self._run_nsh_cargo,
                    self.wt_a,
                    package="nsh-app-areal-nsh-native-e9ecc04b-describe",
                    env_extra={
                        "AREAL_BUILD_SLOTS": "2",
                        "TEST_CARGO_BEFORE_READ_SIGNAL": str(sig1_started),
                        "TEST_CARGO_BEFORE_READ_WAIT": str(go1_resume),
                    },
                )
                deadline = time.monotonic() + 10.0
                while not sig1_started.exists() and time.monotonic() < deadline:
                    time.sleep(0.02)
                self.assertTrue(sig1_started.exists(), "Build 1 never reached Cargo")

                # Launch Build 2 (-test, same CARGO_TARGET_DIR) while Build 1 holds target lock.
                fut2 = pool.submit(
                    self._run_nsh_cargo,
                    self.wt_b,
                    package="nsh-app-areal-nsh-native-e9ecc04b-test",
                    env_extra={
                        "AREAL_BUILD_SLOTS": "2",
                        "TEST_CARGO_BEFORE_READ_SIGNAL": str(sig2_started),
                        "TEST_CARGO_BEFORE_READ_WAIT": str(go2_resume),
                    },
                )
                observe_until = time.monotonic() + 0.35
                while time.monotonic() < observe_until:
                    if sig2_started.exists():
                        break
                    time.sleep(0.02)
                self.assertFalse(
                    sig2_started.exists(),
                    "Build 2 entered Cargo while Build 1 still held the shared target_dir lock",
                )

                # While Build 1 holds Slot 0 and Build 2 is waiting on target_dir lock, Slot 1 MUST
                # remain immediately available for an independent local-cargo.py caller!
                started = time.monotonic()
                probe = subprocess.run(
                    [
                        sys.executable,
                        str(self.wt_a["worktree"] / "scripts/local-cargo.py"),
                        "--lock-exec",
                        "--",
                        sys.executable,
                        "-c",
                        "print('slot-free')",
                    ],
                    env=self._env(AREAL_BUILD_SLOTS="2"),
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                probe_elapsed = time.monotonic() - started
                self.assertFalse(
                    sig2_started.exists(),
                    "Build 2 reached Cargo before Build 1 released the target_dir lock",
                )

                # Release Build 1; Build 2 must then acquire target_dir lock and enter Cargo.
                go1_resume.write_text("go\n", encoding="utf-8")
                res1 = fut1.result(timeout=20)
                deadline2 = time.monotonic() + 10.0
                while not sig2_started.exists() and time.monotonic() < deadline2:
                    time.sleep(0.02)
                self.assertTrue(
                    sig2_started.exists(),
                    "Build 2 never entered Cargo after Build 1 released the target_dir lock",
                )
                go2_resume.write_text("go\n", encoding="utf-8")
                res2 = fut2.result(timeout=20)
            finally:
                go1_resume.write_text("go\n", encoding="utf-8")
                go2_resume.write_text("go\n", encoding="utf-8")

        self.assertEqual(probe.returncode, 0, probe.stdout + probe.stderr)
        self.assertIn("slot-free", probe.stdout)
        self.assertLess(
            probe_elapsed,
            2.0,
            f"second global build slot was hogged by waiting nsh-cargo ({probe_elapsed:.2f}s)",
        )
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(len(self._cargo_calls()), 2)

    def test_preheld_build_lock_skips_target_lock_without_deadlock(self):
        # Actively hold the target_dir lock from a second process and verify that a caller with
        # _AREAL_BUILD_LOCK_HELD=1 skips target_dir lock acquisition without blocking or deadlocking.
        self.shared_target.mkdir(parents=True, exist_ok=True)
        lock_file = self.shared_target / ".nsh-test-cache-target-build.lock"
        ready_sig = self.tmp / "target-holder-ready.sig"
        stop_sig = self.tmp / "target-holder-stop.sig"
        holder_code = textwrap.dedent(
            """\
            import fcntl, os, pathlib, sys, time
            lock_path, ready_path, stop_path = sys.argv[1:4]
            fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
            fcntl.flock(fd, fcntl.LOCK_EX)
            pathlib.Path(ready_path).write_text("held\\n", encoding="utf-8")
            deadline = time.monotonic() + 20.0
            while not pathlib.Path(stop_path).exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)
            """
        )
        holder = subprocess.Popen(
            [sys.executable, "-c", holder_code, str(lock_file), str(ready_sig), str(stop_sig)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            deadline = time.monotonic() + 5.0
            while not ready_sig.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(ready_sig.exists(), "target lock holder process never acquired lock")
            self.assertIsNone(holder.poll(), "target lock holder exited unexpectedly")

            res = self._run_nsh_cargo(
                self.wt_a,
                package="nsh-app-areal-nsh-native-e9ecc04b-describe",
                env_extra={"AREAL_BUILD_SLOTS": "1", "_AREAL_BUILD_LOCK_HELD": "1"},
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(len(self._cargo_calls()), 1)
            self.assertIsNone(
                holder.poll(),
                "target lock holder should still be alive while preheld build succeeded",
            )
        finally:
            stop_sig.write_text("stop\n", encoding="utf-8")
            try:
                holder.wait(timeout=5)
            except subprocess.TimeoutExpired:
                holder.kill()
                holder.wait(timeout=5)
            if holder.stdout:
                holder.stdout.close()
            if holder.stderr:
                holder.stderr.close()


if __name__ == "__main__":
    unittest.main()
