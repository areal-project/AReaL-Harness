"""Fail-closed content-addressed cross-worktree cache for NSH native test binaries."""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from contextlib import contextmanager
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess as sp
import sys
import tempfile
import time
import uuid

try:
    import tomllib
except ImportError:  # pragma: no cover
    tomllib = None

try:
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None

CACHE_SCHEMA_VERSION = 1
KEEP_GENERATIONS = 10
CACHEABLE_PACKAGE_RE = re.compile(r"nsh-app-[\w-]+-(describe|test|macos-host)")
HEX64_RE = re.compile(r"^[a-f0-9]{64}$")
LOCK_FILE_RE = re.compile(r"^\.([a-f0-9]{64})\.lock$")
PATH_ASSIGN_RE = re.compile(r'\bpath\s*=\s*"([^"]+)"')
NSHMS_ROOT_RE = re.compile(r'(?:from\s+|")((?:/[^"\'\s]+)+)/nshms/')
PATCH_CACHE_CRATE_RE = re.compile(r"^(nsh-[a-z0-9-]+)-[a-f0-9]{64}$")
KNOWN_CARGO_PROFILES = (
    "RELEASE_LOCAL",
    "WEB_DEV",
    "DESCRIBE",
    "RELEASE",
    "RUNNER",
    "BENCH",
    "TEST",
    "DEV",
    "WEB",
)
PROFILE_INHERITS = {
    "DEBUG": ("DEV",),
    "DEV": ("DEV",),
    "RELEASE": ("RELEASE",),
    "DESCRIBE": ("DESCRIBE", "RELEASE"),
    "RUNNER": ("RUNNER", "RELEASE"),
    "WEB": ("WEB", "RELEASE"),
    "WEB_DEV": ("WEB_DEV", "DEV"),
    "TEST": ("TEST", "DEV"),
    "BENCH": ("BENCH", "RELEASE"),
    "RELEASE_LOCAL": ("RELEASE_LOCAL", "RELEASE"),
}
EXCLUDED_TREE_DIRS = frozenset({"target", ".git", ".nsh", "node_modules", "__pycache__"})
UNSUPPORTED_CACHE_FLAGS = frozenset(
    {
        "--target-dir",
        "--out-dir",
        "--artifact-dir",
        "--workspace",
        "--all-targets",
        "--bins",
        "--lib",
        "--example",
        "--examples",
        "--test",
        "--tests",
        "--bench",
        "--benches",
        "--",
    }
)
RELEVANT_ENV_EXACT = frozenset(
    {
        "RUSTFLAGS",
        "CARGO_ENCODED_RUSTFLAGS",
        "CARGO_BUILD_RUSTFLAGS",
        "CARGO_BUILD_TARGET",
        "MACOSX_DEPLOYMENT_TARGET",
        "SDKROOT",
        "CC",
        "CXX",
        "CFLAGS",
        "CXXFLAGS",
        "AR",
        "NSH_HELPER_IDENTITY",
    }
)
RELEVANT_ENV_PREFIXES = ("CARGO_PROFILE_", "CARGO_UNSTABLE_", "CARGO_PATCH_")
RELEVANT_CARGO_TARGET_ENV_RE = re.compile(r"^CARGO_TARGET_[A-Z0-9_]+_(?:LINKER|RUSTFLAGS)$")
DEFAULT_TEMP_ROOTS = (
    "/tmp",
    "/var/tmp",
    "/var/folders",
)
_SCCACHE_PROBED: dict[tuple[str, str, str, str], bool] = {}


class UnsafeInputError(RuntimeError):
    """Raised when a cache input tree contains unsafe entries (e.g. symlinks)."""


def _env_truthy(value: str | None) -> bool:
    return (value or "").strip().lower() in {"1", "true", "yes", "on"}


def _env_falsy(value: str | None) -> bool:
    return (value or "").strip().lower() in {"0", "false", "no", "off"}


def cache_enabled(env: Mapping[str, str] | None = None) -> bool:
    source = os.environ if env is None else env
    return not _env_falsy(source.get("AREAL_NSH_TEST_CACHE"))


def keep_generations(env: Mapping[str, str] | None = None) -> int:
    source = os.environ if env is None else env
    raw = (source.get("AREAL_NSH_TEST_CACHE_KEEP_GENERATIONS") or "").strip()
    if raw:
        try:
            parsed = int(raw)
            if parsed >= 1:
                return parsed
        except ValueError:
            pass
    return KEEP_GENERATIONS


def default_cache_dir(env: Mapping[str, str] | None = None) -> Path:
    source = os.environ if env is None else env
    override = (source.get("AREAL_NSH_TEST_CACHE_DIR") or "").strip()
    if override:
        return Path(override).expanduser().resolve()
    home = Path(source.get("HOME") or str(Path.home())).expanduser()
    return (home / "Library/Caches/areal-harness/nsh-test-cache").resolve()


def default_shared_target_dir(env: Mapping[str, str] | None = None) -> Path | None:
    source = os.environ if env is None else env
    cargo_home = (source.get("CARGO_HOME") or "").strip()
    if not cargo_home:
        home = (source.get("HOME") or "").strip()
        if home:
            cargo_home = str(Path(home) / ".cargo")
    if not cargo_home:
        return None
    return Path(cargo_home).expanduser().resolve() / "nsh-target"


def _is_under_root(candidate: Path, root: Path) -> bool:
    try:
        candidate.relative_to(root)
        return True
    except ValueError:
        return False


def is_private_temp_target_dir(
    target_dir: str | None, env: Mapping[str, str] | None = None
) -> bool:
    """Return True if target_dir is a private temp path without an explicit escape hatch."""
    source = os.environ if env is None else env
    raw = (target_dir or "").strip()
    if not raw:
        return False
    if _env_truthy(source.get("AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR")):
        return False
    if any(
        (source.get(key) or "").strip()
        for key in ("NSH_BUILD_RECORD", "NSH_TEST_RECORD", "AREAL_NSH_PACK_NATIVE")
    ):
        return False

    abs_path = Path(os.path.abspath(os.path.expanduser(raw)))
    resolved_path = abs_path.resolve()
    shared = default_shared_target_dir(source)
    if shared is not None and resolved_path == shared:
        return False

    roots: list[Path] = []
    for root in DEFAULT_TEMP_ROOTS:
        p = Path(root)
        roots.append(p)
        roots.append(Path("/private" + root))
    tmpdir = (source.get("TMPDIR") or "").strip()
    if tmpdir:
        home = (source.get("HOME") or "").strip()
        tmp_path = Path(os.path.abspath(os.path.expanduser(tmpdir)))
        if not home or tmp_path.resolve() != Path(home).expanduser().resolve():
            roots.append(tmp_path)
            roots.append(tmp_path.resolve())

    for root in roots:
        if _is_under_root(abs_path, root) or _is_under_root(resolved_path, root):
            return True
    return False


def enforce_shared_target_dir(env: Mapping[str, str] | None = None) -> None:
    """Fail closed if a direct nsh-cargo caller passes a private temp CARGO_TARGET_DIR."""
    source = os.environ if env is None else env
    raw = (source.get("CARGO_TARGET_DIR") or "").strip()
    if is_private_temp_target_dir(raw, source):
        shared = default_shared_target_dir(source)
        hint = str(shared) if shared else "~/.cargo/nsh-target"
        sys.exit(
            f"nsh-cargo: refusing private temp CARGO_TARGET_DIR ({raw}) because it breaks "
            f"shared {hint} caching; unset CARGO_TARGET_DIR, run via clients/nsh/scripts/nsh.sh, "
            f"or set AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR=1 for isolated unit tests"
        )


def parse_build_invocation(args: list[str]) -> dict | None:
    """Parse a cacheable `cargo build` invocation; return None (fail-closed) if unsupported."""
    if not args or args[0] != "build":
        return None
    package = ""
    manifest_path = ""
    profile = ""
    release = False
    target = ""
    features: list[str] = []
    all_features = False
    no_default_features = False
    locked = False
    frozen = False
    offline = False
    extra_configs: list[str] = []
    message_formats: list[str] = []

    i = 1
    while i < len(args):
        tok = args[i]
        key, sep, val = tok.partition("=")
        if key in UNSUPPORTED_CACHE_FLAGS:
            return None
        if tok in ("-p", "--package"):
            if i + 1 >= len(args):
                return None
            package = args[i + 1]
            i += 2
        elif sep and key in ("-p", "--package"):
            package = val
            i += 1
        elif tok == "--manifest-path":
            if i + 1 >= len(args):
                return None
            manifest_path = args[i + 1]
            i += 2
        elif sep and key == "--manifest-path":
            manifest_path = val
            i += 1
        elif tok == "--profile":
            if i + 1 >= len(args):
                return None
            profile = args[i + 1]
            i += 2
        elif sep and key == "--profile":
            profile = val
            i += 1
        elif tok in ("--release", "-r"):
            release = True
            i += 1
        elif tok == "--target":
            if i + 1 >= len(args):
                return None
            target = args[i + 1]
            i += 2
        elif sep and key == "--target":
            target = val
            i += 1
        elif tok in ("--features", "-F"):
            if i + 1 >= len(args):
                return None
            features.extend(re.split(r"[\s,]+", args[i + 1].strip()))
            i += 2
        elif sep and key in ("--features", "-F"):
            features.extend(re.split(r"[\s,]+", val.strip()))
            i += 1
        elif tok == "--all-features":
            all_features = True
            i += 1
        elif tok == "--no-default-features":
            no_default_features = True
            i += 1
        elif tok == "--locked":
            locked = True
            i += 1
        elif tok == "--frozen":
            frozen = True
            i += 1
        elif tok == "--offline":
            offline = True
            i += 1
        elif tok == "--config":
            if i + 1 >= len(args):
                return None
            extra_configs.append(args[i + 1])
            i += 2
        elif sep and key == "--config":
            extra_configs.append(val)
            i += 1
        elif tok == "--message-format":
            if i + 1 >= len(args):
                return None
            message_formats.append(args[i + 1])
            i += 2
        elif sep and key == "--message-format":
            message_formats.append(val)
            i += 1
        elif tok in ("--color", "-j", "--jobs"):
            if i + 1 >= len(args):
                return None
            i += 2
        elif sep and key in ("--color", "-j", "--jobs"):
            i += 1
        elif tok in ("-q", "--quiet", "-v", "--verbose", "-vv", "--keep-going", "--timings"):
            i += 1
        elif sep and key == "--timings":
            i += 1
        else:
            # Unknown flag or positional argument -> fail closed to real cargo.
            return None

    match = CACHEABLE_PACKAGE_RE.fullmatch(package)
    if not match or not manifest_path:
        return None
    resolved_profile = profile or ("release" if release else "debug")
    member_suffix = match.group(1)
    return {
        "package": package,
        "member": member_suffix,
        "manifest_path": manifest_path,
        "profile": resolved_profile,
        "target": target,
        "features": sorted({f for f in features if f}),
        "all_features": all_features,
        "no_default_features": no_default_features,
        "locked": locked,
        "frozen": frozen,
        "offline": offline,
        "extra_configs": extra_configs,
        "message_formats": message_formats,
    }


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _record_stat(
    path: Path, st: os.stat_result, stat_tracker: list[tuple[str, int, int, int]] | None
) -> None:
    if stat_tracker is not None:
        stat_tracker.append((str(path.resolve()), st.st_mtime_ns, st.st_size, st.st_ino))


def _hash_tree(
    root: Path,
    *,
    excluded_dirs: frozenset[str] = EXCLUDED_TREE_DIRS,
    stat_tracker: list[tuple[str, int, int, int]] | None = None,
) -> list[list]:
    """Deterministically hash every regular file under root; reject symlinks fail-closed."""
    if root.is_symlink():
        raise UnsafeInputError(f"symlink input root: {root}")
    if not root.exists():
        return []
    if root.is_file():
        st = root.lstat()
        _record_stat(root, st, stat_tracker)
        return [[root.name, stat.S_IMODE(st.st_mode), _sha256_file(root)]]
    if not root.is_dir():
        raise UnsafeInputError(f"non-regular input root: {root}")

    rows: list[list] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if d not in excluded_dirs)
        filenames.sort()
        base = Path(dirpath)
        for dname in dirnames:
            dpath = base / dname
            if dpath.is_symlink():
                raise UnsafeInputError(f"symlink directory in cache input: {dpath}")
        for fname in filenames:
            fpath = base / fname
            if fpath.is_symlink():
                raise UnsafeInputError(f"symlink file in cache input: {fpath}")
            st = fpath.lstat()
            if not stat.S_ISREG(st.st_mode):
                raise UnsafeInputError(f"non-regular file in cache input: {fpath}")
            _record_stat(fpath, st, stat_tracker)
            rel = fpath.relative_to(root).as_posix()
            rows.append([rel, stat.S_IMODE(st.st_mode), _sha256_file(fpath)])
    return rows


def _command_output(cmd: list[str], *, cwd: Path, env: Mapping[str, str]) -> str:
    try:
        res = sp.run(
            cmd,
            cwd=cwd,
            env=dict(env),
            stdout=sp.PIPE,
            stderr=sp.DEVNULL,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, sp.TimeoutExpired):
        return ""
    if res.returncode != 0:
        return ""
    return res.stdout.strip()


def _normalize_text(
    text: str,
    replacements: list[tuple[str, str]],
    patch_cache_prefixes: tuple[str, ...] = (),
) -> str:
    out = text
    for prefix, token in replacements:
        if prefix:
            out = out.replace(prefix, token)
    for prefix in patch_cache_prefixes:
        if not prefix:
            continue
        pattern = re.compile(re.escape(prefix.rstrip("/")) + r"/(nsh-[a-z0-9-]+)-[a-f0-9]{64}")
        out = pattern.sub(r"<NSH_PATCH_CACHE>/\1", out)
    return out


def _canonical_external_crate_label(
    crate_dir: Path,
    patch_cache_dirs: set[Path],
    nsh_home_dirs: list[Path],
) -> str:
    if crate_dir.parent in patch_cache_dirs:
        match = PATCH_CACHE_CRATE_RE.fullmatch(crate_dir.name)
        if match:
            return f"patch-cache:{match.group(1)}"
    for home_dir in nsh_home_dirs:
        nshms_root = home_dir / "nshms"
        if _is_under_root(crate_dir, nshms_root):
            return f"nshms:{crate_dir.relative_to(nshms_root).as_posix()}"
    return crate_dir.name


def _collect_external_path_deps(
    workspace: Path,
    manifest_texts: list[str],
    repo_root: Path | None,
    nsh_root: Path,
    platform_source: Path,
    replacements: list[tuple[str, str]],
    patch_cache_prefixes: tuple[str, ...] = (),
    nsh_home_dirs: list[Path] | None = None,
    stat_tracker: list[tuple[str, int, int, int]] | None = None,
) -> list[list]:
    """Hash any external path dependencies (e.g. NSH_HOME/nshms crates) referenced in manifests."""
    patch_cache_dirs = {platform_source.parent.resolve()}
    home_dirs = nsh_home_dirs or []
    discovered: dict[Path, str] = {}
    for text in manifest_texts:
        for raw in PATH_ASSIGN_RE.findall(text):
            if not os.path.isabs(raw):
                continue
            p = Path(raw).resolve()
            if _is_under_root(p, workspace) or _is_under_root(p, nsh_root):
                continue
            if repo_root is not None and _is_under_root(p, repo_root):
                continue
            if _is_under_root(p, platform_source):
                continue
            # If path points to .../src/lib.rs, hash the owning crate root.
            crate_dir = (
                p.parent.parent
                if p.is_file() and p.parent.name == "src"
                else (p.parent if p.is_file() else p)
            )
            if crate_dir.is_dir():
                discovered[crate_dir] = _canonical_external_crate_label(
                    crate_dir, patch_cache_dirs, home_dirs
                )

    results: list[list] = []
    for crate_dir, label in sorted(discovered.items(), key=lambda pair: (pair[1], str(pair[0]))):
        rows: list[list] = []
        for rel in ("Cargo.toml", "Cargo.lock", "build.rs"):
            candidate = crate_dir / rel
            if candidate.is_file() and not candidate.is_symlink():
                st = candidate.lstat()
                _record_stat(candidate, st, stat_tracker)
                if rel == "Cargo.toml":
                    norm = _normalize_text(
                        candidate.read_text(encoding="utf-8"),
                        replacements,
                        patch_cache_prefixes,
                    )
                    file_sha = _sha256_bytes(norm.encode("utf-8"))
                else:
                    file_sha = _sha256_file(candidate)
                rows.append([rel, stat.S_IMODE(st.st_mode), file_sha])
        for sub in ("src", "mode-a"):
            sub_dir = crate_dir / sub
            if sub_dir.is_dir():
                for item in _hash_tree(sub_dir, stat_tracker=stat_tracker):
                    rows.append([f"{sub}/{item[0]}", item[1], item[2]])
        results.append([label, rows])
    return results


def _reject_cargo_config_include(text: str, source: str) -> None:
    if tomllib is None:
        raise UnsafeInputError(f"cannot inspect cargo config includes without tomllib: {source}")
    try:
        parsed = tomllib.loads(text)
    except Exception as exc:
        raise UnsafeInputError(f"unparseable cargo config TOML ({source}): {exc}") from exc
    if "include" in parsed:
        raise UnsafeInputError(f"cargo config uses unsupported 'include' directive: {source}")


def _hash_config_file(
    path: Path,
    replacements: list[tuple[str, str]],
    stat_tracker: list[tuple[str, int, int, int]] | None = None,
) -> str:
    if path.is_symlink():
        raise UnsafeInputError(f"symlink cargo config file: {path}")
    st = path.lstat()
    if not stat.S_ISREG(st.st_mode):
        raise UnsafeInputError(f"non-regular cargo config file: {path}")
    _record_stat(path, st, stat_tracker)
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise UnsafeInputError(f"non-utf8 cargo config file: {path}") from exc
    _reject_cargo_config_include(text, str(path))
    return _sha256_bytes(_normalize_text(text, replacements).encode("utf-8"))


def _collect_cargo_configs(
    *,
    workspace: Path,
    nsh_root: Path,
    repo_root: Path | None,
    env: Mapping[str, str],
    replacements: list[tuple[str, str]],
    stat_tracker: list[tuple[str, int, int, int]] | None = None,
) -> list[list]:
    """Hash $CARGO_HOME/config{.toml,} and any extra ancestor .cargo/config{.toml,} files."""
    rows: list[list] = []
    seen: set[Path] = set()

    cargo_home_raw = (env.get("CARGO_HOME") or "").strip()
    if cargo_home_raw:
        cargo_home = Path(cargo_home_raw).expanduser()
    else:
        home = (env.get("HOME") or "").strip() or str(Path.home())
        cargo_home = Path(home).expanduser() / ".cargo"

    for fname in ("config.toml", "config"):
        cand = cargo_home / fname
        if not cand.exists() and not cand.is_symlink():
            continue
        cfg_sha = _hash_config_file(cand, replacements, stat_tracker)
        seen.add(cand.resolve())
        rows.append([f"cargo_home:{fname}", cfg_sha])

    covered_dirs = {workspace.resolve(), nsh_root.resolve()}
    if repo_root is not None:
        covered_dirs.add(repo_root.resolve())

    for parent in (workspace.resolve(), *workspace.resolve().parents):
        dot_cargo = parent / ".cargo"
        if dot_cargo.is_symlink():
            raise UnsafeInputError(f"symlink ancestor .cargo directory: {dot_cargo}")
        if not dot_cargo.is_dir():
            continue
        for fname in ("config.toml", "config"):
            cand = dot_cargo / fname
            if not cand.exists() and not cand.is_symlink():
                continue
            if cand.is_symlink():
                raise UnsafeInputError(f"symlink cargo config file: {cand}")
            resolved = cand.resolve()
            if resolved in seen:
                continue
            seen.add(resolved)
            cfg_sha = _hash_config_file(cand, replacements, stat_tracker)
            if parent not in covered_dirs:
                rows.append([f"ancestor:{fname}", cfg_sha])

    return rows


def _collect_extra_configs(
    extra_configs: list[str],
    cwd: Path,
    replacements: list[tuple[str, str]],
    stat_tracker: list[tuple[str, int, int, int]] | None = None,
) -> list[list]:
    """Represent Cargo --config overrides, hashing file contents for file-valued paths."""
    rows: list[list] = []
    for raw_cfg in extra_configs:
        candidate = Path(raw_cfg).expanduser()
        if not candidate.is_absolute():
            candidate = cwd / candidate
        if candidate.is_symlink():
            raise UnsafeInputError(f"symlink --config file: {raw_cfg}")
        if candidate.is_file():
            cfg_sha = _hash_config_file(candidate, replacements, stat_tracker)
            rows.append(["file", _normalize_text(raw_cfg, replacements), cfg_sha])
        elif "=" not in raw_cfg:
            raise UnsafeInputError(f"missing or non-file --config path: {raw_cfg}")
        else:
            _reject_cargo_config_include(raw_cfg, f"--config {raw_cfg}")
            rows.append(["inline", _normalize_text(raw_cfg, replacements)])
    return rows


def _profile_env_applies(key: str, profile: str) -> bool:
    """Return True if CARGO_PROFILE_<X>_* can affect the requested Cargo profile (fail-closed)."""
    if not key.startswith("CARGO_PROFILE_"):
        return True
    rest = key[len("CARGO_PROFILE_") :]
    matched_profile: str | None = None
    for known in KNOWN_CARGO_PROFILES:
        if rest.startswith(known + "_"):
            matched_profile = known
            break
    if matched_profile is None:
        # Unknown profile prefix -> keep fail-closed.
        return True
    norm_prof = profile.upper().replace("-", "_")
    applicable = PROFILE_INHERITS.get(norm_prof)
    if applicable is None:
        # Custom profile: inherits either dev or release; keep itself, DEV, and RELEASE.
        return matched_profile in {norm_prof, "DEV", "RELEASE"}
    return matched_profile in applicable


def _collect_relevant_env(
    env: Mapping[str, str],
    replacements: list[tuple[str, str]],
    *,
    profile: str = "debug",
    patch_cache_prefixes: tuple[str, ...] = (),
    stat_tracker: list[tuple[str, int, int, int]] | None = None,
) -> list[list]:
    rows: list[list] = []
    for key in sorted(env):
        if (
            key not in RELEVANT_ENV_EXACT
            and not key.startswith(RELEVANT_ENV_PREFIXES)
            and not RELEVANT_CARGO_TARGET_ENV_RE.fullmatch(key)
        ):
            continue
        if key.startswith("CARGO_PROFILE_") and not _profile_env_applies(key, profile):
            continue
        val = env[key]
        if key.startswith("CARGO_TARGET_") and key.endswith("_LINKER") and val:
            candidate = Path(val)
            if candidate.is_file() and not candidate.is_symlink():
                _record_stat(candidate, candidate.lstat(), stat_tracker)
                rows.append([key, "file", candidate.name, _sha256_file(candidate)])
                continue
        rows.append([key, _normalize_text(val, replacements, patch_cache_prefixes)])
    return rows


def _compute_cache_payload(
    *,
    nsh_root: Path,
    workspace: Path,
    platform_source: Path,
    parsed: dict,
    env: Mapping[str, str],
    cwd: Path | None = None,
) -> tuple[dict, tuple[tuple[str, int, int, int], ...]]:
    """Build canonical cache key payload and input stat snapshot (fail-closed)."""
    nsh_resolved = nsh_root.resolve()
    effective_cwd = (cwd or Path.cwd()).resolve()
    stat_tracker: list[tuple[str, int, int, int]] = []
    repo_root: Path | None = None
    if len(nsh_resolved.parents) >= 2:
        maybe_repo = nsh_resolved.parents[1]
        if (maybe_repo / "Cargo.toml").is_file() or (maybe_repo / "core").is_dir():
            repo_root = maybe_repo

    # 1. Helper scripts themselves (so build/patching logic changes invalidate old entries).
    scripts_dir = nsh_resolved / "scripts"
    script_hashes: list[list] = []
    for name in ("nsh-cargo", "nsh_patch.py", "nsh_test_cache.py"):
        p = scripts_dir / name
        if p.is_file() and not p.is_symlink():
            _record_stat(p, p.lstat(), stat_tracker)
            script_hashes.append([name, _sha256_file(p)])

    # 2. Toolchain & CLI versions.
    rustc_bin = (env.get("RUSTC") or env.get("CARGO_BUILD_RUSTC") or "").strip() or "rustc"
    rustc_ver = _command_output([rustc_bin, "--version", "--verbose"], cwd=nsh_resolved, env=env)
    if not rustc_ver:
        rustc_ver = _command_output([rustc_bin, "--version"], cwd=nsh_resolved, env=env)
    if not rustc_ver:
        raise UnsafeInputError(f"unable to query {rustc_bin} --version")
    nsh_ver = _command_output(["nsh", "--version"], cwd=nsh_resolved, env=env)

    # 3. Generated workspace files (read first so NSH_HOME/nshms roots can be normalized cleanly).
    ws_files: list[Path] = []
    for rel in ("Cargo.toml", "Cargo.lock", "hack/Cargo.toml", "hack/lib.rs"):
        candidate = workspace / rel
        if candidate.is_file():
            ws_files.append(candidate)
    member_dir = workspace / parsed["member"]
    if member_dir.is_dir():
        for candidate in sorted(member_dir.rglob("*")):
            if candidate.is_file() and candidate.suffix in (".toml", ".rs"):
                ws_files.append(candidate)
    app_crates = workspace / "app-crates"
    if app_crates.is_dir():
        for candidate in sorted(app_crates.glob("*/Cargo.toml")):
            if candidate.is_file():
                ws_files.append(candidate)

    ws_entries: list[tuple[Path, str]] = []
    raw_manifest_texts: list[str] = []
    for fpath in sorted(set(ws_files), key=lambda p: p.relative_to(workspace).as_posix()):
        if fpath.is_symlink():
            raise UnsafeInputError(f"symlink in generated workspace: {fpath}")
        _record_stat(fpath, fpath.lstat(), stat_tracker)
        text = fpath.read_text(encoding="utf-8")
        if fpath.suffix == ".toml":
            raw_manifest_texts.append(text)
        ws_entries.append((fpath, text))

    # Build path normalization replacements (worktree paths, platform source, NSH_HOME/nshms roots).
    nsh_home_raw_set: set[str] = set()
    nsh_home_dirs: list[Path] = []
    env_nsh_home = (env.get("NSH_HOME") or "").strip()
    if env_nsh_home:
        nsh_home_raw_set.add(env_nsh_home.rstrip("/"))
    home_str = (env.get("HOME") or "").strip()
    if home_str:
        nsh_home_raw_set.add(str(Path(home_str).expanduser() / ".nsh"))
    for text in raw_manifest_texts:
        for found in NSHMS_ROOT_RE.findall(text):
            nsh_home_raw_set.add(found.rstrip("/"))

    raw_replacements: list[tuple[str, str]] = [
        (str(platform_source.resolve()), "<NSH_MACOS_SOURCE>"),
        (str(platform_source), "<NSH_MACOS_SOURCE>"),
        (str(nsh_resolved), "<AREAL_NSH_ROOT>"),
        (str(nsh_root), "<AREAL_NSH_ROOT>"),
    ]
    if repo_root is not None:
        raw_replacements.append((str(repo_root), "<AREAL_REPO_ROOT>"))
        if len(nsh_root.parents) >= 2:
            raw_replacements.append((str(nsh_root.parents[1]), "<AREAL_REPO_ROOT>"))
    for nh in sorted(nsh_home_raw_set):
        if not nh:
            continue
        raw_replacements.append((nh, "<NSH_HOME>"))
        try:
            resolved_nh = Path(nh).expanduser().resolve()
            raw_replacements.append((str(resolved_nh), "<NSH_HOME>"))
            if resolved_nh not in nsh_home_dirs:
                nsh_home_dirs.append(resolved_nh)
        except OSError:
            pass
    # Sort longest prefix first so more specific prefixes match before parent prefixes.
    replacements = sorted(set(raw_replacements), key=lambda pair: len(pair[0]), reverse=True)
    patch_cache_prefixes = tuple(
        sorted(
            {str(platform_source.parent.resolve()), str(platform_source.parent)},
            key=len,
            reverse=True,
        )
    )

    ws_normalized: list[list] = []
    for fpath, text in ws_entries:
        normalized = _normalize_text(text, replacements, patch_cache_prefixes)
        ws_normalized.append(
            [fpath.relative_to(workspace).as_posix(), _sha256_bytes(normalized.encode("utf-8"))]
        )

    # 4. Native inputs in clients/nsh and repo-local path-dep crates.
    # NOTE: Repo root Cargo.lock is intentionally excluded: clients/nsh/.nsh/rust* is an
    # independent Cargo workspace with its own Cargo.lock (hashed above in workspace_files),
    # so unrelated host/core/GUI lockfile bumps in repo root Cargo.lock never affect NSH builds.
    native_trees: dict[str, list[list]] = {
        "ext/areal-nsh-native": _hash_tree(
            nsh_resolved / "ext/areal-nsh-native", stat_tracker=stat_tracker
        ),
        "patches": _hash_tree(nsh_resolved / "patches", stat_tracker=stat_tracker),
        "rust-toolchain.toml": _hash_tree(
            nsh_resolved / "rust-toolchain.toml", stat_tracker=stat_tracker
        ),
        "nsh.lock": _hash_tree(nsh_resolved / "nsh.lock", stat_tracker=stat_tracker),
        ".cargo": _hash_tree(nsh_resolved / ".cargo", stat_tracker=stat_tracker),
        "workspace:.cargo": _hash_tree(workspace / ".cargo", stat_tracker=stat_tracker),
        "platform-macos": _hash_tree(platform_source.resolve(), stat_tracker=stat_tracker),
    }
    if repo_root is not None:
        for rel in (
            "Cargo.toml",
            "rust-toolchain.toml",
            ".cargo",
            "core/protocol",
            "core/host-protocol",
            "clients/client-core",
            "clients/client-transport",
        ):
            target_path = repo_root / rel
            if target_path.exists():
                native_trees[f"repo:{rel}"] = _hash_tree(target_path, stat_tracker=stat_tracker)

    external_deps = _collect_external_path_deps(
        workspace,
        raw_manifest_texts,
        repo_root,
        nsh_resolved,
        platform_source.resolve(),
        replacements,
        patch_cache_prefixes=patch_cache_prefixes,
        nsh_home_dirs=nsh_home_dirs,
        stat_tracker=stat_tracker,
    )
    cargo_configs = _collect_cargo_configs(
        workspace=workspace,
        nsh_root=nsh_resolved,
        repo_root=repo_root,
        env=env,
        replacements=replacements,
        stat_tracker=stat_tracker,
    )
    extra_configs = _collect_extra_configs(
        parsed["extra_configs"],
        effective_cwd,
        replacements,
        stat_tracker=stat_tracker,
    )

    payload = {
        "schema": CACHE_SCHEMA_VERSION,
        "scripts": script_hashes,
        "host": [sys.platform, platform.machine()],
        "rustc": rustc_ver,
        "nsh": nsh_ver,
        "invocation": {
            "workspace": workspace.name,
            "package": parsed["package"],
            "profile": parsed["profile"],
            "target": parsed["target"],
            "features": parsed["features"],
            "all_features": parsed["all_features"],
            "no_default_features": parsed["no_default_features"],
            "locked": parsed["locked"],
            "frozen": parsed["frozen"],
            "offline": parsed["offline"],
            "extra_configs": extra_configs,
        },
        "env": _collect_relevant_env(
            env,
            replacements,
            profile=parsed["profile"],
            patch_cache_prefixes=patch_cache_prefixes,
            stat_tracker=stat_tracker,
        ),
        "cargo_configs": cargo_configs,
        "workspace_files": ws_normalized,
        "native_trees": native_trees,
        "external_deps": external_deps,
    }
    return payload, tuple(sorted(set(stat_tracker)))


def _compute_cache_state(
    *,
    nsh_root: Path,
    workspace: Path,
    platform_source: Path,
    parsed: dict,
    env: Mapping[str, str],
    cwd: Path | None = None,
) -> tuple[str, tuple[tuple[str, int, int, int], ...]]:
    """Compute a fail-closed 64-hex SHA-256 content key and input stat snapshot."""
    payload, snapshot = _compute_cache_payload(
        nsh_root=nsh_root,
        workspace=workspace,
        platform_source=platform_source,
        parsed=parsed,
        env=env,
        cwd=cwd,
    )
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return _sha256_bytes(canonical), snapshot


def compute_cache_key(
    *,
    nsh_root: Path,
    workspace: Path,
    platform_source: Path,
    parsed: dict,
    env: Mapping[str, str],
    cwd: Path | None = None,
) -> str:
    """Compute a fail-closed 64-hex SHA-256 content key for the requested native test binary."""
    digest, _ = _compute_cache_state(
        nsh_root=nsh_root,
        workspace=workspace,
        platform_source=platform_source,
        parsed=parsed,
        env=env,
        cwd=cwd,
    )
    return digest


def _open_lock_fd(path: Path) -> int:
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, 0o600)
    os.set_inheritable(fd, False)
    return fd


@contextmanager
def _dest_flock(target_dir: Path, expected: Path) -> Iterator[None]:
    """Serialize all hit materializers and miss builders targeting the same output binary path.

    Anchored in the resolved destination target directory (NOT cache_root) so processes using
    different AREAL_NSH_TEST_CACHE_DIR roots against one CARGO_TARGET_DIR serialize cleanly.
    """
    target_dir.mkdir(parents=True, exist_ok=True)
    if target_dir.is_symlink() or not target_dir.is_dir():
        raise UnsafeInputError(f"unsafe target directory: {target_dir}")
    if fcntl is None:
        yield
        return
    dest_key = _sha256_bytes(str(expected.resolve()).encode("utf-8"))[:32]
    fd = _open_lock_fd(target_dir / f".nsh-test-cache-dest-{dest_key}.lock")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        try:
            os.close(fd)
        except OSError:
            pass


def _unlock_and_close_fd(fd: int | None) -> None:
    if fd is None:
        return
    try:
        if fcntl is not None:
            fcntl.flock(fd, fcntl.LOCK_UN)
    except OSError:
        pass
    try:
        os.close(fd)
    except OSError:
        pass


@contextmanager
def _key_flock(pkg_dir: Path, digest: str) -> Iterator[None]:
    pkg_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    if pkg_dir.is_symlink() or not pkg_dir.is_dir():
        raise UnsafeInputError(f"unsafe cache directory: {pkg_dir}")
    if fcntl is None:
        yield
        return
    lock_path = pkg_dir / f".{digest}.lock"
    fd: int | None = None
    while True:
        candidate = _open_lock_fd(lock_path)
        try:
            fcntl.flock(candidate, fcntl.LOCK_EX)
            try:
                if os.fstat(candidate).st_ino == os.lstat(lock_path).st_ino:
                    fd = candidate
                    break
            except FileNotFoundError:
                pass
        except BaseException:
            _unlock_and_close_fd(candidate)
            raise
        _unlock_and_close_fd(candidate)
    try:
        yield
    finally:
        _unlock_and_close_fd(fd)


def _try_remove_orphan_lock(lock_path: Path, entry_path: Path) -> bool:
    """Safely remove an unheld .<digest>.lock file only when its entry dir no longer exists."""
    if fcntl is None:
        try:
            if not entry_path.exists() and not entry_path.is_symlink():
                lock_path.unlink(missing_ok=True)
                return True
        except OSError:
            pass
        return False
    flags = os.O_RDWR | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
    fd: int | None = None
    try:
        fd = os.open(lock_path, flags)
        os.set_inheritable(fd, False)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if entry_path.exists() or entry_path.is_symlink():
            return False
        if os.fstat(fd).st_ino != os.lstat(lock_path).st_ino:
            return False
        lock_path.unlink(missing_ok=True)
        return True
    except OSError:
        return False
    finally:
        _unlock_and_close_fd(fd)


def _copy_apfs(src: Path, dest: Path) -> None:
    """Clone file via APFS cp -c when supported, falling back cleanly to shutil.copy2."""
    if sys.platform == "darwin" and Path("/bin/cp").is_file():
        res = sp.run(["/bin/cp", "-c", str(src), str(dest)], stdout=sp.DEVNULL, stderr=sp.DEVNULL)
        if res.returncode == 0 and dest.is_file():
            try:
                shutil.copystat(src, dest)
            except OSError:
                pass
            return
        dest.unlink(missing_ok=True)
    shutil.copy2(src, dest)


def _discard_dir(path: Path) -> None:
    if not path.exists() and not path.is_symlink():
        return
    trash_parent = Path(tempfile.mkdtemp(prefix=".trash-", dir=path.parent))
    try:
        os.rename(path, trash_parent / "old")
    except OSError:
        shutil.rmtree(path, ignore_errors=True)
    finally:
        shutil.rmtree(trash_parent, ignore_errors=True)


def _verify_ready_entry(entry: Path, digest: str, parsed: dict) -> dict | None:
    """Verify .ready.json and SHA-256 of cached executable (+ extras); fail closed on any error."""
    if entry.is_symlink() or not entry.is_dir():
        return None
    ready_path = entry / ".ready.json"
    if ready_path.is_symlink() or not ready_path.is_file():
        return None
    try:
        ready = json.loads(ready_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(ready, dict):
        return None
    if (
        ready.get("schema") != CACHE_SCHEMA_VERSION
        or ready.get("digest") != digest
        or ready.get("package") != parsed["package"]
        or ready.get("profile") != parsed["profile"]
        or ready.get("target") != parsed["target"]
    ):
        return None
    exe_meta = ready.get("executable")
    if not isinstance(exe_meta, dict):
        return None
    exe_name = exe_meta.get("name")
    exe_sha = exe_meta.get("sha256")
    exe_size = exe_meta.get("size")
    if (
        exe_name != parsed["package"]
        or not isinstance(exe_sha, str)
        or not HEX64_RE.fullmatch(exe_sha)
        or not isinstance(exe_size, int)
        or exe_size <= 0
    ):
        return None
    payload = entry / "payload"
    if payload.is_symlink() or not payload.is_dir():
        return None
    cached_bin = payload / exe_name
    if cached_bin.is_symlink() or not cached_bin.is_file():
        return None
    st = cached_bin.lstat()
    if st.st_size != exe_size or not (st.st_mode & 0o111):
        return None
    if _sha256_file(cached_bin) != exe_sha:
        return None

    extras = ready.get("extras", [])
    if not isinstance(extras, list):
        return None
    for extra in extras:
        if not isinstance(extra, dict):
            return None
        ename = extra.get("name")
        esha = extra.get("sha256")
        esize = extra.get("size")
        if (
            not isinstance(ename, str)
            or not ename
            or "/" in ename
            or "\\" in ename
            or ename in (".", "..")
            or not isinstance(esha, str)
            or not HEX64_RE.fullmatch(esha)
            or not isinstance(esize, int)
            or esize < 0
        ):
            return None
        epath = payload / ename
        if epath.is_symlink() or not epath.is_file():
            return None
        if epath.lstat().st_size != esize or _sha256_file(epath) != esha:
            return None
    return ready


def _materialize_file(src: Path, dest: Path, expected_sha: str, executable: bool) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if not dest.is_symlink() and dest.is_file():
        try:
            st = dest.lstat()
            if (not executable or (st.st_mode & 0o111)) and _sha256_file(dest) == expected_sha:
                return
        except OSError:
            pass
    tmp = dest.with_name(f".{dest.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        _copy_apfs(src, tmp)
        if executable:
            os.chmod(tmp, stat.S_IMODE(src.lstat().st_mode) | 0o111)
        os.replace(tmp, dest)
    finally:
        tmp.unlink(missing_ok=True)


def _materialize_entry(entry: Path, ready: dict, dest_dir: Path) -> list[Path]:
    payload = entry / "payload"
    exe_meta = ready["executable"]
    exe_dest = dest_dir / exe_meta["name"]
    _materialize_file(payload / exe_meta["name"], exe_dest, exe_meta["sha256"], executable=True)
    materialized = [exe_dest]
    for extra in ready.get("extras", []):
        edest = dest_dir / extra["name"]
        _materialize_file(payload / extra["name"], edest, extra["sha256"], executable=False)
        materialized.append(edest)
    return materialized


def _touch_and_prune(pkg_dir: Path, current_digest: str, *, keep: int = KEEP_GENERATIONS) -> None:
    entry = pkg_dir / current_digest
    others: list[tuple[float, str, Path]] = []
    for child in pkg_dir.iterdir():
        if child.name == current_digest or not HEX64_RE.fullmatch(child.name):
            continue
        if child.is_symlink() or not child.is_dir():
            continue
        try:
            others.append((child.lstat().st_mtime, child.name, child))
        except OSError:
            continue
    others.sort(key=lambda item: item[0], reverse=True)
    newest_other = others[0][0] if others else 0.0
    now = max(time.time(), newest_other + 0.001)
    try:
        os.utime(entry, (now, now))
    except OSError:
        pass

    for _, old_digest, old_path in others[max(0, keep - 1) :]:
        lock_path = pkg_dir / f".{old_digest}.lock"
        if fcntl is None:
            _discard_dir(old_path)
            if not old_path.exists() and not old_path.is_symlink():
                lock_path.unlink(missing_ok=True)
            continue
        # Only prune generations that have no active reader/writer holding their per-key flock.
        lock_fd: int | None = None
        try:
            lock_fd = _open_lock_fd(lock_path)
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                same_inode = os.fstat(lock_fd).st_ino == os.lstat(lock_path).st_ino
            except FileNotFoundError:
                same_inode = False
            if not same_inode:
                continue
            _discard_dir(old_path)
            if not old_path.exists() and not old_path.is_symlink():
                lock_path.unlink(missing_ok=True)
        except OSError as exc:
            if exc.errno not in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
                pass
        finally:
            _unlock_and_close_fd(lock_fd)

    # Sweep any orphaned .<digest>.lock files whose entry directory no longer exists.
    for child in pkg_dir.iterdir():
        match = LOCK_FILE_RE.fullmatch(child.name)
        if not match:
            continue
        lock_digest = match.group(1)
        if lock_digest == current_digest:
            continue
        entry_path = pkg_dir / lock_digest
        if entry_path.exists() or entry_path.is_symlink():
            continue
        _try_remove_orphan_lock(child, entry_path)


def _emit_cargo_json(
    *,
    parsed: dict,
    manifest: Path,
    executable: Path,
    filenames: list[Path],
    fresh: bool,
    artifact_template: dict | None = None,
) -> None:
    if isinstance(artifact_template, dict):
        artifact = json.loads(json.dumps(artifact_template))
    else:
        artifact = {
            "reason": "compiler-artifact",
            "package_id": f"path+file://{manifest.parent}#{parsed['package']}@0.0.0",
            "manifest_path": str(manifest),
            "target": {
                "kind": ["bin"],
                "crate_types": ["bin"],
                "name": parsed["package"],
                "src_path": str(manifest.parent / parsed["member"] / "main.rs"),
                "edition": "2024",
                "doc": True,
                "doctest": False,
                "test": True,
            },
            "profile": {
                "opt_level": "0",
                "debuginfo": 2,
                "debug_assertions": True,
                "overflow_checks": True,
                "test": False,
            },
            "features": parsed["features"],
        }
    artifact["reason"] = "compiler-artifact"
    artifact["manifest_path"] = str(manifest)
    artifact["executable"] = str(executable)
    artifact["filenames"] = [str(p) for p in filenames]
    artifact["fresh"] = fresh
    sys.stdout.write(json.dumps(artifact, separators=(",", ":")) + "\n")
    sys.stdout.write(
        json.dumps({"reason": "build-finished", "success": True}, separators=(",", ":")) + "\n"
    )
    sys.stdout.flush()


def _load_local_cargo_module(nsh_root: Path):
    if len(nsh_root.resolve().parents) < 2:
        return None
    script = nsh_root.resolve().parents[1] / "scripts/local-cargo.py"
    if not script.is_file():
        return None
    spec = importlib.util.spec_from_file_location("areal_local_cargo_slot", script)
    if spec is None or spec.loader is None:
        return None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _should_serialize_target_dir(nsh_root: Path, env: Mapping[str, str]) -> bool:
    """Serialize same-CARGO_TARGET_DIR builds BEFORE taking a global build slot.

    Skipped whenever _AREAL_BUILD_LOCK_HELD=1 (an outer caller already holds a build slot) so
    the lock order can never invert to Slot -> TargetDir and deadlock under 1-slot setups.
    """
    if fcntl is None:
        return False
    if env.get("_AREAL_BUILD_LOCK_HELD") == "1":
        return False
    mod = _load_local_cargo_module(nsh_root)
    if mod is not None and hasattr(mod, "should_use_build_lock"):
        return bool(mod.should_use_build_lock(env))
    if _env_falsy(env.get("AREAL_BUILD_LOCK")):
        return False
    if any((env.get(k) or "").strip().lower() == "true" for k in ("CI", "GITHUB_ACTIONS")):
        return False
    return True


@contextmanager
def acquire_target_build_lock(nsh_root: Path, env: Mapping[str, str]) -> Iterator[None]:
    """Ensure at most one nsh-cargo miss targeting the same CARGO_TARGET_DIR holds a build slot."""
    if not _should_serialize_target_dir(nsh_root, env):
        yield
        return
    target_dir_raw = (env.get("CARGO_TARGET_DIR") or "").strip()
    if not target_dir_raw:
        yield
        return
    target_dir = Path(target_dir_raw).expanduser().resolve()
    target_dir.mkdir(parents=True, exist_ok=True)
    if target_dir.is_symlink() or not target_dir.is_dir():
        raise UnsafeInputError(f"unsafe target directory: {target_dir}")
    fd = _open_lock_fd(target_dir / ".nsh-test-cache-target-build.lock")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        _unlock_and_close_fd(fd)


@contextmanager
def acquire_local_cargo_slot(nsh_root: Path, env: Mapping[str, str]) -> Iterator[None]:
    """Acquire scripts/local-cargo.py build slot only during real Cargo compilation."""
    mod = _load_local_cargo_module(nsh_root)
    if mod is None or not hasattr(mod, "acquire_build_slot"):
        yield
        return
    with mod.acquire_build_slot(env):
        yield


def _default_sccache_uds(cache_dir: Path) -> str | None:
    """Return a short deterministic POSIX UDS path isolating this SCCACHE_DIR's sccache daemon."""
    if sys.platform == "win32":
        return None
    uid = os.getuid() if hasattr(os, "getuid") else 0
    digest = _sha256_bytes(str(cache_dir.resolve()).encode("utf-8"))[:12]
    sock_name = f"areal-sccache-{uid}-{digest}.sock"
    for base in (Path("/tmp"), Path(tempfile.gettempdir())):
        if base.is_dir() and os.access(base, os.W_OK | os.X_OK):
            candidate = str(base / sock_name)
            if len(candidate.encode("utf-8")) <= 96:
                return candidate
    return None


def _is_sccache_wrapper(wrapper: str) -> bool:
    name = Path(wrapper.strip()).name.lower()
    return name in ("sccache", "sccache.exe")


def _canonicalize_linker_env(child_env: dict[str, str], nsh_root: Path) -> None:
    """Point local-linker-wrapper.sh to primary worktree when byte-identical to avoid Cargo/sccache splits."""
    key = "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER"
    raw = (child_env.get(key) or "").strip()
    if not raw:
        return
    current = Path(raw)
    if current.name != "local-linker-wrapper.sh" or current.is_symlink() or not current.is_file():
        return
    nsh_resolved = nsh_root.resolve()
    if len(nsh_resolved.parents) < 2:
        return
    repo_root = nsh_resolved.parents[1]
    if not (repo_root / ".git").exists():
        return
    wt_out = _command_output(
        ["git", "worktree", "list", "--porcelain"], cwd=repo_root, env=child_env
    )
    primary_root: Path | None = None
    for line in wt_out.splitlines():
        if line.startswith("worktree "):
            primary_root = Path(line[len("worktree ") :]).resolve()
            break
    if primary_root is None:
        return
    primary_linker = primary_root / ".agents/scripts/local-linker-wrapper.sh"
    if (
        primary_linker.is_file()
        and not primary_linker.is_symlink()
        and os.access(primary_linker, os.X_OK)
        and primary_linker.resolve() != current.resolve()
        and _sha256_file(primary_linker) == _sha256_file(current)
    ):
        child_env[key] = str(primary_linker)


def _probe_sccache(
    sccache_bin: str,
    rustc_bin: str,
    cache_dir: Path,
    env: Mapping[str, str],
    *,
    uds_path: str | None = None,
) -> bool:
    key = (sccache_bin, rustc_bin, str(cache_dir), uds_path or "")
    if key in _SCCACHE_PROBED:
        return _SCCACHE_PROBED[key]
    probe_env = dict(env)
    probe_env["SCCACHE_DIR"] = str(cache_dir)
    probe_env.setdefault("SCCACHE_CACHE_SIZE", "20G")
    if (
        uds_path
        and not (probe_env.get("SCCACHE_SERVER_UDS") or "").strip()
        and not (probe_env.get("SCCACHE_SERVER_PORT") or "").strip()
    ):
        probe_env["SCCACHE_SERVER_UDS"] = uds_path
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        ver = sp.run(
            [sccache_bin, "--version"],
            env=probe_env,
            stdout=sp.DEVNULL,
            stderr=sp.DEVNULL,
            timeout=5,
            check=False,
        )
        if ver.returncode != 0:
            _SCCACHE_PROBED[key] = False
            return False
        res = sp.run(
            [sccache_bin, rustc_bin, "--version"],
            env=probe_env,
            stdout=sp.DEVNULL,
            stderr=sp.DEVNULL,
            timeout=8,
            check=False,
        )
        ok = res.returncode == 0
    except (OSError, sp.TimeoutExpired):
        ok = False
    _SCCACHE_PROBED[key] = ok
    return ok


def prepare_miss_build_env(env: Mapping[str, str], nsh_root: Path) -> dict[str, str]:
    """Enable isolated persistent sccache & normalize Cargo env on cold stock-rustup nsh-cargo misses."""
    child_env = dict(env)
    child_env["_AREAL_BUILD_LOCK_HELD"] = "1"
    _canonicalize_linker_env(child_env, nsh_root)
    if any((child_env.get(k) or "").strip().lower() == "true" for k in ("CI", "GITHUB_ACTIONS")):
        return child_env
    if _env_falsy(child_env.get("AREAL_NSH_SCCACHE")):
        return child_env
    # Respect explicit AREAL_DISABLE_SCCACHE=1 outside with-ci-env.sh (which only disables sccache
    # for huacnlee/cargo, whereas nsh-cargo runs stock rustup cargo).
    if _env_truthy(child_env.get("AREAL_DISABLE_SCCACHE")) and not _env_truthy(
        child_env.get("AREAL_WITH_CI_ENV_ACTIVE")
    ):
        return child_env

    existing_dir = (child_env.get("SCCACHE_DIR") or "").strip()
    if existing_dir:
        sccache_dir = Path(existing_dir).expanduser()
    else:
        home = Path(child_env.get("HOME") or str(Path.home())).expanduser()
        sccache_dir = home / "Library/Caches/areal-harness/ci/sccache"

    def _apply_sccache_env(wrapper_bin: str) -> None:
        child_env["RUSTC_WRAPPER"] = wrapper_bin
        child_env["SCCACHE_DIR"] = str(sccache_dir)
        child_env.setdefault("SCCACHE_CACHE_SIZE", "20G")
        if not (child_env.get("CARGO_INCREMENTAL") or "").strip():
            # sccache cannot cache rustc invocations that pass -C incremental=...
            child_env["CARGO_INCREMENTAL"] = "0"
        if (
            not (child_env.get("SCCACHE_SERVER_UDS") or "").strip()
            and not (child_env.get("SCCACHE_SERVER_PORT") or "").strip()
        ):
            uds = _default_sccache_uds(sccache_dir)
            if uds:
                child_env["SCCACHE_SERVER_UDS"] = uds

    existing_wrapper = (child_env.get("RUSTC_WRAPPER") or "").strip()
    if existing_wrapper:
        if _is_sccache_wrapper(existing_wrapper):
            _apply_sccache_env(existing_wrapper)
        return child_env

    sccache_bin = shutil.which("sccache", path=child_env.get("PATH"))
    if not sccache_bin:
        for fallback in ("/opt/homebrew/bin/sccache", "/usr/local/bin/sccache"):
            if os.path.isfile(fallback) and os.access(fallback, os.X_OK):
                sccache_bin = fallback
                break
    if not sccache_bin:
        return child_env

    rustc_bin = (child_env.get("RUSTC") or "").strip() or shutil.which(
        "rustc", path=child_env.get("PATH")
    )
    if not rustc_bin:
        return child_env

    uds_path = (
        None
        if (child_env.get("SCCACHE_SERVER_UDS") or "").strip()
        or (child_env.get("SCCACHE_SERVER_PORT") or "").strip()
        else _default_sccache_uds(sccache_dir)
    )
    if _probe_sccache(sccache_bin, rustc_bin, sccache_dir, child_env, uds_path=uds_path):
        _apply_sccache_env(sccache_bin)
    return child_env


def _codesign_if_needed(path: Path, identity: str | None) -> None:
    if not identity:
        return
    if not re.fullmatch(r"[a-fA-F0-9]{40}", identity):
        sys.exit("NSH_HELPER_IDENTITY must be a certificate SHA-1 fingerprint")
    verify = ["codesign", "--verify", "--strict", f'-R=certificate leaf = H"{identity}"', str(path)]
    if sp.run(verify, stderr=sp.DEVNULL).returncode:
        sp.run(
            ["codesign", "--force", "--sign", identity, "--timestamp=none", str(path)], check=True
        )
        sp.run(verify, check=True)


def _has_json_message_format(args: list[str]) -> bool:
    for i, tok in enumerate(args):
        if tok.startswith("--message-format=") and "json" in tok.split("=", 1)[1]:
            return True
        if tok == "--message-format" and i + 1 < len(args) and "json" in args[i + 1]:
            return True
    return False


def _publish_to_cache(
    *,
    pkg_dir: Path,
    digest: str,
    parsed: dict,
    executable: Path,
    extras: list[Path],
    artifact: dict,
) -> dict:
    stage = Path(tempfile.mkdtemp(prefix=f".building-{os.getpid()}-", dir=pkg_dir))
    try:
        payload = stage / "payload"
        payload.mkdir(mode=0o700)
        exe_sha = _sha256_file(executable)
        exe_st = executable.lstat()
        staged_exe = payload / executable.name
        _copy_apfs(executable, staged_exe)
        os.chmod(staged_exe, stat.S_IMODE(exe_st.st_mode) | 0o111)
        if _sha256_file(staged_exe) != exe_sha:
            raise RuntimeError("staged executable SHA-256 mismatch")

        extra_rows: list[dict] = []
        for extra in extras:
            if extra.is_symlink() or not extra.is_file():
                continue
            esha = _sha256_file(extra)
            est = extra.lstat()
            staged_extra = payload / extra.name
            _copy_apfs(extra, staged_extra)
            if _sha256_file(staged_extra) != esha:
                raise RuntimeError(f"staged extra artifact SHA-256 mismatch: {extra.name}")
            extra_rows.append(
                {
                    "name": extra.name,
                    "sha256": esha,
                    "size": est.st_size,
                    "mode": stat.S_IMODE(est.st_mode),
                }
            )

        ready = {
            "schema": CACHE_SCHEMA_VERSION,
            "digest": digest,
            "package": parsed["package"],
            "profile": parsed["profile"],
            "target": parsed["target"],
            "executable": {
                "name": executable.name,
                "sha256": exe_sha,
                "size": exe_st.st_size,
                "mode": stat.S_IMODE(exe_st.st_mode),
            },
            "extras": extra_rows,
            "artifact": artifact,
        }
        (stage / ".ready.json").write_text(
            json.dumps(ready, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )

        entry = pkg_dir / digest
        if entry.exists() or entry.is_symlink():
            _discard_dir(entry)
        os.rename(stage, entry)
        return ready
    finally:
        if stage.exists():
            shutil.rmtree(stage, ignore_errors=True)


def run_cached_build(
    *,
    nsh_root: Path,
    cargo_cmd_prefix: list[str],
    args: list[str],
    manifest: Path,
    platform_source: Path,
    identity: str | None,
    env: Mapping[str, str],
) -> int | None:
    """Handle cacheable nsh-cargo builds; return exit code if handled, or None to fallback."""
    if not cache_enabled(env):
        return None
    parsed = parse_build_invocation(args)
    if parsed is None:
        return None

    target_dir_raw = (env.get("CARGO_TARGET_DIR") or "").strip()
    if not target_dir_raw:
        return None
    target_dir = Path(target_dir_raw).expanduser().resolve()
    dest_dir = (
        target_dir / parsed["target"] / parsed["profile"]
        if parsed["target"]
        else target_dir / parsed["profile"]
    )
    expected = dest_dir / parsed["package"]
    cwd = Path.cwd().resolve()

    try:
        digest = compute_cache_key(
            nsh_root=nsh_root,
            workspace=manifest.parent,
            platform_source=platform_source,
            parsed=parsed,
            env=env,
            cwd=cwd,
        )
    except UnsafeInputError as exc:
        print(f"[nsh-test-cache] bypassing cache ({exc})", file=sys.stderr)
        return None

    cache_root = default_cache_dir(env)
    pkg_dir = cache_root / parsed["package"]
    entry = pkg_dir / digest
    retention = keep_generations(env)

    # Phase 1: Lock-free-of-build-slot fast check under strict Dest -> Key ordering.
    # Holding _dest_flock prevents a concurrent hit from clobbering an in-progress miss on
    # the same target/profile/package path before that miss captures & publishes its binary.
    with _dest_flock(target_dir, expected):
        with _key_flock(pkg_dir, digest):
            if entry.exists() or entry.is_symlink():
                ready = _verify_ready_entry(entry, digest, parsed)
                if ready is not None:
                    files = _materialize_entry(entry, ready, dest_dir)
                    _touch_and_prune(pkg_dir, digest, keep=retention)
                    _emit_cargo_json(
                        parsed=parsed,
                        manifest=manifest,
                        executable=files[0],
                        filenames=files,
                        fresh=True,
                        artifact_template=ready.get("artifact"),
                    )
                    return 0
                print(
                    f"[nsh-test-cache] corrupt or stale cache entry {digest[:12]} for "
                    f"{parsed['package']}; rebuilding",
                    file=sys.stderr,
                )
                _discard_dir(entry)

    # Phase 2: Cache MISS — strict global lock order: TargetDir -> Slot -> Dest -> Key.
    # Acquiring TargetDir BEFORE Slot prevents two concurrent NSH misses targeting the same
    # CARGO_TARGET_DIR from hogging both heavy-build slots while one sits idle on Cargo's lock.
    with acquire_target_build_lock(nsh_root, env):
        # Fast re-check BEFORE acquiring a global build slot in case the previous TargetDir holder
        # just populated the exact same key (e.g. two concurrent pure-TS worktrees on main).
        try:
            recheck_digest = compute_cache_key(
                nsh_root=nsh_root,
                workspace=manifest.parent,
                platform_source=platform_source,
                parsed=parsed,
                env=env,
                cwd=cwd,
            )
        except UnsafeInputError as exc:
            print(f"[nsh-test-cache] bypassing cache ({exc})", file=sys.stderr)
            return None
        recheck_entry = pkg_dir / recheck_digest
        with _dest_flock(target_dir, expected):
            with _key_flock(pkg_dir, recheck_digest):
                if recheck_entry.exists() or recheck_entry.is_symlink():
                    ready = _verify_ready_entry(recheck_entry, recheck_digest, parsed)
                    if ready is not None:
                        files = _materialize_entry(recheck_entry, ready, dest_dir)
                        _touch_and_prune(pkg_dir, recheck_digest, keep=retention)
                        _emit_cargo_json(
                            parsed=parsed,
                            manifest=manifest,
                            executable=files[0],
                            filenames=files,
                            fresh=True,
                            artifact_template=ready.get("artifact"),
                        )
                        return 0
                    _discard_dir(recheck_entry)

        with acquire_local_cargo_slot(nsh_root, env):
            with _dest_flock(target_dir, expected):
                # Recompute full input digest + stat snapshot AFTER acquiring slot & destination lock.
                try:
                    digest, pre_snapshot = _compute_cache_state(
                        nsh_root=nsh_root,
                        workspace=manifest.parent,
                        platform_source=platform_source,
                        parsed=parsed,
                        env=env,
                        cwd=cwd,
                    )
                except UnsafeInputError as exc:
                    print(f"[nsh-test-cache] bypassing cache ({exc})", file=sys.stderr)
                    return None

                entry = pkg_dir / digest
                with _key_flock(pkg_dir, digest):
                    # Re-check after acquiring locks in case a concurrent builder already published.
                    if entry.exists() or entry.is_symlink():
                        ready = _verify_ready_entry(entry, digest, parsed)
                        if ready is not None:
                            files = _materialize_entry(entry, ready, dest_dir)
                            _touch_and_prune(pkg_dir, digest, keep=retention)
                            _emit_cargo_json(
                                parsed=parsed,
                                manifest=manifest,
                                executable=files[0],
                                filenames=files,
                                fresh=True,
                                artifact_template=ready.get("artifact"),
                            )
                            return 0
                        _discard_dir(entry)

                    build_args = list(args)
                    if not _has_json_message_format(build_args):
                        build_args.append("--message-format=json-render-diagnostics")
                    build_env = prepare_miss_build_env(env, nsh_root)
                    result = sp.run(cargo_cmd_prefix + build_args, env=build_env, stdout=sp.PIPE)
                    if result.returncode != 0:
                        return result.returncode

                    messages = [
                        json.loads(line)
                        for line in result.stdout.splitlines()
                        if line.startswith(b"{")
                    ]
                    matching = [
                        m
                        for m in messages
                        if m.get("reason") == "compiler-artifact"
                        and m.get("executable")
                        and m.get("target", {}).get("name") == parsed["package"]
                    ]
                    if not matching:
                        sys.exit(
                            f"nsh-cargo: missing compiler-artifact executable for {parsed['package']}"
                        )
                    artifact = matching[-1]
                    built_path = Path(artifact["executable"]).resolve()
                    if built_path != expected.resolve() or expected.is_symlink():
                        sys.exit(f"unexpected helper path: {built_path} vs {expected}")

                    _codesign_if_needed(built_path, identity)

                    extras: list[Path] = []
                    for raw_fname in artifact.get("filenames", []):
                        fpath = Path(raw_fname).resolve()
                        if (
                            fpath != built_path
                            and fpath.parent == built_path.parent
                            and fpath.suffix == ".dylib"
                            and fpath.is_file()
                            and not fpath.is_symlink()
                        ):
                            extras.append(fpath)

                    # Recompute full input digest + stat snapshot AFTER Cargo completes so mid-build
                    # source/lockfile/config mutations NEVER poison the original cache key.
                    stable = False
                    try:
                        post_digest, post_snapshot = _compute_cache_state(
                            nsh_root=nsh_root,
                            workspace=manifest.parent,
                            platform_source=platform_source,
                            parsed=parsed,
                            env=env,
                            cwd=cwd,
                        )
                        if post_digest == digest and post_snapshot == pre_snapshot:
                            stable = True
                        else:
                            print(
                                f"[nsh-test-cache] inputs changed during build "
                                f"({digest[:12]} -> {post_digest[:12]}); skipping cache publication",
                                file=sys.stderr,
                            )
                    except UnsafeInputError as exc:
                        print(
                            f"[nsh-test-cache] inputs became unsafe during build ({exc}); "
                            "skipping cache publication",
                            file=sys.stderr,
                        )

                    if stable:
                        _publish_to_cache(
                            pkg_dir=pkg_dir,
                            digest=digest,
                            parsed=parsed,
                            executable=built_path,
                            extras=extras,
                            artifact=artifact,
                        )
                        _touch_and_prune(pkg_dir, digest, keep=retention)

                    _emit_cargo_json(
                        parsed=parsed,
                        manifest=manifest,
                        executable=built_path,
                        filenames=[built_path, *extras],
                        fresh=bool(artifact.get("fresh", False)),
                        artifact_template=artifact,
                    )
                    return 0
