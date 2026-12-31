"""Cross-worktree NSH native test binary cache and /tmp CARGO_TARGET_DIR guard tests."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import errno
import hashlib
import importlib.util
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

    # NSH native extension + patches + metadata
    ext = nsh_root / "ext/areal-nsh-native"
    (ext / "src").mkdir(parents=True, exist_ok=True)
    (ext / "Cargo.toml").write_text(
        '[package]\nname = "areal-nsh-native"\nversion = "0.1.0"\n', encoding="utf-8"
    )
    (ext / "Cargo.lock").write_text("# ext lock\nversion = 4\n", encoding="utf-8")
    (ext / "src/lib.rs").write_text(
        'pub fn native_hello() -> &\'static str { "v1" }\n', encoding="utf-8"
    )
    patches = nsh_root / "patches"
    patches.mkdir(parents=True, exist_ok=True)
    (patches / "nsh-platform-macos-0.12.0.patch").write_text(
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
            """\
            [workspace]
            resolver = "3"
            members = ["hack", "describe", "test", "macos-host"]
            [patch.crates-io]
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

    # Minimal schemas dir for ext/areal-nsh-native include_str! vector tracking
    schemas_dir = worktree_root / "schemas"
    schemas_dir.mkdir(parents=True, exist_ok=True)
    (schemas_dir / "client-state-contract-vectors.json").write_text(
        '{"version": 1}\n', encoding="utf-8"
    )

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
    @staticmethod
    def _cleanup_tempdir(tmp: tempfile.TemporaryDirectory[str]) -> None:
        root = Path(tmp.name)

        def _make_writable(func, path, _exc_info):
            try:
                p = Path(path)
                if p.parent.exists():
                    os.chmod(p.parent, stat.S_IMODE(p.parent.lstat().st_mode) | 0o700)
                if not p.is_symlink() and p.exists():
                    mode = stat.S_IMODE(p.lstat().st_mode)
                    os.chmod(p, mode | (0o700 if p.is_dir() else 0o600))
                func(path)
            except OSError:
                pass

        for attempt in range(5):
            if not root.exists():
                break
            try:
                shutil.rmtree(root, onerror=_make_writable)
                break
            except OSError as exc:
                if exc.errno not in (errno.ENOTEMPTY, errno.EBUSY) or attempt == 4:
                    raise
                time.sleep(0.05 * (attempt + 1))
        tmp.cleanup()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="areal-nsh-test-cache-")
        self.addCleanup(self._cleanup_tempdir, tmp)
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
        (self.platform_source / "Cargo.toml").write_text(
            '[package]\nname = "nsh-platform-macos"\n', encoding="utf-8"
        )
        (self.platform_source / "src/lib.rs").write_text("pub fn macos() {}\n", encoding="utf-8")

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
    print("nsh 0.12.0 (test)")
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
elif sub == "check":
    if os.environ.get("TEST_CARGO_CHECK_FAIL") == "1":
        print("simulated rustc check failure", file=sys.stderr)
        raise SystemExit(101)
    raise SystemExit(0)
elif sub == "test":
    manifest = pathlib.Path(opt("--manifest-path"))
    target_dir = pathlib.Path(os.environ["CARGO_TARGET_DIR"])
    out_dir = target_dir / "debug" / "deps"
    out_dir.mkdir(parents=True, exist_ok=True)
    exe = out_dir / "areal_nsh_native-testbin"
    run_log = os.environ.get("TEST_EXT_RUN_LOG", "")
    fail_flag = os.environ.get("TEST_EXT_BIN_FAIL", "0")
    ext_src = manifest.parent / "src/lib.rs"
    src_hash = hashlib.sha256(ext_src.read_bytes()).hexdigest()[:12]
    body = (
        f"#!{{sys.executable}}\\n"
        "import os, pathlib, sys\\n"
        f"src_hash = {{src_hash!r}}\\n"
        "log_path = os.environ.get('TEST_EXT_RUN_LOG', '')\\n"
        "if log_path:\\n"
        "    with open(log_path, 'a', encoding='utf-8') as fh:\\n"
        "        fh.write(f'ran src={{src_hash}} cwd={{os.getcwd()}}' + chr(10))\\n"
        "if os.environ.get('TEST_EXT_BIN_FAIL') == '1':\\n"
        "    raise SystemExit(42)\\n"
        "print(f'ok src={{src_hash}}')\\n"
    )
    exe.write_text(body, encoding="utf-8")
    exe.chmod(0o755)
    if "--no-run" in args:
        msg = {{
            "reason": "compiler-artifact",
            "package_id": f"path+file://{{manifest.parent}}#areal-nsh-native@0.1.0",
            "manifest_path": str(manifest),
            "target": {{
                "kind": ["lib"],
                "crate_types": ["lib"],
                "name": "areal-nsh-native",
                "src_path": str(ext_src),
                "edition": "2024",
            }},
            "profile": {{"opt_level": "0", "debuginfo": 2, "test": True}},
            "features": [],
            "filenames": [str(exe)],
            "executable": str(exe),
            "fresh": False,
        }}
        print(json.dumps(msg))
        print(json.dumps({{"reason": "build-finished", "success": True}}))
        sys.stdout.flush()
    else:
        import subprocess as _sp
        raise SystemExit(_sp.run([str(exe)]).returncode)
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
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_SYSTEM": os.devnull,
            "CI": "",
            "GITHUB_ACTIONS": "",
        }
        env.update(extra)
        return env

    def _git_env(self) -> dict[str, str]:
        """Return an isolated git environment immune to host ~/.gitconfig trace2/fsmonitor hooks."""
        self.home.mkdir(parents=True, exist_ok=True)
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(
            {
                "HOME": str(self.home),
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": os.devnull,
                "GIT_CONFIG_SYSTEM": os.devnull,
                "GIT_TERMINAL_PROMPT": "0",
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "test@example.com",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "test@example.com",
            }
        )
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
        patch_file = self.wt_a["patches"] / "nsh-platform-macos-0.12.0.patch"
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
            #    exact same destination path. Key A MUST complete immediately WITHOUT blocking on
            #    Key B's cold build, AND Key B MUST detect the concurrent overwrite and perform a
            #    fail-closed warm relink so Key B's cache entry is NEVER poisoned by Key A!
            hit_started = time.monotonic()
            fut_a = pool.submit(
                self._run_nsh_cargo,
                self.wt_a,
                package=pkg,
                env_extra={"RUSTFLAGS": "-Cdebug-assertions=yes", "TEST_BUILD_NONCE": "keyA-hit"},
            )
            res_a2 = fut_a.result(timeout=5)
            hit_elapsed = time.monotonic() - hit_started
            self.assertLess(
                hit_elapsed,
                3.0,
                f"Key A cache hit blocked on Key B cold build ({hit_elapsed:.2f}s)",
            )
            # Only release Key B AFTER Key A has already finished!
            go_resume.write_text("go\n", encoding="utf-8")
            res_b1 = fut_b.result(timeout=20)

        self.assertEqual(res_b1.returncode, 0, res_b1.stderr)
        self.assertEqual(res_a2.returncode, 0, res_a2.stderr)
        # Key A's second run was a pure cache hit (0 cargo calls); Key B ran 1 initial build +
        # 1 fail-closed warm relink after detecting Key A wrote to the shared destination path.
        calls_after = self._cargo_calls()
        self.assertEqual(len(calls_after), 3, f"expected 1(A)+1(B)+1(B relink), got {calls_after}")

        # 4) Subsequent Key B hit MUST materialize Key B's own binary (NOT Key A's)!
        res_b2 = self._run_nsh_cargo(
            self.wt_b,
            package=pkg,
            env_extra={"RUSTFLAGS": "-Cdebug-assertions=no", "TEST_BUILD_NONCE": "keyB-hit"},
        )
        self.assertEqual(res_b2.returncode, 0, res_b2.stderr)
        self.assertEqual(len(self._cargo_calls()), 3, "Key B second run must be a cache hit")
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

            # 3) Concurrent Key A hit from cache A MUST complete immediately without HOL blocking
            #    on Key B's compile, AND Key B MUST detect the cross-root write via target-dir state.
            fut_a = pool.submit(
                self._run_nsh_cargo,
                self.wt_a,
                package=pkg,
                env_extra={"RUSTFLAGS": "-Cdebug-assertions=yes", "TEST_BUILD_NONCE": "keyA-hit"},
            )
            res_a2 = fut_a.result(timeout=5)
            go_resume.write_text("go\n", encoding="utf-8")
            res_b1 = fut_b.result(timeout=20)

        self.assertEqual(res_b1.returncode, 0, res_b1.stderr)
        self.assertEqual(res_a2.returncode, 0, res_a2.stderr)
        self.assertEqual(len(self._cargo_calls()), 3)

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
        self.assertEqual(len(self._cargo_calls()), 3)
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
            / "registry/cache/index.crates.io-1949cf8c6b5b557f/nsh-platform-macos-0.12.0.crate"
        )
        fake_patch_archive.parent.mkdir(parents=True, exist_ok=True)
        # Prepare a matching patch crate for nsh.sh
        import tarfile

        src_dir = self.tmp / "nsh-platform-macos-0.12.0"
        (src_dir / "src").mkdir(parents=True)
        (src_dir / "src/lib.rs").write_text("old\n", encoding="utf-8")
        (src_dir / "Cargo.toml").write_text("[package]\n", encoding="utf-8")
        (self.wt_a["patches"] / "nsh-platform-macos-0.12.0.patch").write_text(
            "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-old\n+new\n",
            encoding="utf-8",
        )
        with tarfile.open(fake_patch_archive, "w:gz") as tar:
            tar.add(src_dir, arcname="nsh-platform-macos-0.12.0")
        nsh_sh = self.wt_a["nsh_sh"]
        nsh_sh.write_text(
            nsh_sh.read_text(encoding="utf-8").replace(
                "67dfc24b591cf9f1dd1f1cf3e2163d8600b4bdcdac1e885a100ee53ceff385d0",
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
        git_env = self._git_env()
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
        nsh_home_a = self.tmp / "nsh-home-bins/0.12.0"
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

    def test_git_archive_temp_dir_and_env_invariance_hit_worktree_cache(self):
        """Item 245(1a): identical-Rust git-archive non-git temp dir, different CARGO_BUILD_JOBS,
        temp AREAL_*_HOME, different umask modes, and external crate tests/ with CARGO_MANIFEST_DIR
        must produce the EXACT same digest and hit cache with 0 cargo calls."""
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        primary_root = self.tmp / "git-primary-arch"
        archive_root = self.tmp / "pr702-review.6fvAfl"
        primary_root.mkdir()
        git_env = self._git_env()
        subprocess.run(
            ["git", "init", "-b", "main"],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        (primary_root / ".gitkeep").write_text("init\n", encoding="utf-8")
        subprocess.run(["git", "add", ".gitkeep"], cwd=primary_root, env=git_env, check=True)
        subprocess.run(
            ["git", "commit", "-m", "init"],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        linked_root = self.tmp / "git-linked-arch"
        subprocess.run(
            ["git", "worktree", "add", "-b", "wt-arch", str(linked_root)],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        wt_git = _create_worktree_fixture(
            linked_root, platform_source=self.platform_source, fake_bin=self.bin_dir
        )
        wt_archive = _create_worktree_fixture(
            archive_root, platform_source=self.platform_source, fake_bin=self.bin_dir
        )
        # Confirm archive_root has NO .git directory/file (true git-archive temp dir).
        self.assertFalse((archive_root / ".git").exists())

        # Simulate umask 0002 vs 0022 difference (0664 vs 0644) on Rust source file.
        os.chmod(wt_archive["ext"] / "src/lib.rs", 0o664)
        os.chmod(wt_git["ext"] / "src/lib.rs", 0o644)

        # Simulate nsh-longbridge in two distinct NSH_HOME trees, including tests/*.rs containing
        # CARGO_MANIFEST_DIR and nested embed/Cargo.toml + embed/build.rs (not compiled as [lib]).
        nsh_home_a = self.tmp / "arch-nsh-home-bins/0.11.1"
        nsh_home_b = self.tmp / "arch-nsh-home-dot-nsh"
        for nh in (nsh_home_a, nsh_home_b):
            lb = nh / "nshms/github.com/longbridge/nsh-longbridge/dd2ea6f53091"
            (lb / "src").mkdir(parents=True)
            (lb / "tests").mkdir(parents=True)
            (lb / "embed/src").mkdir(parents=True)
            (lb / "Cargo.toml").write_text(
                '[package]\nname = "nsh-longbridge"\nversion = "0.1.0"\n', encoding="utf-8"
            )
            (lb / "src/lib.rs").write_text("pub fn lb() {}\n", encoding="utf-8")
            (lb / "tests/tooltip.rs").write_text(
                'fn t() { let _ = env!("CARGO_MANIFEST_DIR"); let _ = include_str!("../Cargo.toml"); }\n',
                encoding="utf-8",
            )
            (lb / "embed/Cargo.toml").write_text(
                '[package]\nname = "embed"\nversion = "0.1.0"\nbuild = "build.rs"\n',
                encoding="utf-8",
            )
            (lb / "embed/build.rs").write_text("fn main() {}\n", encoding="utf-8")
            (lb / "embed/src/lib.rs").write_text("pub fn e() {}\n", encoding="utf-8")

        for wt, nh in ((wt_git, nsh_home_a), (wt_archive, nsh_home_b)):
            lb_manifest = wt["ws"] / "app-crates/nsh-longbridge/Cargo.toml"
            lb_manifest.parent.mkdir(parents=True, exist_ok=True)
            lb_dir = nh / "nshms/github.com/longbridge/nsh-longbridge/dd2ea6f53091"
            lb_manifest.write_text(
                textwrap.dedent(
                    f"""\
                    # Generated by nsh from {lb_dir / "Cargo.toml"}: do not edit.
                    [package]
                    name = "nsh-longbridge"
                    version = "0.1.0"
                    [lib]
                    name = "nsh_longbridge"
                    path = "{lb_dir / "src/lib.rs"}"
                    """
                ),
                encoding="utf-8",
            )
            ws_toml = wt["ws"] / "Cargo.toml"
            ws_toml.write_text(
                ws_toml.read_text(encoding="utf-8")
                + f'nsh-longbridge = {{ path = "{lb_manifest.parent}" }}\n',
                encoding="utf-8",
            )
            desc_toml = wt["ws"] / "describe/Cargo.toml"
            desc_toml.write_text(
                desc_toml.read_text(encoding="utf-8")
                + f'app_nsh_longbridge = {{ package = "nsh-longbridge", path = "{lb_manifest.parent}" }}\n',
                encoding="utf-8",
            )

        linker_primary = _write_executable(
            primary_root / ".agents/scripts/local-linker-wrapper.sh",
            '#!/bin/sh\nexec /usr/bin/cc "$@"\n',
        )
        linker_linked = _write_executable(
            linked_root / ".agents/scripts/local-linker-wrapper.sh",
            '#!/bin/sh\nexec /usr/bin/cc "$@"\n',
        )

        # 1) Warm cache from linked git worktree
        res_git = self._run_nsh_cargo(
            wt_git,
            package=pkg,
            env_extra={
                "NSH_HOME": str(nsh_home_a),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_linked),
                "CARGO_PROFILE_DEV_STRIP": "none",
                "CARGO_BUILD_JOBS": "8",
                "AREAL_CORE_HOME": str(self.tmp / "home-a"),
                "AREAL_HARNESS_HOME": str(self.tmp / "harness-a"),
            },
        )
        self.assertEqual(res_git.returncode, 0, res_git.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)
        self.assertEqual(self._cargo_calls()[-1]["linker"], str(linker_primary.resolve()))

        # 2) Run from non-git git-archive temp dir with different CARGO_BUILD_JOBS, different
        #    AREAL_*_HOME, different NSH_HOME, and either primary OR linked linker path -> MUST HIT!
        for linker_path in (linker_primary, linker_linked):
            res_arch = self._run_nsh_cargo(
                wt_archive,
                package=pkg,
                env_extra={
                    "NSH_HOME": str(nsh_home_b),
                    "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_path),
                    "CARGO_PROFILE_DEV_STRIP": "none",
                    "CARGO_BUILD_JOBS": "2",
                    "AREAL_CORE_HOME": str(self.tmp / "home-b"),
                    "AREAL_GUI_USER_DATA": str(self.tmp / "gui-b"),
                    "AREAL_HARNESS_SERVICE_HOME": str(self.tmp / "svc-b"),
                    "AREAL_HARNESS_HOME": str(self.tmp / "harness-b"),
                    "TMPDIR": str(self.tmp / "alt-tmp"),
                },
            )
            self.assertEqual(res_arch.returncode, 0, res_arch.stderr)
            self.assertEqual(
                len(self._cargo_calls()),
                1,
                f"git-archive temp dir with linker={linker_path} must hit worktree cache (0 cargo)",
            )

    def test_cache_hit_not_blocked_by_concurrent_different_digest_cold_compile(self):
        """Item 245(1b): a multi-minute cache-miss Cargo build for Digest B MUST NOT hold dest.lock
        across compilation and block a <10ms cache-hit restore for Digest A."""
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        exe_path = self.shared_target / "debug" / pkg

        # 1) Warm Digest A into cache
        res_a1 = self._run_nsh_cargo(
            self.wt_a,
            package=pkg,
            env_extra={"RUSTFLAGS": "-Cdebug-assertions=yes", "TEST_BUILD_NONCE": "digestA"},
        )
        self.assertEqual(res_a1.returncode, 0, res_a1.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        # 2) Start Digest B cold miss and pause BEFORE Cargo even starts compiling (simulating
        #    a 5m11s cold compile in flight!).
        sig_compiling = self.tmp / "b-compiling.sig"
        go_finish_compile = self.tmp / "b-finish-compile.go"
        with ThreadPoolExecutor(max_workers=2) as pool:
            try:
                fut_b = pool.submit(
                    self._run_nsh_cargo,
                    self.wt_b,
                    package=pkg,
                    env_extra={
                        "RUSTFLAGS": "-Cdebug-assertions=no",
                        "TEST_BUILD_NONCE": "digestB",
                        "TEST_CARGO_BEFORE_READ_SIGNAL": str(sig_compiling),
                        "TEST_CARGO_BEFORE_READ_WAIT": str(go_finish_compile),
                    },
                )
                deadline = time.monotonic() + 10.0
                while not sig_compiling.exists() and time.monotonic() < deadline:
                    time.sleep(0.02)
                self.assertTrue(sig_compiling.exists(), "Digest B never reached Cargo compile")

                # 3) While Digest B is paused mid-compile, run TWO concurrent Digest A cache hits!
                #    Both MUST finish immediately without waiting for go_finish_compile!
                hit_started = time.monotonic()
                hit_futs = [
                    pool.submit(
                        self._run_nsh_cargo,
                        self.wt_a,
                        package=pkg,
                        env_extra={
                            "RUSTFLAGS": "-Cdebug-assertions=yes",
                            "TEST_BUILD_NONCE": "digestA-hit",
                        },
                    )
                    for _ in range(2)
                ]
                hit_results = [f.result(timeout=5) for f in hit_futs]
                hit_elapsed = time.monotonic() - hit_started

                self.assertFalse(
                    fut_b.done(),
                    "Digest B should still be compiling while Digest A cache hits finished",
                )
                for hres in hit_results:
                    self.assertEqual(hres.returncode, 0, hres.stderr)
                self.assertLess(
                    hit_elapsed,
                    3.0,
                    f"cache hits suffered HOL blocking behind cold compile ({hit_elapsed:.2f}s)",
                )
                self.assertIn("nonce=digestA", self._run_built_exe(exe_path))

                # 4) Release Digest B compile; it must finish cleanly and publish Digest B!
                go_finish_compile.write_text("go\n", encoding="utf-8")
                res_b = fut_b.result(timeout=20)
                self.assertEqual(res_b.returncode, 0, res_b.stderr)
            finally:
                go_finish_compile.write_text("go\n", encoding="utf-8")

        # 5) Verify Digest B cached cleanly without corruption or Digest A poisoning!
        calls_before_b_hit = len(self._cargo_calls())
        res_b2 = self._run_nsh_cargo(
            self.wt_b,
            package=pkg,
            env_extra={"RUSTFLAGS": "-Cdebug-assertions=no", "TEST_BUILD_NONCE": "digestB-hit"},
        )
        self.assertEqual(res_b2.returncode, 0, res_b2.stderr)
        self.assertEqual(len(self._cargo_calls()), calls_before_b_hit)
        b_out = self._run_built_exe(exe_path)
        self.assertIn("nonce=digestB", b_out)
        self.assertIn("rf=-Cdebug-assertions=no", b_out)

    def test_sccache_forces_incremental_zero_and_canonicalizes_linker_from_non_git_dir(self):
        """Item 245(2): sccache miss env must override inherited CARGO_INCREMENTAL=1 to 0 and
        canonicalize linked-worktree linker paths even when invoked from a non-git temp dir."""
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
        primary_root = self.tmp / "scc-primary"
        linked_root = self.tmp / "scc-linked"
        archive_root = self.tmp / "scc-archive-temp"
        primary_root.mkdir()
        git_env = self._git_env()
        subprocess.run(
            ["git", "init", "-b", "main"],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        (primary_root / ".gitkeep").write_text("init\n", encoding="utf-8")
        subprocess.run(["git", "add", ".gitkeep"], cwd=primary_root, env=git_env, check=True)
        subprocess.run(
            ["git", "commit", "-m", "init"],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["git", "worktree", "add", "-b", "wt-scc", str(linked_root)],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        wt_archive = _create_worktree_fixture(
            archive_root, platform_source=self.platform_source, fake_bin=self.bin_dir
        )
        linker_primary = _write_executable(
            primary_root / ".agents/scripts/local-linker-wrapper.sh",
            '#!/bin/sh\nexec /usr/bin/cc "$@"\n',
        )
        linker_linked = _write_executable(
            linked_root / ".agents/scripts/local-linker-wrapper.sh",
            '#!/bin/sh\nexec /usr/bin/cc "$@"\n',
        )
        sccache_dir = self.tmp / "sccache-shared"

        res = self._run_nsh_cargo(
            wt_archive,
            package="nsh-app-areal-nsh-native-e9ecc04b-describe",
            env_extra={
                "AREAL_NSH_SCCACHE": "",
                "AREAL_DISABLE_SCCACHE": "1",
                "AREAL_WITH_CI_ENV_ACTIVE": "1",
                "CARGO_INCREMENTAL": "1",
                "SCCACHE_DIR": str(sccache_dir),
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER": str(linker_linked),
            },
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        call = self._cargo_calls()[-1]
        self.assertEqual(call["rustc_wrapper"], str(fake_sccache))
        self.assertEqual(
            call["cargo_incremental"],
            "0",
            "CARGO_INCREMENTAL=1 must be forced to 0 when sccache is enabled",
        )
        self.assertEqual(
            call["linker"],
            str(linker_primary.resolve()),
            "non-git archive dir must still canonicalize linked-worktree linker to primary",
        )
        self.assertIsNotNone(call["sccache_server_uds"])

    def test_ext_areal_nsh_native_check_and_test_caching_with_zero_coverage_loss(self):
        """Item 245(3): ext/areal-nsh-native cargo check --all-targets and cargo test must hit
        content-addressed caches across worktrees, ALWAYS execute cached test binaries on hit,
        enable sccache on miss, and invalidate fail-closed on Rust/schema/doctest changes."""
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
        sccache_dir = self.tmp / "ext-sccache"
        ext_run_log = self.tmp / "ext-test-runs.log"

        def run_ext(wt: dict[str, Path], subargs: list[str], extra: dict[str, str] | None = None):
            manifest = wt["ext"] / "Cargo.toml"
            cmd = [
                sys.executable,
                str(wt["nsh_cargo"]),
                *subargs,
                "--manifest-path",
                str(manifest),
            ]
            env = self._env(
                AREAL_NSH_SCCACHE="",
                AREAL_WITH_CI_ENV_ACTIVE="1",
                SCCACHE_DIR=str(sccache_dir),
                TEST_EXT_RUN_LOG=str(ext_run_log),
            )
            if extra:
                env.update(extra)
            return subprocess.run(
                cmd, cwd=wt["nsh_root"], env=env, capture_output=True, text=True, timeout=20
            )

        # 1) Failing `cargo check` must NEVER be cached!
        res_fail = run_ext(self.wt_a, ["check", "--all-targets"], {"TEST_CARGO_CHECK_FAIL": "1"})
        self.assertEqual(res_fail.returncode, 101)
        self.assertEqual(len(self._cargo_calls()), 1)
        self.assertEqual(self._cargo_calls()[-1]["rustc_wrapper"], str(fake_sccache))
        self.assertEqual(self._cargo_calls()[-1]["cargo_incremental"], "0")

        # 2) Passing `cargo check --all-targets` in wt_a populates cache; wt_b HITS with 0 cargo!
        res_chk_a = run_ext(self.wt_a, ["check", "--all-targets"])
        self.assertEqual(res_chk_a.returncode, 0, res_chk_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 2)

        res_chk_b = run_ext(self.wt_b, ["check", "--all-targets"])
        self.assertEqual(res_chk_b.returncode, 0, res_chk_b.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 2, "wt_b cargo check --all-targets must hit cache (0 cargo)"
        )

        # 3) Editing schemas/client-state-contract-vectors.json MUST invalidate ext check cache!
        (self.wt_b["worktree"] / "schemas/client-state-contract-vectors.json").write_text(
            '{"version": 2}\n', encoding="utf-8"
        )
        res_chk_b2 = run_ext(self.wt_b, ["check", "--all-targets"])
        self.assertEqual(res_chk_b2.returncode, 0, res_chk_b2.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 3, "schema vector change must invalidate ext check cache"
        )
        # Restore schema for test caching checks below.
        (self.wt_b["worktree"] / "schemas/client-state-contract-vectors.json").write_text(
            '{"version": 1}\n', encoding="utf-8"
        )

        # 4) `cargo test --locked` in wt_a compiles once via --no-run & executes test binary!
        res_tst_a = run_ext(self.wt_a, ["test", "--locked"])
        self.assertEqual(res_tst_a.returncode, 0, res_tst_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 4)
        self.assertEqual(self._cargo_calls()[-1]["sub"], "test")
        self.assertIn("--no-run", self._cargo_calls()[-1]["args"])
        self.assertEqual(self._cargo_calls()[-1]["rustc_wrapper"], str(fake_sccache))
        self.assertEqual(len(ext_run_log.read_text(encoding="utf-8").splitlines()), 1)

        # 5) `cargo test --locked` in wt_b HITS cache (0 cargo calls!) AND STILL EXECUTES binary!
        res_tst_b = run_ext(self.wt_b, ["test", "--locked"])
        self.assertEqual(res_tst_b.returncode, 0, res_tst_b.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 4, "wt_b cargo test must hit compiled binary cache (0 cargo)"
        )
        self.assertEqual(
            len(ext_run_log.read_text(encoding="utf-8").splitlines()),
            2,
            "cached test binary MUST still execute on cache hit (zero coverage loss)",
        )

        # 6) Runtime failure in cached test binary MUST still fail loudly (exit 42)!
        res_tst_fail = run_ext(self.wt_b, ["test", "--locked"], {"TEST_EXT_BIN_FAIL": "1"})
        self.assertEqual(res_tst_fail.returncode, 42)
        self.assertEqual(len(self._cargo_calls()), 4)

        # 7) Adding a doctest fence in ext/areal-nsh-native/src/lib.rs fails closed to real cargo!
        lib_rs = self.wt_b["ext"] / "src/lib.rs"
        lib_rs.write_text(
            "/// ```\n/// assert_eq!(1, 1);\n/// ```\npub fn native_hello() {}\n",
            encoding="utf-8",
        )
        res_doctest = run_ext(self.wt_b, ["test", "--locked"])
        self.assertEqual(res_doctest.returncode, 0, res_doctest.stderr)
        self.assertEqual(
            len(self._cargo_calls()), 5, "doctest fence must fail closed to real cargo test"
        )
        self.assertNotIn("--no-run", self._cargo_calls()[-1]["args"])

    def test_nsh_sh_bootstraps_ci_env_in_non_git_archive_from_caller_worktree(self):
        """Item 245(1a+2): nsh.sh invoked in a non-git archive dir from a caller git worktree
        must discover canonical with-ci-env.sh instead of silently dropping linker/strip/jobs."""
        primary_root = self.tmp / "boot-primary"
        archive_root = self.tmp / "boot-archive"
        primary_root.mkdir()
        git_env = self._git_env()
        subprocess.run(
            ["git", "init", "-b", "main"],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        (primary_root / ".gitkeep").write_text("init\n", encoding="utf-8")
        subprocess.run(["git", "add", ".gitkeep"], cwd=primary_root, env=git_env, check=True)
        subprocess.run(
            ["git", "commit", "-m", "init"],
            cwd=primary_root,
            env=git_env,
            check=True,
            capture_output=True,
        )
        ci_env_script = _write_executable(
            primary_root / ".agents/scripts/with-ci-env.sh",
            "export AREAL_BOOTSTRAPPED_FROM_PRIMARY=yes\nexport AREAL_WITH_CI_ENV_ACTIVE=1\n",
        )
        self.assertTrue(ci_env_script.is_file())
        wt_archive = _create_worktree_fixture(
            archive_root, platform_source=self.platform_source, fake_bin=self.bin_dir
        )
        self.assertFalse((archive_root / ".git").exists())

        # Override fake nsh to also print AREAL_BOOTSTRAPPED_FROM_PRIMARY
        linux_bin = self._uname_stub_dir("Linux")
        _write_executable(
            linux_bin / "nsh",
            f"""#!{sys.executable}
import os
print("BOOT=" + os.environ.get("AREAL_BOOTSTRAPPED_FROM_PRIMARY", "no"))
""",
        )
        env = self._env()
        env["PATH"] = f"{linux_bin}:{env['PATH']}"
        # Invoke archive's nsh.sh with cwd = primary_root (a git worktree!)
        res = subprocess.run(
            ["bash", str(wt_archive["nsh_sh"]), "check", "."],
            cwd=primary_root,
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("BOOT=yes", res.stdout)

    def _load_cache_module(self):
        spec = importlib.util.spec_from_file_location(
            "nsh_test_cache_under_test", SCRIPTS_DIR / "nsh_test_cache.py"
        )
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    def test_rustc_binary_identity_in_main_and_ext_cache_keys(self):
        """PR #706 P1-1: distinct RUSTC / CARGO_BUILD_RUSTC binaries emitting identical
        --version --verbose MUST produce different digests in both main and ext cache keys,
        while the same compiler binary across worktrees/checkouts produces the SAME digest."""
        mod = self._load_cache_module()
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        version_body = f"""#!{sys.executable}
import sys
if "--version" in sys.argv:
    print("rustc 1.100.0 (identical-commit 2026-11-09)")
    if "--verbose" in sys.argv:
        print("binary: rustc")
        print("commit-hash: identical-commit")
        print("host: aarch64-apple-darwin")
        print("release: 1.100.0")
    raise SystemExit(0)
raise SystemExit(0)
"""
        wrapper_a = _write_executable(
            self.tmp / "compilers/wrapper-a/rustc",
            version_body + "# variant-a\n",
        )
        wrapper_b = _write_executable(
            self.tmp / "compilers/wrapper-b/rustc",
            version_body + "# variant-b\n",
        )

        # 1) Direct digest checks on main cache key & ext cache key (check + test)
        main_parsed = mod.parse_build_invocation(
            ["build", "--manifest-path", str(self.wt_a["manifest"]), "-p", pkg]
        )
        assert main_parsed is not None
        ext_manifest_a = self.wt_a["ext"] / "Cargo.toml"
        ext_manifest_b = self.wt_b["ext"] / "Cargo.toml"
        ext_check_parsed = mod.parse_ext_invocation(
            ["check", "--all-targets", "--manifest-path", str(ext_manifest_a)],
            ext_manifest_a,
        )
        ext_test_parsed = mod.parse_ext_invocation(
            ["test", "--locked", "--manifest-path", str(ext_manifest_a)],
            ext_manifest_a,
        )
        assert ext_check_parsed is not None and ext_test_parsed is not None

        def main_key(wt: dict[str, Path], **extra: str) -> str:
            return mod.compute_cache_key(
                nsh_root=wt["nsh_root"],
                workspace=wt["manifest"].parent,
                platform_source=self.platform_source,
                parsed=main_parsed,
                env=self._env(**extra),
                cwd=wt["nsh_root"],
            )

        def ext_key(wt: dict[str, Path], parsed_ext: dict, **extra: str) -> str:
            manifest = wt["ext"] / "Cargo.toml"
            digest, _ = mod._compute_ext_cache_state(
                nsh_root=wt["nsh_root"],
                manifest=manifest,
                parsed=parsed_ext,
                env=self._env(**extra),
                cwd=wt["nsh_root"],
            )
            return digest

        # Distinct RUSTC wrappers with identical --version --verbose -> DIFFERENT digests
        self.assertNotEqual(
            main_key(self.wt_a, RUSTC=str(wrapper_a)),
            main_key(self.wt_a, RUSTC=str(wrapper_b)),
        )
        self.assertNotEqual(
            ext_key(self.wt_a, ext_check_parsed, RUSTC=str(wrapper_a)),
            ext_key(self.wt_a, ext_check_parsed, RUSTC=str(wrapper_b)),
        )
        self.assertNotEqual(
            ext_key(self.wt_a, ext_test_parsed, RUSTC=str(wrapper_a)),
            ext_key(self.wt_a, ext_test_parsed, RUSTC=str(wrapper_b)),
        )

        # Distinct CARGO_BUILD_RUSTC wrappers -> DIFFERENT digests
        self.assertNotEqual(
            main_key(self.wt_a, CARGO_BUILD_RUSTC=str(wrapper_a)),
            main_key(self.wt_a, CARGO_BUILD_RUSTC=str(wrapper_b)),
        )
        self.assertNotEqual(
            ext_key(self.wt_a, ext_check_parsed, CARGO_BUILD_RUSTC=str(wrapper_a)),
            ext_key(self.wt_a, ext_check_parsed, CARGO_BUILD_RUSTC=str(wrapper_b)),
        )

        # Distinct PATH-resolved rustc binaries -> DIFFERENT digests
        base_path = self._env()["PATH"]
        self.assertNotEqual(
            main_key(self.wt_a, PATH=f"{wrapper_a.parent}:{base_path}"),
            main_key(self.wt_a, PATH=f"{wrapper_b.parent}:{base_path}"),
        )
        self.assertNotEqual(
            ext_key(self.wt_a, ext_test_parsed, PATH=f"{wrapper_a.parent}:{base_path}"),
            ext_key(self.wt_a, ext_test_parsed, PATH=f"{wrapper_b.parent}:{base_path}"),
        )

        # Cross-checkout path invariance: SAME compiler from wt_a, wt_b, archive dir (and via
        # distinct symlinks to the same real compiler) -> EXACT SAME digest in main & ext!
        archive_wt = _create_worktree_fixture(
            self.tmp / "archive-compiler-invariance",
            platform_source=self.platform_source,
            fake_bin=self.bin_dir,
        )
        sym_a = self.tmp / "sym-a/rustc"
        sym_b = self.tmp / "sym-b/rustc"
        sym_a.parent.mkdir(parents=True)
        sym_b.parent.mkdir(parents=True)
        sym_a.symlink_to(wrapper_a)
        sym_b.symlink_to(wrapper_a)

        self.assertEqual(
            main_key(self.wt_a, RUSTC=str(wrapper_a)),
            main_key(self.wt_b, RUSTC=str(wrapper_a)),
        )
        self.assertEqual(
            main_key(self.wt_a, RUSTC=str(wrapper_a)),
            main_key(archive_wt, RUSTC=str(wrapper_a)),
        )
        self.assertEqual(
            main_key(self.wt_a, RUSTC=str(sym_a)),
            main_key(self.wt_b, RUSTC=str(sym_b)),
        )
        ext_check_parsed_b = mod.parse_ext_invocation(
            ["check", "--all-targets", "--manifest-path", str(ext_manifest_b)],
            ext_manifest_b,
        )
        assert ext_check_parsed_b is not None
        self.assertEqual(
            ext_key(self.wt_a, ext_check_parsed, RUSTC=str(wrapper_a)),
            ext_key(self.wt_b, ext_check_parsed_b, RUSTC=str(wrapper_a)),
        )
        self.assertEqual(
            ext_key(self.wt_a, ext_check_parsed, RUSTC=str(sym_a)),
            ext_key(self.wt_b, ext_check_parsed_b, RUSTC=str(sym_b)),
        )

        # In-place modification of wrapper_a (same path & --version --verbose) invalidates digest!
        before_main = main_key(self.wt_a, RUSTC=str(wrapper_a))
        before_ext = ext_key(self.wt_a, ext_check_parsed, RUSTC=str(wrapper_a))
        wrapper_a.write_text(version_body + "# variant-a-mutated\n", encoding="utf-8")
        self.assertNotEqual(before_main, main_key(self.wt_a, RUSTC=str(wrapper_a)))
        self.assertNotEqual(before_ext, ext_key(self.wt_a, ext_check_parsed, RUSTC=str(wrapper_a)))

        # Unresolvable / non-executable RUSTC fails closed (UnsafeInputError -> cache bypass)
        non_exec = self.tmp / "compilers/non-exec-rustc"
        non_exec.write_text(version_body, encoding="utf-8")
        non_exec.chmod(0o644)
        for bad_rustc in (str(self.tmp / "compilers/does-not-exist"), str(non_exec)):
            with self.assertRaises(mod.UnsafeInputError):
                main_key(self.wt_a, RUSTC=bad_rustc)
            with self.assertRaises(mod.UnsafeInputError):
                ext_key(self.wt_a, ext_check_parsed, RUSTC=bad_rustc)

        # 2) End-to-end cache isolation: wrapper_a and wrapper_b must NOT collide in main or ext
        res_a = self._run_nsh_cargo(self.wt_a, env_extra={"RUSTC": str(wrapper_a)})
        self.assertEqual(res_a.returncode, 0, res_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)

        res_a_hit = self._run_nsh_cargo(self.wt_b, env_extra={"RUSTC": str(wrapper_a)})
        self.assertEqual(res_a_hit.returncode, 0, res_a_hit.stderr)
        self.assertEqual(len(self._cargo_calls()), 1, "same RUSTC across worktrees must hit cache")

        res_b = self._run_nsh_cargo(self.wt_b, env_extra={"RUSTC": str(wrapper_b)})
        self.assertEqual(res_b.returncode, 0, res_b.stderr)
        self.assertEqual(
            len(self._cargo_calls()),
            2,
            "distinct RUSTC wrapper with identical --version --verbose must miss main cache",
        )

        # End-to-end ext check cache isolation between wrapper_a and wrapper_b
        def run_ext_check(wt: dict[str, Path], rustc_path: Path):
            return subprocess.run(
                [
                    sys.executable,
                    str(wt["nsh_cargo"]),
                    "check",
                    "--all-targets",
                    "--manifest-path",
                    str(wt["ext"] / "Cargo.toml"),
                ],
                cwd=wt["nsh_root"],
                env=self._env(RUSTC=str(rustc_path)),
                capture_output=True,
                text=True,
                timeout=20,
            )

        self.assertEqual(run_ext_check(self.wt_a, wrapper_a).returncode, 0)
        self.assertEqual(len(self._cargo_calls()), 3)
        self.assertEqual(run_ext_check(self.wt_b, wrapper_a).returncode, 0)
        self.assertEqual(len(self._cargo_calls()), 3, "same RUSTC must hit ext check cache")
        self.assertEqual(run_ext_check(self.wt_b, wrapper_b).returncode, 0)
        self.assertEqual(
            len(self._cargo_calls()),
            4,
            "distinct RUSTC wrapper with identical --version --verbose must miss ext check cache",
        )

    def test_ext_doctest_detection_fails_closed_for_block_docs_and_doc_attributes(self):
        """PR #706 P1-2: block doc comments (/** */, /*! */) and doc attributes
        (#[doc = ...], #[cfg_attr(..., doc = ...)], doc = include_str!(...)) MUST fail closed
        to real `cargo test` instead of being skipped on cache hit."""
        mod = self._load_cache_module()
        # Real repository crate must NOT false-positive (it has `let mut doc = ...` and
        # triple-backtick string literals, but zero doctests).
        self.assertFalse(
            mod._ext_has_doctests(ROOT / "clients/nsh/ext/areal-nsh-native"),
            "real ext/areal-nsh-native crate must remain cacheable (no false positive on code/strings)",
        )

        ext_run_log = self.tmp / "ext-doctest-runs.log"

        def run_ext_test(wt: dict[str, Path]):
            return subprocess.run(
                [
                    sys.executable,
                    str(wt["nsh_cargo"]),
                    "test",
                    "--locked",
                    "--manifest-path",
                    str(wt["ext"] / "Cargo.toml"),
                ],
                cwd=wt["nsh_root"],
                env=self._env(TEST_EXT_RUN_LOG=str(ext_run_log)),
                capture_output=True,
                text=True,
                timeout=20,
            )

        # Warm cache with clean lib.rs (including `let mut doc = 1;`, string with ``` / /**,
        # and #[doc(hidden)] which are NOT doctests).
        clean_src = textwrap.dedent(
            """\
            /// Plain doc comment with `inline_code`.
            #[doc(hidden)]
            pub fn native_hello() {
                let mut doc = 1;
                let _s = "```rust\\n/** not a doc comment */\\n```";
                let _r = r#"/*! also inside raw string */"#;
                let _c = '"';
                let _q = '\\'';
                let _ = doc;
            }
            """
        )
        (self.wt_a["ext"] / "src/lib.rs").write_text(clean_src, encoding="utf-8")
        (self.wt_b["ext"] / "src/lib.rs").write_text(clean_src, encoding="utf-8")

        res_a = run_ext_test(self.wt_a)
        self.assertEqual(res_a.returncode, 0, res_a.stderr)
        self.assertEqual(len(self._cargo_calls()), 1)
        self.assertIn("--no-run", self._cargo_calls()[-1]["args"])

        res_b_hit = run_ext_test(self.wt_b)
        self.assertEqual(res_b_hit.returncode, 0, res_b_hit.stderr)
        self.assertEqual(len(self._cargo_calls()), 1, "clean Rust source must hit ext test cache")

        # Each doctest form MUST bypass --no-run caching and invoke real `cargo test`!
        doctest_cases = [
            (
                "outer block doc comment with fenced code",
                "/**\n```rust\nassert_eq!(1, 1);\n```\n*/\npub fn native_hello() {}\n",
            ),
            (
                "inner block doc comment",
                "/*!\nInner module docs with example:\n```\nassert_eq!(2, 2);\n```\n*/\npub fn native_hello() {}\n",
            ),
            (
                "doc attribute with fenced code",
                '#[doc = "```rust\\nassert_eq!(1, 1);\\n```"]\npub fn native_hello() {}\n',
            ),
            (
                "cfg_attr with doc = include_str!",
                '#[cfg_attr(all(), doc = include_str!("../README.md"))]\npub fn native_hello() {}\n',
            ),
            (
                "tilde fenced line doc comment",
                "/// ~~~rust\n/// assert_eq!(1, 1);\n/// ~~~\npub fn native_hello() {}\n",
            ),
        ]
        expected_cargo_calls = 1
        lib_b = self.wt_b["ext"] / "src/lib.rs"
        for label, source in doctest_cases:
            lib_b.write_text(source, encoding="utf-8")
            self.assertTrue(mod._ext_has_doctests(self.wt_b["ext"]), label)
            res = run_ext_test(self.wt_b)
            self.assertEqual(res.returncode, 0, f"{label}: {res.stderr}")
            expected_cargo_calls += 1
            self.assertEqual(
                len(self._cargo_calls()),
                expected_cargo_calls,
                f"{label} must bypass cache and run real cargo test",
            )
            self.assertNotIn(
                "--no-run",
                self._cargo_calls()[-1]["args"],
                f"{label} must invoke real cargo test without --no-run",
            )

        # Malformed / unparseable syntax must also fail closed
        for bad_src in (
            'pub fn x() { let s = "unterminated; }\n',
            "pub fn x() { /* unterminated }\n",
            "#[cfg(all(\npub fn x() {}\n",
        ):
            lib_b.write_text(bad_src, encoding="utf-8")
            self.assertTrue(mod._ext_has_doctests(self.wt_b["ext"]))

        # Restoring clean source hits the cached compiled test binary again (0 extra cargo calls)
        lib_b.write_text(clean_src, encoding="utf-8")
        res_b_restored = run_ext_test(self.wt_b)
        self.assertEqual(res_b_restored.returncode, 0, res_b_restored.stderr)
        self.assertEqual(len(self._cargo_calls()), expected_cargo_calls)

    def test_acquire_local_cargo_slot_populates_cmd_and_real_worktree_metadata(self):
        """Item 245(3): nsh-cargo miss holding a build slot logs real cmd and worktree name."""
        pkg = "nsh-app-areal-nsh-native-e9ecc04b-describe"
        ready_file = self.tmp / "nsh-slot-holder.ready"
        release_file = self.tmp / "nsh-slot-holder.release"

        holder_cmd = [
            sys.executable,
            str(self.wt_a["nsh_cargo"]),
            "build",
            "--manifest-path",
            str(self.wt_a["manifest"]),
            "-p",
            pkg,
            "--message-format=json-render-diagnostics",
        ]
        holder = subprocess.Popen(
            holder_cmd,
            cwd=self.wt_a["nsh_root"],
            env=self._env(
                AREAL_BUILD_SLOTS="1",
                TEST_CARGO_BEFORE_READ_SIGNAL=str(ready_file),
                TEST_CARGO_BEFORE_READ_WAIT=str(release_file),
            ),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(lambda: holder.kill() if holder.poll() is None else None)

        deadline = time.monotonic() + 10.0
        while not ready_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready_file.exists(), "timed out waiting for nsh-cargo to acquire slot")

        meta_path = Path(f"{self.lock_prefix}.0.meta.json")
        self.assertTrue(meta_path.is_file(), "expected slot metadata sidecar while slot is held")
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        self.assertEqual(meta["cmd"], f"nsh-cargo build -p {pkg}")
        self.assertEqual(meta["worktree"], "worktree-alpha")

        # An independent local-cargo waiter must see real cmd & worktree (never cmd='?' worktree=nsh).
        waiter_stderr = self.tmp / "nsh-slot-waiter.stderr"
        with waiter_stderr.open("w", encoding="utf-8") as err_fh:
            waiter = subprocess.Popen(
                [
                    sys.executable,
                    str(self.wt_a["worktree"] / "scripts/local-cargo.py"),
                    "--lock-exec",
                    "--",
                    sys.executable,
                    "-c",
                    "print('after-nsh')",
                ],
                cwd=self.wt_a["worktree"],
                env=self._env(AREAL_BUILD_SLOTS="1"),
                stdout=subprocess.PIPE,
                stderr=err_fh,
                text=True,
            )
        self.addCleanup(lambda: waiter.kill() if waiter.poll() is None else None)

        wait_deadline = time.monotonic() + 5.0
        while time.monotonic() < wait_deadline:
            if waiter_stderr.exists() and "waiting for build slot" in waiter_stderr.read_text(
                encoding="utf-8"
            ):
                break
            time.sleep(0.02)

        release_file.write_text("go", encoding="utf-8")
        _, holder_err = holder.communicate(timeout=10)
        self.assertEqual(holder.returncode, 0, holder_err)
        waiter_out, _ = waiter.communicate(timeout=10)
        self.assertEqual(waiter.returncode, 0, waiter_stderr.read_text(encoding="utf-8"))
        self.assertEqual(waiter_out.strip(), "after-nsh")

        diag = waiter_stderr.read_text(encoding="utf-8")
        self.assertIn("waiting for build slot", diag)
        self.assertIn("worktree=worktree-alpha", diag)
        self.assertIn(f"cmd='nsh-cargo build -p {pkg}'", diag)
        self.assertNotIn("worktree=nsh", diag)
        self.assertNotIn("cmd='?'", diag)

    def test_acquire_local_cargo_slot_handles_legacy_acquire_build_slot_without_cmd_kwarg(self):
        """acquire_local_cargo_slot degrades gracefully if acquire_build_slot lacks cmd=."""
        from contextlib import contextmanager
        from unittest import mock

        spec = importlib.util.spec_from_file_location(
            "nsh_test_cache_slot_test", SCRIPTS_DIR / "nsh_test_cache.py"
        )
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        calls: list[dict[str, object]] = []

        class LegacyLocalCargo:
            @staticmethod
            @contextmanager
            def acquire_build_slot(env):
                calls.append({"env": dict(env)})
                yield 0

        with mock.patch.object(mod, "_load_local_cargo_module", return_value=LegacyLocalCargo):
            with mod.acquire_local_cargo_slot(
                self.wt_a["nsh_root"], {"FOO": "1"}, cmd=["nsh-cargo", "build", "-p", "demo"]
            ):
                pass
        self.assertEqual(calls, [{"env": {"FOO": "1"}}])

        cmd_calls: list[dict[str, object]] = []

        class ModernLocalCargo:
            @staticmethod
            @contextmanager
            def acquire_build_slot(env, *, cmd=None):
                cmd_calls.append({"env": dict(env), "cmd": cmd})
                yield 0

        with mock.patch.object(mod, "_load_local_cargo_module", return_value=ModernLocalCargo):
            with mod.acquire_local_cargo_slot(
                self.wt_a["nsh_root"], {"FOO": "2"}, cmd=["nsh-cargo", "build", "-p", "demo"]
            ):
                pass
            with mod.acquire_local_cargo_slot(self.wt_a["nsh_root"], {"FOO": "3"}):
                pass
        self.assertEqual(
            cmd_calls,
            [
                {"env": {"FOO": "2"}, "cmd": ["nsh-cargo", "build", "-p", "demo"]},
                {"env": {"FOO": "3"}, "cmd": ["nsh-cargo"]},
            ],
        )


if __name__ == "__main__":
    unittest.main()
