#!/usr/bin/env python3
"""SHA-256 校验的 CI Rust 工具安装、mold 探针、main 缓存回收与 nextest 分片校验。"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path, PurePosixPath
import platform
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from typing import Any, Callable
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_MAX_CACHE_BYTES = 8_000_000_000
# 两个平台可能在任一门禁回收前同时保存 Linux 2300M + macOS 1200M sccache、两份 Core 及 clippy。
# 10 GiB 仓库预留 5 GiB 写入空间，超额时优先回收旧代 sccache/clippy、冷 BuildKit 层与旧 Core，受保护的最新代仍优先于该目标。
MAIN_CACHE_TARGET_BYTES = 5 * 1024**3
MAX_CACHE_PAGES = 10
MAX_CACHE_DELETIONS = 64
DEFAULT_MAIN_REF = "refs/heads/main"
DOWNLOAD_ATTEMPTS = 4
DOWNLOAD_TIMEOUT_SECONDS = 60


@dataclass(frozen=True)
class ToolSpec:
    tool: str
    version: str
    os_name: str
    arch: str
    url: str
    archive_sha256: str
    member: str
    binary_name: str
    binary_sha256: str
    symlinks: tuple[tuple[str, str], ...] = ()


@dataclass(frozen=True)
class CacheRetentionRule:
    bucket: str
    prefixes: tuple[str, ...]
    keep: int | None
    pressure_priority: int = 0


# 均来自官方 GitHub Release 实测下载计算的 SHA-256 摘要，禁止猜测或跳过校验。
PINNED_TOOLS: dict[tuple[str, str, str], ToolSpec] = {
    ("sccache", "Linux", "x86_64"): ToolSpec(
        tool="sccache",
        version="v0.21.0",
        os_name="Linux",
        arch="x86_64",
        url=(
            "https://github.com/mozilla/sccache/releases/download/"
            "v0.21.0/sccache-v0.21.0-x86_64-unknown-linux-musl.tar.gz"
        ),
        archive_sha256="178e37c0b0d48f8f95f72b6ea9e1f2c1327be93822dc98de36d25c851dc65c80",
        member="sccache-v0.21.0-x86_64-unknown-linux-musl/sccache",
        binary_name="sccache",
        binary_sha256="0d9adcd5f95857aa5a4e04bd9db0d22e95c9f0c395f34f9a85d40e7e233c0889",
    ),
    ("sccache", "Darwin", "arm64"): ToolSpec(
        tool="sccache",
        version="v0.21.0",
        os_name="Darwin",
        arch="arm64",
        url=(
            "https://github.com/mozilla/sccache/releases/download/"
            "v0.21.0/sccache-v0.21.0-aarch64-apple-darwin.tar.gz"
        ),
        archive_sha256="64d017986906adbec6cadbae46d3c43ede9ce9a330c5a79fc4f00aaa80abecb1",
        member="sccache-v0.21.0-aarch64-apple-darwin/sccache",
        binary_name="sccache",
        binary_sha256="0664dcc45493f213175a68e1ac2f15bd15806b49f85929075944b00cddc364b1",
    ),
    ("mold", "Linux", "x86_64"): ToolSpec(
        tool="mold",
        version="v3.0.0",
        os_name="Linux",
        arch="x86_64",
        url=(
            "https://github.com/rui314/mold/releases/download/v3.0.0/mold-3.0.0-x86_64-linux.tar.gz"
        ),
        archive_sha256="6c90d4a474c7c0409dfb575be03a5345878ac14fdba18de8b40fa58c60121189",
        member="mold-3.0.0-x86_64-linux/bin/mold",
        binary_name="mold",
        binary_sha256="ada05c08a5686fdc8cf047f946f6c9b5163b7181ee7c500f7a904bcb750642a3",
        # clang -fuse-ld=mold 在 PATH 中查找 ld.mold，安装时显式建立受控相对链接。
        symlinks=(("ld.mold", "mold"),),
    ),
    ("cargo-nextest", "Linux", "x86_64"): ToolSpec(
        tool="cargo-nextest",
        version="0.9.152",
        os_name="Linux",
        arch="x86_64",
        url=(
            "https://github.com/nextest-rs/nextest/releases/download/"
            "cargo-nextest-0.9.152/cargo-nextest-0.9.152-x86_64-unknown-linux-gnu.tar.gz"
        ),
        archive_sha256="d039b43c3e0958441b6ad0a39c8884d018b3d2e8fb9928f209074b1100b5e17a",
        member="cargo-nextest",
        binary_name="cargo-nextest",
        binary_sha256="eae075c1f810a15aa3ffa31d774d2a9e3dbbbab3d0a1b8c3abad4f2cdb64c2b3",
    ),
}

# 按创建时间保留各平台最新代。超额时依次回收备用编译缓存、冷层和旧 Core，保护最新代。
CACHE_RETENTION_RULES: tuple[CacheRetentionRule, ...] = (
    CacheRetentionRule(
        bucket="sccache-Linux-X64",
        prefixes=("sccache-v1-Linux-X64-",),
        keep=2,
        pressure_priority=1,
    ),
    CacheRetentionRule(
        bucket="sccache-macOS-ARM64",
        prefixes=("sccache-v1-macOS-ARM64-",),
        keep=2,
        pressure_priority=1,
    ),
    CacheRetentionRule(
        bucket="clippy-target-Linux-X64",
        prefixes=("clippy-target-v1-Linux-X64-",),
        keep=2,
        pressure_priority=1,
    ),
    CacheRetentionRule(
        bucket="core-prebuilt-Linux-X64",
        prefixes=("core-prebuilt-v1-Linux-X64-", "core-prebuilt-v2-Linux-X64-"),
        keep=4,
        pressure_priority=3,
    ),
    CacheRetentionRule(
        bucket="core-prebuilt-macOS-ARM64",
        prefixes=("core-prebuilt-v1-macOS-ARM64-",),
        keep=4,
        pressure_priority=3,
    ),
    CacheRetentionRule(
        bucket="gui-tasks-Linux",
        prefixes=("gui-tasks-Linux-",),
        keep=3,
    ),
    CacheRetentionRule("retired-rust-host", ("v0-rust-host-",), keep=0),
    CacheRetentionRule("buildkit", ("buildkit-blob-1-sha256:",), keep=None, pressure_priority=2),
    CacheRetentionRule("release-sccache", ("release-sccache-v1-Linux-X64-",), keep=1),
)
CLOSED_PR_PREFIXES = tuple(prefix for rule in CACHE_RETENTION_RULES for prefix in rule.prefixes) + (
    "nsh-sccache-",
    "node-cache-",
    "gui-deps-",
)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def require_executable(path: Path, label: str = "executable") -> Path:
    """校验预编译可执行文件存在、为常规文件且具备执行权限，任一不满足立即失败。"""
    if not path.exists():
        raise ValueError(f"missing {label}: {path}")
    if not path.is_file():
        raise ValueError(f"{label} is not a regular file: {path}")
    if not os.access(path, os.X_OK):
        raise ValueError(f"{label} is not executable: {path}")
    return path


def ensure_within_directory(base: Path, candidate: Path) -> Path:
    """防止 manifest 中的相对路径或符号链接逃逸出预编译产物根目录。"""
    resolved_base = base.resolve()
    resolved_candidate = candidate.resolve()
    if not resolved_candidate.is_relative_to(resolved_base):
        raise ValueError(f"path escapes base directory {resolved_base}: {candidate}")
    return resolved_candidate


def normalize_os(value: str | None = None) -> str:
    raw = (value or platform.system()).strip().lower()
    if raw == "linux":
        return "Linux"
    if raw in ("darwin", "macos"):
        return "Darwin"
    raise ValueError(f"unsupported OS: {value or platform.system()}")


def normalize_arch(value: str | None = None) -> str:
    raw = (value or platform.machine()).strip().lower()
    if raw in ("x86_64", "amd64", "x64"):
        return "x86_64"
    if raw in ("arm64", "aarch64"):
        return "arm64"
    raise ValueError(f"unsupported architecture: {value or platform.machine()}")


def default_tools_for_platform(os_name: str, arch: str) -> list[str]:
    ordered = ("sccache", "mold", "cargo-nextest")
    return [tool for tool in ordered if (tool, os_name, arch) in PINNED_TOOLS]


def resolve_tool_spec(tool: str, os_name: str, arch: str) -> ToolSpec:
    spec = PINNED_TOOLS.get((tool, os_name, arch))
    if spec is None:
        raise ValueError(f"tool {tool!r} is not supported on {os_name}/{arch}")
    return spec


def _normalize_archive_path(raw: str, *, allow_empty: bool = False) -> tuple[str, ...]:
    if not raw or "\x00" in raw:
        raise ValueError(f"unsafe tar member path: {raw!r}")
    if raw.startswith(("/", "\\")):
        raise ValueError(f"absolute tar member path rejected: {raw!r}")
    normalized = raw.replace("\\", "/")
    parts: list[str] = []
    for part in PurePosixPath(normalized).parts:
        if part in ("", "."):
            continue
        if part == "..":
            raise ValueError(f"tar path traversal rejected: {raw!r}")
        if ":" in part and not parts:
            raise ValueError(f"drive-prefixed tar path rejected: {raw!r}")
        parts.append(part)
    if not parts and not allow_empty:
        raise ValueError(f"empty tar member path rejected: {raw!r}")
    return tuple(parts)


def _validate_link_target(
    member_parts: tuple[str, ...], linkname: str, *, is_symlink: bool
) -> None:
    if not linkname or "\x00" in linkname:
        raise ValueError(f"unsafe tar link target: {linkname!r}")
    if linkname.startswith(("/", "\\")):
        raise ValueError(f"absolute tar link target rejected: {linkname!r}")
    normalized = linkname.replace("\\", "/")
    base = list(member_parts[:-1]) if is_symlink else []
    for part in PurePosixPath(normalized).parts:
        if part in ("", "."):
            continue
        if part == "..":
            if not base:
                raise ValueError(f"escaping tar link target rejected: {linkname!r}")
            base.pop()
        else:
            if ":" in part and not base:
                raise ValueError(f"drive-prefixed tar link target rejected: {linkname!r}")
            base.append(part)


def validate_tar_members(archive: tarfile.TarFile) -> dict[tuple[str, ...], tarfile.TarInfo]:
    """在提取前扫描全部 tar 条目，拦截路径穿越、越界链接与设备文件。"""
    indexed: dict[tuple[str, ...], tarfile.TarInfo] = {}
    for member in archive.getmembers():
        parts = _normalize_archive_path(member.name, allow_empty=member.isdir())
        if member.isdev() or member.ischr() or member.isblk() or member.isfifo():
            raise ValueError(f"special device tar member rejected: {member.name!r}")
        if member.issym():
            _validate_link_target(parts, member.linkname, is_symlink=True)
        elif member.islnk():
            _validate_link_target(parts, member.linkname, is_symlink=False)
        elif not (member.isfile() or member.isdir()):
            raise ValueError(f"unsupported tar member type rejected: {member.name!r}")
        if parts:
            indexed[parts] = member
    return indexed


def extract_verified_binary(archive_bytes: bytes, spec: ToolSpec) -> bytes:
    """先校验整包 SHA-256，再校验归档安全性并仅提取目标常规可执行文件。"""
    actual_archive_sha = sha256_bytes(archive_bytes)
    if actual_archive_sha != spec.archive_sha256:
        raise ValueError(
            f"{spec.tool} archive SHA-256 mismatch: expected {spec.archive_sha256}, "
            f"got {actual_archive_sha}"
        )
    expected_parts = _normalize_archive_path(spec.member)
    with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:*") as archive:
        members = validate_tar_members(archive)
        target = members.get(expected_parts)
        if target is None:
            raise ValueError(f"{spec.tool} archive missing expected member {spec.member!r}")
        if not target.isfile():
            raise ValueError(
                f"{spec.tool} target member {spec.member!r} must be a regular file, not a link"
            )
        stream = archive.extractfile(target)
        if stream is None:
            raise ValueError(f"{spec.tool} archive failed to read member {spec.member!r}")
        binary_bytes = stream.read()
    actual_binary_sha = sha256_bytes(binary_bytes)
    if actual_binary_sha != spec.binary_sha256:
        raise ValueError(
            f"{spec.tool} extracted binary SHA-256 mismatch: expected {spec.binary_sha256}, "
            f"got {actual_binary_sha}"
        )
    return binary_bytes


def download_bytes(url: str, *, attempts: int = DOWNLOAD_ATTEMPTS) -> bytes:
    last_error: Exception | None = None
    for attempt in range(attempts):
        try:
            with urllib.request.urlopen(url, timeout=DOWNLOAD_TIMEOUT_SECONDS) as response:
                return response.read()
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            last_error = error
            if attempt == attempts - 1:
                raise
            time.sleep(2 * (attempt + 1))
    raise last_error or RuntimeError(f"failed to download {url}")


def stage_executable(source: Path, destination: Path) -> None:
    # macOS 会缓存已映射 inode 的签名，原地覆盖可能让下一次启动收到 SIGKILL。
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as directory:
        staged = Path(directory) / destination.name
        shutil.copy2(source, staged)
        staged.chmod(0o755)
        os.replace(staged, destination)


def _write_executable_atomic(destination: Path, content: bytes) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as handle:
        handle.write(content)
        staged = Path(handle.name)
    try:
        staged.chmod(0o755)
        os.replace(staged, destination)
    except Exception:
        staged.unlink(missing_ok=True)
        raise


def _ensure_relative_symlink(bin_dir: Path, link_name: str, target_name: str) -> None:
    link_path = bin_dir / link_name
    if link_path.is_symlink() and os.readlink(link_path) == target_name:
        return
    temp_link = bin_dir / f".{link_name}.{os.getpid()}.tmp"
    temp_link.unlink(missing_ok=True)
    os.symlink(target_name, temp_link)
    os.replace(temp_link, link_path)


def _symlinks_intact(bin_dir: Path, spec: ToolSpec) -> bool:
    for link_name, target_name in spec.symlinks:
        link_path = bin_dir / link_name
        if not link_path.is_symlink() or os.readlink(link_path) != target_name:
            return False
    return True


def _is_cached_tool_valid(bin_dir: Path, spec: ToolSpec) -> bool:
    binary_path = bin_dir / spec.binary_name
    if not binary_path.is_file() or binary_path.is_symlink() or not os.access(binary_path, os.X_OK):
        return False
    if sha256_file(binary_path) != spec.binary_sha256:
        return False
    return _symlinks_intact(bin_dir, spec)


def append_github_path(github_path: Path, bin_dir: Path) -> bool:
    resolved = str(bin_dir.resolve())
    github_path.parent.mkdir(parents=True, exist_ok=True)
    existing = github_path.read_text(encoding="utf-8").splitlines() if github_path.exists() else []
    if resolved in existing:
        return False
    with github_path.open("a", encoding="utf-8") as handle:
        handle.write(resolved + "\n")
    return True


def default_install_dest() -> Path:
    runner_temp = os.environ.get("RUNNER_TEMP")
    if runner_temp:
        return Path(runner_temp) / "ci-rust-tools"
    return ROOT / ".local/tools/ci-rust-tools"


def install_tools(
    *,
    tools: list[str] | None = None,
    dest: Path | None = None,
    os_name: str | None = None,
    arch: str | None = None,
    github_path: Path | None = None,
    fetcher: Callable[[str], bytes] | None = None,
) -> dict[str, Any]:
    fetch_fn = download_bytes if fetcher is None else fetcher
    resolved_os = normalize_os(os_name)
    resolved_arch = normalize_arch(arch)
    selected = tools if tools else default_tools_for_platform(resolved_os, resolved_arch)
    if not selected:
        raise ValueError(f"no pinned tools defined for {resolved_os}/{resolved_arch}")
    base_dir = (dest or default_install_dest()).resolve()
    bin_dir = base_dir / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)

    results: list[dict[str, Any]] = []
    for tool in selected:
        spec = resolve_tool_spec(tool, resolved_os, resolved_arch)
        binary_path = bin_dir / spec.binary_name
        if _is_cached_tool_valid(bin_dir, spec):
            results.append(
                {
                    "tool": spec.tool,
                    "version": spec.version,
                    "path": str(binary_path),
                    "status": "cached",
                    "binarySha256": spec.binary_sha256,
                }
            )
            continue

        archive_bytes = fetch_fn(spec.url)
        binary_bytes = extract_verified_binary(archive_bytes, spec)
        _write_executable_atomic(binary_path, binary_bytes)
        for link_name, target_name in spec.symlinks:
            _ensure_relative_symlink(bin_dir, link_name, target_name)
        receipt_path = bin_dir / f".{spec.binary_name}.receipt.json"
        receipt_path.write_text(
            json.dumps(
                {
                    "tool": spec.tool,
                    "version": spec.version,
                    "os": spec.os_name,
                    "arch": spec.arch,
                    "archiveSha256": spec.archive_sha256,
                    "binarySha256": spec.binary_sha256,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        results.append(
            {
                "tool": spec.tool,
                "version": spec.version,
                "path": str(binary_path),
                "status": "installed",
                "binarySha256": spec.binary_sha256,
            }
        )

    github_path_updated = False
    if github_path is not None:
        github_path_updated = append_github_path(github_path, bin_dir)

    return {
        "os": resolved_os,
        "arch": resolved_arch,
        "binDir": str(bin_dir),
        "githubPathUpdated": github_path_updated,
        "tools": results,
    }


def verify_linux_mold(
    *,
    bin_dir: Path | None = None,
    env: dict[str, str] | None = None,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
) -> dict[str, Any]:
    """编译最小临时 crate 验证 clang + mold 链接路径未被 RUSTFLAGS 覆盖且真实命中 mold。"""
    run_fn = subprocess.run if runner is None else runner
    effective_env = dict(os.environ if env is None else env)
    for conflicting in ("RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS"):
        if effective_env.get(conflicting):
            raise ValueError(
                f"{conflicting} must be unset when verifying CARGO_TARGET_*_RUSTFLAGS for mold"
            )
    if bin_dir is not None:
        resolved_bin = bin_dir.resolve()
        require_executable(resolved_bin / "mold", "mold binary")
        require_executable(resolved_bin / "ld.mold", "ld.mold linker symlink")
        effective_env["PATH"] = f"{resolved_bin}{os.pathsep}{effective_env.get('PATH', '')}"

    effective_env.pop("RUSTC_WRAPPER", None)
    effective_env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER"] = "clang"
    effective_env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS"] = (
        "-C link-arg=-fuse-ld=mold -C link-arg=-Wl,-v"
    )

    with tempfile.TemporaryDirectory(prefix="areal-mold-smoke-") as temporary:
        crate_dir = Path(temporary)
        (crate_dir / "src").mkdir()
        (crate_dir / "Cargo.toml").write_text(
            '[package]\nname = "mold-smoke"\nversion = "0.1.0"\nedition = "2021"\n',
            encoding="utf-8",
        )
        (crate_dir / "src/main.rs").write_text("fn main() {}\n", encoding="utf-8")
        completed = run_fn(
            ["cargo", "build", "--verbose"],
            cwd=crate_dir,
            env=effective_env,
            text=True,
            capture_output=True,
            check=False,
        )
    combined = f"{completed.stdout}\n{completed.stderr}"
    if completed.returncode != 0:
        raise ValueError(
            f"mold smoke build failed (exit {completed.returncode}): {combined.strip()}"
        )
    if "mold" not in combined.lower():
        raise ValueError("mold smoke build succeeded but verbose linker output did not report mold")
    return {
        "verified": True,
        "linker": "clang",
        "rustflags": effective_env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS"],
    }


def _match_retention_rule(key: str) -> CacheRetentionRule | None:
    for rule in CACHE_RETENTION_RULES:
        if any(key.startswith(prefix) for prefix in rule.prefixes):
            return rule
    return None


def _gh_list_caches(
    repo: str,
    *,
    per_page: int = 100,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
) -> list[dict[str, Any]]:
    run_fn = subprocess.run if runner is None else runner
    caches: list[dict[str, Any]] = []
    seen_ids: set[int] = set()
    for page in range(1, MAX_CACHE_PAGES + 1):
        endpoint = f"repos/{repo}/actions/caches?per_page={per_page}&page={page}"
        completed = run_fn(
            ["gh", "api", endpoint],
            cwd=ROOT,
            text=True,
            capture_output=True,
            check=False,
        )
        if completed.returncode != 0:
            detail = completed.stderr.strip() or completed.stdout.strip()
            raise RuntimeError(f"gh api {endpoint} failed (exit {completed.returncode}): {detail}")
        payload = json.loads(completed.stdout)
        page_items = payload.get("actions_caches", [])
        if not isinstance(page_items, list):
            raise ValueError(f"unexpected actions/caches response on page {page}")
        added = 0
        for entry in page_items:
            entry_id = int(entry["id"])
            if entry_id not in seen_ids:
                seen_ids.add(entry_id)
                caches.append(entry)
                added += 1
        total_count = int(payload.get("total_count", len(caches)))
        if not page_items or added == 0 or len(caches) >= total_count or len(page_items) < per_page:
            break
    else:
        raise RuntimeError("cache inventory exceeds page limit; refusing to prune a partial list")
    return caches


def _gh_delete_cache(
    repo: str,
    cache_id: int,
    *,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
) -> None:
    run_fn = subprocess.run if runner is None else runner
    endpoint = f"repos/{repo}/actions/caches/{cache_id}"
    completed = run_fn(
        ["gh", "api", "-X", "DELETE", endpoint],
        cwd=ROOT,
        text=True,
        capture_output=True,
        check=False,
    )
    if completed.returncode != 0:
        detail = completed.stderr.strip() or completed.stdout.strip()
        # GUI 与 Verify 可能同时回收同一 ID，已不存在即达到预期。
        if "(HTTP 404)" in detail:
            return
        raise RuntimeError(
            f"gh api -X DELETE {endpoint} failed (exit {completed.returncode}): {detail}"
        )


def plan_cache_pruning(
    caches: list[dict[str, Any]],
    *,
    target_ref: str = DEFAULT_MAIN_REF,
    max_bytes: int = DEFAULT_MAX_CACHE_BYTES,
    closed_pr_refs: frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """只处理受管键。未知引用保留并计入仓库配额。"""
    if max_bytes <= 0:
        raise ValueError("max_bytes must be positive")
    grouped: dict[str, list[dict[str, Any]]] = {rule.bucket: [] for rule in CACHE_RETENTION_RULES}
    closed = CacheRetentionRule("closed-pr", CLOSED_PR_PREFIXES, keep=0)
    grouped[closed.bucket] = []
    total_before = sum(int(item["size_in_bytes"]) for item in caches)
    for entry in caches:
        ref = entry.get("ref")
        key = str(entry.get("key", ""))
        if ref == target_ref:
            rule = _match_retention_rule(key)
            if rule is not None:
                grouped[rule.bucket].append(entry)
        elif (
            target_ref == DEFAULT_MAIN_REF
            and ref in closed_pr_refs
            and key.startswith(closed.prefixes)
        ):
            grouped[closed.bucket].append(entry)

    mandatory = []
    pressure = []
    rules = (*CACHE_RETENTION_RULES, closed)
    for rule in rules:
        items = sorted(grouped[rule.bucket], key=lambda x: (x["created_at"], x["id"]), reverse=True)
        if rule.keep is not None:
            mandatory.extend(items[rule.keep :])
        if rule.pressure_priority:
            # BuildKit 层没有代际，其他桶至少保留最近一次发布。
            candidates = items if rule.keep is None else items[1 : rule.keep]
            for item in candidates:
                pressure.append(
                    (
                        rule.pressure_priority,
                        item.get("last_accessed_at") or item["created_at"],
                        item["id"],
                        item,
                    )
                )

    target = (
        min(max_bytes, MAIN_CACHE_TARGET_BYTES) if target_ref == DEFAULT_MAIN_REF else max_bytes
    )
    remaining = total_before - sum(item["size_in_bytes"] for item in mandatory)
    selected = list(mandatory)
    for _, _, _, item in sorted(pressure):
        if remaining < target:
            break
        selected.append(item)
        remaining -= item["size_in_bytes"]

    # 限制门禁的 API 调用量，避免大量小层占满本轮名额，报告只扣除实际选中的 ID。
    if len(selected) > MAX_CACHE_DELETIONS:
        selected.sort(key=lambda x: (-x["size_in_bytes"], x["id"]))
    to_delete = selected[:MAX_CACHE_DELETIONS]
    truncated = len(selected) > len(to_delete)
    ids = {item["id"] for item in to_delete}
    bucket_summaries: dict[str, dict[str, Any]] = {}
    for rule in rules:
        items = grouped[rule.bucket]
        stale = [x for x in items if x["id"] in ids]
        kept = [x for x in items if x["id"] not in ids]
        bucket_summaries[rule.bucket] = {
            "prefixes": list(rule.prefixes),
            "keep": rule.keep,
            "matched": len(items),
            "kept": len(kept),
            "pruneCount": len(stale),
            "keptBytes": sum(item["size_in_bytes"] for item in kept),
            "pruneBytes": sum(item["size_in_bytes"] for item in stale),
        }

    prune_bytes = sum(int(item.get("size_in_bytes", 0)) for item in to_delete)
    total_after = total_before - prune_bytes
    quota_status = "ok" if total_after < max_bytes else "over_budget"
    return {
        "ref": target_ref,
        "maxBytes": max_bytes,
        "targetBytes": target,
        "totalCount": len(caches),
        "truncated": truncated,
        "totalBytesBefore": total_before,
        "deletedBytes": prune_bytes,
        "totalBytesAfter": total_after,
        "quotaStatus": quota_status,
        "buckets": bucket_summaries,
        "toDelete": [
            {
                "id": int(item["id"]),
                "key": str(item.get("key", "")),
                "ref": str(item.get("ref", "")),
                "size_in_bytes": int(item.get("size_in_bytes", 0)),
                "created_at": str(item.get("created_at", "")),
            }
            for item in to_delete
        ],
    }


def prune_caches(
    *,
    repo: str,
    target_ref: str = DEFAULT_MAIN_REF,
    max_bytes: int = DEFAULT_MAX_CACHE_BYTES,
    dry_run: bool = False,
    include_closed_prs: bool = False,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
) -> dict[str, Any]:
    if include_closed_prs and target_ref != DEFAULT_MAIN_REF:
        raise ValueError("closed PR cleanup requires the main ref")
    caches = _gh_list_caches(repo, runner=runner)
    closed_pr_refs = frozenset()
    if include_closed_prs and any(str(x.get("ref", "")).startswith("refs/pull/") for x in caches):
        # 仅查最近更新的一页，未明确关闭的 PR、分支和标签不参与跨引用回收。
        run = runner or subprocess.run
        result = run(
            [
                "gh",
                "api",
                f"repos/{repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100",
            ],
            cwd=ROOT,
            text=True,
            capture_output=True,
            check=False,
        )
        if result.returncode:
            raise RuntimeError(f"cannot list closed pull requests: {result.stderr.strip()}")
        closed_pr_refs = frozenset(
            f"refs/pull/{int(pr['number'])}/merge"
            for pr in json.loads(result.stdout)
            if pr.get("state") == "closed"
        )
    plan = plan_cache_pruning(
        caches, target_ref=target_ref, max_bytes=max_bytes, closed_pr_refs=closed_pr_refs
    )
    deleted: list[dict[str, Any]] = []
    if not dry_run:
        for entry in plan["toDelete"]:
            _gh_delete_cache(repo, int(entry["id"]), runner=runner)
            deleted.append(entry)
    return {
        "repo": repo,
        "dryRun": dry_run,
        "ref": plan["ref"],
        "maxBytes": plan["maxBytes"],
        "targetBytes": plan["targetBytes"],
        "totalCount": plan["totalCount"],
        "truncated": plan["truncated"],
        "totalBytesBefore": plan["totalBytesBefore"],
        "deletedBytes": plan["deletedBytes"],
        "totalBytesAfter": plan["totalBytesAfter"],
        "quotaStatus": plan["quotaStatus"],
        "deletedCount": len(plan["toDelete"]) if dry_run else len(deleted),
        "buckets": plan["buckets"],
        "deleted": plan["toDelete"] if dry_run else deleted,
    }


def extract_nextest_test_ids(payload: dict[str, Any]) -> list[str]:
    """从 `cargo nextest list --message-format json` 提取所有命中用例的规范 ID。"""
    suites = payload.get("rust-suites")
    if not isinstance(suites, dict):
        raise ValueError("nextest list JSON missing 'rust-suites' object")
    ids: list[str] = []
    for suite_name, suite in sorted(suites.items()):
        if not isinstance(suite, dict):
            raise ValueError(f"invalid suite entry for {suite_name!r}")
        testcases = suite.get("testcases", {})
        if not isinstance(testcases, dict):
            raise ValueError(f"invalid testcases entry for {suite_name!r}")
        for case_name, metadata in sorted(testcases.items()):
            if isinstance(metadata, dict):
                filter_match = metadata.get("filter-match")
                if isinstance(filter_match, dict) and filter_match.get("status") != "matches":
                    continue
            ids.append(f"{suite_name}::{case_name}")
    return ids


def verify_nextest_partitions(
    unpartitioned_payload: dict[str, Any],
    partition_payloads: list[tuple[str, dict[str, Any]]],
) -> dict[str, Any]:
    """证明所有分片集合互不相交且并集精确等于未分片列表。"""
    if not partition_payloads:
        raise ValueError("at least one partition list is required")
    expected_ids = set(extract_nextest_test_ids(unpartitioned_payload))
    seen_in: dict[str, list[str]] = {}
    partition_counts: dict[str, int] = {}
    union_ids: set[str] = set()

    for label, payload in partition_payloads:
        ids = extract_nextest_test_ids(payload)
        partition_counts[label] = len(ids)
        for test_id in ids:
            seen_in.setdefault(test_id, []).append(label)
            union_ids.add(test_id)

    duplicates = {test_id: labels for test_id, labels in sorted(seen_in.items()) if len(labels) > 1}
    missing = sorted(expected_ids - union_ids)
    extra = sorted(union_ids - expected_ids)
    ok = not missing and not extra and not duplicates
    return {
        "ok": ok,
        "expectedCount": len(expected_ids),
        "unionCount": len(union_ids),
        "partitionCounts": partition_counts,
        "missingCount": len(missing),
        "extraCount": len(extra),
        "duplicateCount": len(duplicates),
        "missing": missing,
        "extra": extra,
        "duplicates": duplicates,
    }


def _load_ci_scope_module(root: Path = ROOT):
    """按需加载 scripts/ci-scope.py（含 tomllib），保持 ci-rust-tools.py 在 Python 3.10 可导入。"""
    scope_path = (Path(root).resolve() / "scripts/ci-scope.py").resolve()
    module_name = f"areal_ci_scope_{hashlib.sha256(str(scope_path).encode()).hexdigest()[:12]}"
    existing = sys.modules.get(module_name)
    if existing is not None:
        return existing
    spec = importlib.util.spec_from_file_location(module_name, scope_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"failed to load {scope_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


def _format_nextest_package_filter(packages: list[str]) -> str:
    if not packages:
        raise ValueError("nextest package filter requires at least one package")
    return " | ".join(f"package({pkg})" for pkg in packages)


def run_parallel_nextest_lists(
    commands: list[tuple[str, list[str]]],
    *,
    root: Path = ROOT,
    max_workers: int | None = None,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
) -> dict[str, dict[str, Any]]:
    """并行执行只读 `cargo nextest list --message-format json` 命令并解析输出。"""
    if not commands:
        raise ValueError("at least one nextest list command is required")
    run_fn = subprocess.run if runner is None else runner
    resolved_root = Path(root).resolve()
    workers = (
        max_workers if max_workers is not None else min(len(commands), max(2, os.cpu_count() or 4))
    )
    workers = max(1, min(workers, len(commands)))

    def _exec(item: tuple[str, list[str]]) -> tuple[str, dict[str, Any]]:
        label, cmd = item
        completed = run_fn(
            list(cmd),
            cwd=resolved_root,
            text=True,
            capture_output=True,
            check=False,
        )
        if completed.returncode != 0:
            detail = completed.stderr.strip() or completed.stdout.strip()
            raise RuntimeError(
                f"cargo nextest list failed for {label!r} (exit {completed.returncode}): {detail}"
            )
        try:
            payload = json.loads(completed.stdout)
        except json.JSONDecodeError as error:
            raise ValueError(f"invalid nextest list JSON for {label!r}: {error}") from error
        if not isinstance(payload, dict):
            raise ValueError(f"nextest list JSON for {label!r} must be an object")
        return label, payload

    results: dict[str, dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=workers) as executor:
        futures = [executor.submit(_exec, item) for item in commands]
        for future in futures:
            label, payload = future.result()
            results[label] = payload
    return results


def verify_nextest_archives_parity(
    *,
    nextest_plan: dict[str, Any],
    archive_paths: dict[str, Path],
    cargo_scope_args: list[str],
    parity_dir: Path | None = None,
    root: Path = ROOT,
    max_workers: int | None = None,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
) -> dict[str, Any]:
    """并行执行 nextest 列表枚举并证明分片与全集（或裁剪范围）严格互不相交且并集相等。"""
    mode = nextest_plan.get("mode")
    if mode not in ("workspace", "scoped"):
        raise ValueError(f"unsupported nextest build mode for parity verification: {mode!r}")

    commands: list[tuple[str, list[str]]] = []
    partition_checks: list[tuple[str, str, list[str]]] = []
    fault_matrix_checks: list[tuple[str, str]] = []

    if mode == "workspace":
        commands.append(
            (
                "workspace-all",
                ["cargo", "nextest", "list", *cargo_scope_args, "--message-format", "json"],
            )
        )
        engine_filter = _format_nextest_package_filter(nextest_plan["archivePackages"]["engine"])
        host_filter = _format_nextest_package_filter(nextest_plan["archivePackages"]["host"])
        runtime_filter = _format_nextest_package_filter(nextest_plan["archivePackages"]["runtime"])

        engine_archive = str(archive_paths["engine"])
        host_archive = str(archive_paths["host"])
        runtime_archive = str(archive_paths["runtime"])

        commands.append(
            (
                "engine-all",
                [
                    "cargo",
                    "nextest",
                    "list",
                    "--archive-file",
                    engine_archive,
                    "--workspace-remap",
                    ".",
                    "--message-format",
                    "json",
                    "-E",
                    engine_filter,
                ],
            )
        )
        engine_labels: list[str] = []
        for idx in range(1, 5):
            label = f"engine-{idx}"
            engine_labels.append(label)
            commands.append(
                (
                    label,
                    [
                        "cargo",
                        "nextest",
                        "list",
                        "--archive-file",
                        engine_archive,
                        "--workspace-remap",
                        ".",
                        "--message-format",
                        "json",
                        "-E",
                        engine_filter,
                        "--partition",
                        f"hash:{idx}/4",
                    ],
                )
            )

        commands.append(
            (
                "host-all",
                [
                    "cargo",
                    "nextest",
                    "list",
                    "--archive-file",
                    host_archive,
                    "--workspace-remap",
                    ".",
                    "--message-format",
                    "json",
                    "-E",
                    host_filter,
                ],
            )
        )
        host_labels: list[str] = []
        for idx in range(1, 3):
            label = f"host-{idx}"
            host_labels.append(label)
            commands.append(
                (
                    label,
                    [
                        "cargo",
                        "nextest",
                        "list",
                        "--archive-file",
                        host_archive,
                        "--workspace-remap",
                        ".",
                        "--message-format",
                        "json",
                        "-E",
                        host_filter,
                        "--partition",
                        f"hash:{idx}/2",
                    ],
                )
            )

        commands.append(
            (
                "runtime",
                [
                    "cargo",
                    "nextest",
                    "list",
                    "--archive-file",
                    runtime_archive,
                    "--workspace-remap",
                    ".",
                    "--message-format",
                    "json",
                    "-E",
                    runtime_filter,
                ],
            )
        )
        partition_checks.extend(
            [
                ("engine", "engine-all", engine_labels),
                ("host", "host-all", host_labels),
                ("workspace", "workspace-all", [*engine_labels, *host_labels, "runtime"]),
            ]
        )
    else:
        selected_packages = list(nextest_plan.get("selectedPackages") or [])
        selected_filter = _format_nextest_package_filter(selected_packages)
        commands.append(
            (
                "scope-all",
                [
                    "cargo",
                    "nextest",
                    "list",
                    *cargo_scope_args,
                    "-E",
                    selected_filter,
                    "--message-format",
                    "json",
                ],
            )
        )
        shards_by_archive: dict[str, list[dict[str, Any]]] = {}
        all_shard_labels: list[str] = []
        for shard in nextest_plan["shards"]:
            shards_by_archive.setdefault(shard["archive"], []).append(shard)
            label = shard["shard"]
            all_shard_labels.append(label)
            shard_filter = _format_nextest_package_filter(shard["packages"])
            cmd = [
                "cargo",
                "nextest",
                "list",
                "--archive-file",
                str(archive_paths[shard["archive"]]),
                "--workspace-remap",
                ".",
                "--message-format",
                "json",
                "-E",
                shard_filter,
            ]
            if shard.get("partition"):
                cmd.extend(["--partition", shard["partition"]])
            commands.append((label, cmd))

        for archive_name, group_shards in shards_by_archive.items():
            if len(group_shards) > 1:
                group_packages = list(
                    dict.fromkeys(pkg for shard in group_shards for pkg in shard["packages"])
                )
                group_label = f"{archive_name}-all"
                commands.append(
                    (
                        group_label,
                        [
                            "cargo",
                            "nextest",
                            "list",
                            "--archive-file",
                            str(archive_paths[archive_name]),
                            "--workspace-remap",
                            ".",
                            "--message-format",
                            "json",
                            "-E",
                            _format_nextest_package_filter(group_packages),
                        ],
                    )
                )
                partition_checks.append(
                    (archive_name, group_label, [shard["shard"] for shard in group_shards])
                )

        partition_checks.append(("scope", "scope-all", all_shard_labels))

        selected_set = set(selected_packages)
        for kind, pkg in sorted((nextest_plan.get("faultMatrixPackages") or {}).items()):
            if pkg not in selected_set:
                label = f"fault-matrix-{kind}"
                commands.append(
                    (
                        label,
                        [
                            "cargo",
                            "nextest",
                            "list",
                            "--archive-file",
                            str(archive_paths[kind]),
                            "--workspace-remap",
                            ".",
                            "--message-format",
                            "json",
                            "-E",
                            f"package({pkg}) & kind(lib)",
                        ],
                    )
                )
                fault_matrix_checks.append((label, pkg))

    began = time.monotonic()
    payloads = run_parallel_nextest_lists(
        commands,
        root=root,
        max_workers=max_workers,
        runner=runner,
    )
    if parity_dir is not None:
        parity_dir.mkdir(parents=True, exist_ok=True)
        for label, payload in sorted(payloads.items()):
            (parity_dir / f"{label}.json").write_text(
                json.dumps(payload, indent=2) + "\n", encoding="utf-8"
            )

    checks: dict[str, dict[str, Any]] = {}
    for check_name, unpartitioned_label, partition_labels in partition_checks:
        result = verify_nextest_partitions(
            payloads[unpartitioned_label],
            [(label, payloads[label]) for label in partition_labels],
        )
        checks[check_name] = result
        if not result["ok"]:
            raise ValueError(
                f"nextest parity check {check_name!r} failed: {json.dumps(result, sort_keys=True)}"
            )

    fault_matrix_counts: dict[str, int] = {}
    for label, pkg in fault_matrix_checks:
        count = len(extract_nextest_test_ids(payloads[label]))
        fault_matrix_counts[pkg] = count
        if count == 0:
            raise ValueError(f"fault-matrix crate {pkg!r} has zero lib tests in archive ({label})")

    elapsed_ms = round((time.monotonic() - began) * 1000)
    return {
        "ok": True,
        "mode": mode,
        "listCount": len(commands),
        "elapsedMs": elapsed_ms,
        "checks": checks,
        "faultMatrixCounts": fault_matrix_counts,
    }


def build_nextest_archives(
    *,
    plan_file: Path,
    out_dir: Path,
    expected_plan_hash: str | None = None,
    root: Path = ROOT,
    max_workers: int | None = None,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
) -> dict[str, Any]:
    """按共享计划构建所需 cargo-nextest 归档，并并行校验严格 disjoint-union 分片一致。"""
    run_fn = subprocess.run if runner is None else runner
    resolved_root = Path(root).resolve()
    resolved_out = Path(out_dir).resolve()
    resolved_out.mkdir(parents=True, exist_ok=True)

    plan = json.loads(Path(plan_file).resolve().read_text(encoding="utf-8"))
    scope = _load_ci_scope_module(resolved_root)
    if expected_plan_hash is not None:
        recomputed = scope.canonical_plan_hash(plan)
        if plan.get("planHash") != recomputed or recomputed != expected_plan_hash:
            raise ValueError(
                f"authenticated plan hash mismatch: expected {expected_plan_hash}, got {recomputed}"
            )
    nextest_plan = scope.nextest_build_plan(plan)
    mode = nextest_plan["mode"]
    if mode not in ("workspace", "scoped"):
        raise ValueError(f"plan requires no nextest archives (mode={mode!r})")

    if mode == "workspace":
        cargo_scope_args = ["--locked", "--workspace", "--exclude", "areal-runtime-exec-native"]
    else:
        cargo_scope_args = [
            "--locked",
            *[arg for pkg in nextest_plan["packages"] for arg in ("-p", pkg)],
        ]

    archive_paths: dict[str, Path] = {}
    archive_results: dict[str, dict[str, Any]] = {}
    for archive_name in nextest_plan["archives"]:
        archive_path = resolved_out / f"{archive_name}-tests.tar.zst"
        archive_filter = _format_nextest_package_filter(
            nextest_plan["archivePackages"][archive_name]
        )
        cmd = [
            "cargo",
            "nextest",
            "archive",
            *cargo_scope_args,
            "-E",
            archive_filter,
            "--archive-file",
            str(archive_path),
        ]
        began = time.monotonic()
        completed = run_fn(
            cmd,
            cwd=resolved_root,
            text=True,
            capture_output=True,
            check=False,
        )
        elapsed_ms = round((time.monotonic() - began) * 1000)
        if completed.returncode != 0:
            detail = completed.stderr.strip() or completed.stdout.strip()
            raise RuntimeError(
                f"cargo nextest archive failed for {archive_name!r} (exit {completed.returncode}): {detail}"
            )
        if not archive_path.is_file():
            raise ValueError(f"expected nextest archive was not written: {archive_path}")
        compressed_bytes = archive_path.stat().st_size
        archive_sha = sha256_file(archive_path)
        archive_paths[archive_name] = archive_path
        archive_results[archive_name] = {
            "path": str(archive_path),
            "sha256": archive_sha,
            "compressedBytes": compressed_bytes,
            "packElapsedMs": elapsed_ms,
        }
        print(
            f"canary: nextest-{archive_name}-archive mode={mode} "
            f"pack_elapsed={elapsed_ms / 1000:.1f}s compressed_bytes={compressed_bytes}",
            file=sys.stderr,
            flush=True,
        )

    parity = verify_nextest_archives_parity(
        nextest_plan=nextest_plan,
        archive_paths=archive_paths,
        cargo_scope_args=cargo_scope_args,
        parity_dir=resolved_out / "nextest-parity",
        root=resolved_root,
        max_workers=max_workers,
        runner=run_fn,
    )
    print(
        f"canary: nextest-parity-and-stats mode={mode} lists={parity['listCount']} "
        f"elapsed={parity['elapsedMs'] / 1000:.1f}s",
        file=sys.stderr,
        flush=True,
    )
    return {
        "passed": True,
        "mode": mode,
        "workspaceBuilt": mode == "workspace",
        "packages": list(nextest_plan["packages"]),
        "archives": archive_results,
        "parity": parity,
    }


NATIVE_TEST_CARGO_SPECS: tuple[
    tuple[str, tuple[str, ...], str | None, list[str], list[str]], ...
] = (
    (
        "workgroup",
        (
            "cargo",
            "test",
            "--locked",
            "-p",
            "areal-engine",
            "--test",
            "workgroup",
            "--no-run",
            "--message-format=json",
        ),
        "workgroup",
        [],
        [],
    ),
    (
        "native-runtime",
        (
            "cargo",
            "test",
            "--locked",
            "-p",
            "areal-runtime-exec-native",
            "-p",
            "areal-runtime",
            "--features",
            "areal-runtime/native-tests",
            "--no-run",
            "--message-format=json",
        ),
        None,
        ["areal-runtime/native-tests"],
        [],
    ),
    (
        "provider-replay",
        (
            "cargo",
            "test",
            "--locked",
            "-p",
            "areal-engine",
            "--features",
            "native-tests",
            "--test",
            "provider_replay",
            "--no-run",
            "--message-format=json",
        ),
        "provider_replay",
        ["areal-engine/native-tests"],
        [],
    ),
    (
        "side-workspace-read",
        (
            "cargo",
            "test",
            "--locked",
            "-p",
            "areal-app-server",
            "--test",
            "side_workspace_read",
            "--no-run",
            "--message-format=json",
        ),
        "side_workspace_read",
        [],
        ["--ignored"],
    ),
)


NATIVE_TEST_GROUP_SETS: dict[str, tuple[str, ...]] = {
    "all": ("workgroup", "native-runtime", "provider-replay", "side-workspace-read"),
    "default": ("workgroup", "side-workspace-read"),
    "feature-gated": ("native-runtime", "provider-replay"),
}
NATIVE_TEST_REQUIRED_MEMBERS: dict[str, tuple[str, ...]] = {
    "all": ("workgroup", "provider_replay", "side_workspace_read", "container-manifest.json"),
    "default": ("workgroup", "side_workspace_read", "container-manifest.json"),
    "feature-gated": ("provider_replay", "container-manifest.json"),
}
NATIVE_TEST_WORKSPACE_TARGETS: dict[str, tuple[str, str, str]] = {
    "workgroup": ("areal-engine", "core/engine/Cargo.toml", "workgroup"),
    "side-workspace-read": (
        "areal-app-server",
        "core/app-server/Cargo.toml",
        "side_workspace_read",
    ),
}
REQUIRED_CONTAINER_GROUPS = frozenset({"native-runtime", "provider-replay", "side-workspace-read"})


def _extract_cargo_test_executables(output: str) -> list[Path]:
    executables: list[Path] = []
    seen: set[Path] = set()
    for line in output.splitlines():
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        if (
            message.get("reason") == "compiler-artifact"
            and message.get("profile", {}).get("test")
            and message.get("executable")
        ):
            path = Path(message["executable"])
            if path not in seen:
                seen.add(path)
                executables.append(path)
    return executables


def _extract_workspace_test_executables(
    output: str,
    root: Path,
    groups: tuple[str, ...],
) -> dict[str, list[Path]]:
    """从单次 `--workspace --no-run --message-format=json` 输出中精确匹配默认特性测试可执行文件。"""
    resolved_root = root.resolve()
    expected: dict[str, tuple[str, Path, str]] = {}
    for group in groups:
        if group not in NATIVE_TEST_WORKSPACE_TARGETS:
            raise ValueError(f"group {group!r} cannot reuse default workspace test build")
        package_name, manifest_rel, target_name = NATIVE_TEST_WORKSPACE_TARGETS[group]
        expected[group] = (package_name, (resolved_root / manifest_rel).resolve(), target_name)

    matched: dict[str, list[Path]] = {group: [] for group in groups}
    seen: dict[str, set[Path]] = {group: set() for group in groups}
    for line in output.splitlines():
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        if (
            message.get("reason") != "compiler-artifact"
            or not message.get("profile", {}).get("test")
            or not message.get("executable")
        ):
            continue
        target = message.get("target")
        if not isinstance(target, dict):
            continue
        kinds = target.get("kind")
        if not isinstance(kinds, list) or "test" not in kinds:
            continue
        target_name = target.get("name")
        manifest_raw = message.get("manifest_path")
        manifest_resolved = Path(manifest_raw).resolve() if isinstance(manifest_raw, str) else None
        package_id = str(message.get("package_id") or "")
        for group, (package_name, expected_manifest, expected_target) in expected.items():
            if target_name != expected_target:
                continue
            if manifest_resolved is not None:
                if manifest_resolved != expected_manifest:
                    continue
            elif package_name not in package_id:
                continue
            path = Path(message["executable"])
            if path not in seen[group]:
                seen[group].add(path)
                matched[group].append(path)
    return matched


def _git_head_sha(root: Path) -> str:
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()


def stage_native_tests(
    *,
    root: Path = ROOT,
    out_dir: Path,
    archive_out: Path,
    manifest_out: Path,
    plan_hash: str | None = None,
    ci_run_id: str | None = None,
    group_set: str = "all",
    workspace_reuse: bool = False,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
) -> dict[str, Any]:
    """编译并封包指定分组的原生/容器测试二进制，供下游零编译复用。"""
    if group_set not in NATIVE_TEST_GROUP_SETS:
        raise ValueError(f"unsupported native tests group_set: {group_set!r}")
    if workspace_reuse and group_set != "default":
        raise ValueError("workspace_reuse is only permitted for group_set='default'")
    run_fn = subprocess.run if runner is None else runner
    root = Path(root).resolve()
    out_dir = Path(out_dir).resolve()
    archive_out = Path(archive_out).resolve()
    manifest_out = Path(manifest_out).resolve()
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    selected_groups = NATIVE_TEST_GROUP_SETS[group_set]
    specs_by_group = {spec[0]: spec for spec in NATIVE_TEST_CARGO_SPECS}
    container_entries: list[dict[str, Any]] = []
    integration_bins: dict[str, str] = {}
    staged_files: dict[str, int] = {}
    timings_ms: dict[str, int] = {}

    if workspace_reuse:
        began = time.monotonic()
        reuse_cmd = [
            "cargo",
            "test",
            "--locked",
            "--workspace",
            "--exclude",
            "areal-runtime-exec-native",
            "--no-run",
            "--message-format=json",
        ]
        completed = run_fn(
            reuse_cmd,
            cwd=root,
            text=True,
            capture_output=True,
            check=False,
        )
        timings_ms["workspace-reuse"] = round((time.monotonic() - began) * 1000)
        if completed.returncode != 0:
            detail = completed.stderr.strip() or completed.stdout.strip()
            raise RuntimeError(
                f"cargo workspace reuse query failed for default native tests (exit {completed.returncode}): {detail}"
            )
        reused_bins = _extract_workspace_test_executables(completed.stdout, root, selected_groups)
    else:
        reused_bins = {}

    for group in selected_groups:
        _, command, alias_name, features, extra_args = specs_by_group[group]
        if workspace_reuse:
            binaries = reused_bins.get(group, [])
        else:
            began = time.monotonic()
            completed = run_fn(
                list(command),
                cwd=root,
                text=True,
                capture_output=True,
                check=False,
            )
            timings_ms[group] = round((time.monotonic() - began) * 1000)
            if completed.returncode != 0:
                detail = completed.stderr.strip() or completed.stdout.strip()
                raise RuntimeError(
                    f"cargo build failed for native test group {group!r} (exit {completed.returncode}): {detail}"
                )
            binaries = _extract_cargo_test_executables(completed.stdout)
        if not binaries:
            raise ValueError(f"no test executables emitted for group {group!r}")
        if alias_name is not None:
            if len(binaries) != 1:
                raise ValueError(
                    f"expected exactly one executable for {group!r}, got {[str(p) for p in binaries]}"
                )
            src = require_executable(binaries[0], f"{group} test binary")
            dest = out_dir / alias_name
            stage_executable(src, dest)
            staged_files[alias_name] = 0o755
            integration_bins[alias_name] = alias_name
            if group != "workgroup":
                container_entries.append(
                    {
                        "group": group,
                        "binary": alias_name,
                        "features": list(features),
                        "args": list(extra_args),
                    }
                )
        else:
            for src_path in binaries:
                src = require_executable(src_path, f"{group} test binary")
                rel = f"{group}/{src.name}"
                dest = out_dir / rel
                stage_executable(src, dest)
                staged_files[rel] = 0o755
                container_entries.append(
                    {
                        "group": group,
                        "binary": rel,
                        "features": list(features),
                        "args": list(extra_args),
                    }
                )

    container_manifest_rel = "container-manifest.json"
    container_manifest_path = out_dir / container_manifest_rel
    container_manifest_path.write_text(
        json.dumps({"entries": container_entries}, indent=2) + "\n",
        encoding="utf-8",
    )
    container_manifest_path.chmod(0o644)
    staged_files[container_manifest_rel] = 0o644

    members: dict[str, dict[str, str]] = {}
    archive_out.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=".native-tests.", suffix=".tar.gz", dir=archive_out.parent
    )
    os.close(fd)
    tmp_archive = Path(tmp_name)
    pack_began = time.monotonic()
    raw_bytes = 0
    try:
        # compresslevel=1 兼顾归档体积与打包/解包 CPU 时延。
        with tarfile.open(tmp_archive, "w:gz", compresslevel=1) as archive:
            for rel in sorted(staged_files):
                src = out_dir / rel
                mode = staged_files[rel]
                data = src.read_bytes()
                raw_bytes += len(data)
                members[rel] = {
                    "sha256": sha256_bytes(data),
                    "mode": f"{mode:04o}",
                }
                info = tarfile.TarInfo(name=rel)
                info.size = len(data)
                info.mode = mode
                info.mtime = 0
                info.uid = 0
                info.gid = 0
                info.uname = ""
                info.gname = ""
                with src.open("rb") as handle:
                    archive.addfile(info, handle)
        os.replace(tmp_archive, archive_out)
    except Exception:
        tmp_archive.unlink(missing_ok=True)
        raise
    timings_ms["pack"] = round((time.monotonic() - pack_began) * 1000)

    archive_sha = sha256_file(archive_out)
    archive_bytes = archive_out.stat().st_size
    manifest = {
        "schemaVersion": 1,
        "kind": "native-tests-manifest",
        "groupSet": group_set,
        "planHash": plan_hash,
        "sourceRevision": _git_head_sha(root),
        "ciRunId": ci_run_id,
        "archiveName": archive_out.name,
        "archiveSha256": archive_sha,
        "rawBytes": raw_bytes,
        "archiveBytes": archive_bytes,
        "integrationBins": integration_bins,
        "containerManifest": container_manifest_rel,
        "members": members,
    }
    manifest_out.parent.mkdir(parents=True, exist_ok=True)
    manifest_out.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    manifest_sha = sha256_file(manifest_out)
    return {
        "passed": True,
        "groupSet": group_set,
        "workspaceReuse": workspace_reuse,
        "manifestSha256": manifest_sha,
        "archiveSha256": archive_sha,
        "rawBytes": raw_bytes,
        "archiveBytes": archive_bytes,
        "memberCount": len(members),
        "timingsMs": timings_ms,
        "manifest": manifest,
    }


def _verify_single_native_tests_archive(
    *,
    root: Path,
    archive_path: Path,
    manifest_path: Path,
    stage_dir: Path,
    expected_manifest_sha256: str,
    group_set: str,
    expected_plan_hash: str | None = None,
    expected_ci_run_id: str | None = None,
) -> dict[str, Any]:
    if group_set not in NATIVE_TEST_REQUIRED_MEMBERS:
        raise ValueError(f"unsupported native tests group_set: {group_set!r}")
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError(f"missing native tests manifest: {manifest_path}")
    actual_manifest_sha = sha256_file(manifest_path)
    if actual_manifest_sha != expected_manifest_sha256:
        raise ValueError(
            f"native tests manifest SHA-256 mismatch: expected {expected_manifest_sha256}, got {actual_manifest_sha}"
        )
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict):
        raise ValueError("native tests manifest must be a JSON object")
    if manifest.get("schemaVersion") != 1 or manifest.get("kind") != "native-tests-manifest":
        raise ValueError("unsupported native tests manifest schema or kind")
    actual_group_set = manifest.get("groupSet", "all")
    if actual_group_set != group_set:
        raise ValueError(
            f"native tests groupSet mismatch: expected {group_set!r}, got {actual_group_set!r}"
        )
    revision = _git_head_sha(root)
    if manifest.get("sourceRevision") != revision:
        raise ValueError(
            f"native tests sourceRevision mismatch: expected {revision}, got {manifest.get('sourceRevision')!r}"
        )
    if expected_plan_hash is not None and manifest.get("planHash") != expected_plan_hash:
        raise ValueError(
            f"native tests planHash mismatch: expected {expected_plan_hash}, got {manifest.get('planHash')!r}"
        )
    if expected_ci_run_id is not None and manifest.get("ciRunId") != expected_ci_run_id:
        raise ValueError(
            f"native tests ciRunId mismatch: expected {expected_ci_run_id}, got {manifest.get('ciRunId')!r}"
        )
    if archive_path.is_symlink() or not archive_path.is_file():
        raise ValueError(f"missing native tests archive: {archive_path}")
    if manifest.get("archiveName") != archive_path.name:
        raise ValueError(
            f"native tests archive filename mismatch: expected {manifest.get('archiveName')!r}, got {archive_path.name!r}"
        )
    actual_archive_sha = sha256_file(archive_path)
    if actual_archive_sha != manifest.get("archiveSha256"):
        raise ValueError(
            f"native tests archive SHA-256 mismatch: expected {manifest.get('archiveSha256')}, got {actual_archive_sha}"
        )
    members = manifest.get("members")
    if not isinstance(members, dict) or not members:
        raise ValueError("native tests manifest missing members map")
    for required_bin in NATIVE_TEST_REQUIRED_MEMBERS[group_set]:
        if required_bin not in members:
            raise ValueError(f"native tests manifest missing required entry: {required_bin}")
    if group_set in ("all", "feature-gated") and not any(
        rel.startswith("native-runtime/") for rel in members
    ):
        raise ValueError("native tests manifest missing required native-runtime executables")

    expected_parts_map: dict[tuple[str, ...], str] = {}
    for rel, meta in members.items():
        parts = _normalize_archive_path(rel)
        if not isinstance(meta, dict) or meta.get("mode") not in ("0644", "0755"):
            raise ValueError(f"invalid native test member metadata for {rel!r}")
        expected_parts_map[parts] = rel

    stage_dir.mkdir(parents=True, exist_ok=True)
    seen: set[str] = set()
    with tarfile.open(archive_path, "r:gz") as archive:
        indexed = validate_tar_members(archive)
        for parts, member in indexed.items():
            if member.isdir():
                continue
            if member.issym() or member.islnk() or not member.isfile():
                raise ValueError(f"unsafe native tests tar member: {member.name!r}")
            rel = expected_parts_map.get(parts)
            if rel is None:
                raise ValueError(f"unexpected file in native tests archive: {member.name!r}")
            if rel in seen:
                raise ValueError(f"duplicate file in native tests archive: {rel!r}")
            seen.add(rel)
            target = ensure_within_directory(stage_dir, stage_dir / rel)
            target.parent.mkdir(parents=True, exist_ok=True)
            extracted = archive.extractfile(member)
            if extracted is None:
                raise ValueError(f"unable to read native tests tar member: {rel!r}")
            with extracted, target.open("wb") as out_stream:
                shutil.copyfileobj(extracted, out_stream)
            target.chmod(member.mode & 0o777)

    missing = sorted(set(members) - seen)
    if missing:
        raise ValueError(f"native tests archive missing members: {missing}")

    for rel, meta in sorted(members.items()):
        staged = stage_dir / rel
        if sha256_file(staged) != meta["sha256"]:
            raise ValueError(f"staged native test member SHA-256 mismatch: {rel}")
        actual_mode = f"{stat.S_IMODE(staged.stat().st_mode):04o}"
        if actual_mode != meta["mode"]:
            raise ValueError(
                f"staged native test member mode mismatch for {rel}: expected {meta['mode']}, got {actual_mode}"
            )

    return {
        "manifestSha256": actual_manifest_sha,
        "archiveSha256": actual_archive_sha,
        "members": members,
    }


def verify_native_tests(
    *,
    root: Path = ROOT,
    archive_path: Path,
    manifest_path: Path,
    dest_dir: Path,
    expected_manifest_sha256: str,
    group_set: str = "all",
    default_archive_path: Path | None = None,
    default_manifest_path: Path | None = None,
    expected_default_manifest_sha256: str | None = None,
    expected_plan_hash: str | None = None,
    expected_ci_run_id: str | None = None,
    reaper_src: Path | None = None,
) -> dict[str, Any]:
    """消费端校验原生/容器测试归档摘要、身份与全成员 SHA-256 后安全解包（支持合并默认特性与特性门控两份归档）。"""
    root = Path(root).resolve()
    archive_path = Path(archive_path).resolve()
    manifest_path = Path(manifest_path).resolve()
    dest_dir = Path(dest_dir).resolve()

    default_args = (default_archive_path, default_manifest_path, expected_default_manifest_sha256)
    has_default = any(arg is not None for arg in default_args)
    if has_default:
        if not all(arg is not None for arg in default_args):
            raise ValueError(
                "default_archive_path, default_manifest_path, and expected_default_manifest_sha256 must all be provided together"
            )
        if group_set != "feature-gated":
            raise ValueError(
                "combining default native tests archive requires primary group_set='feature-gated'"
            )

    dest_dir.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix=".native-tests-stage-", dir=dest_dir.parent
    ) as stage_str:
        stage_root = Path(stage_str).resolve()
        primary_stage = stage_root / "primary"
        primary = _verify_single_native_tests_archive(
            root=root,
            archive_path=archive_path,
            manifest_path=manifest_path,
            stage_dir=primary_stage,
            expected_manifest_sha256=expected_manifest_sha256,
            group_set=group_set,
            expected_plan_hash=expected_plan_hash,
            expected_ci_run_id=expected_ci_run_id,
        )

        if has_default:
            assert default_archive_path is not None
            assert default_manifest_path is not None
            assert expected_default_manifest_sha256 is not None
            default_stage = stage_root / "default"
            default_verified = _verify_single_native_tests_archive(
                root=root,
                archive_path=Path(default_archive_path).resolve(),
                manifest_path=Path(default_manifest_path).resolve(),
                stage_dir=default_stage,
                expected_manifest_sha256=expected_default_manifest_sha256,
                group_set="default",
                expected_plan_hash=expected_plan_hash,
                expected_ci_run_id=expected_ci_run_id,
            )

            primary_files = {
                rel: meta
                for rel, meta in primary["members"].items()
                if rel != "container-manifest.json"
            }
            default_files = {
                rel: meta
                for rel, meta in default_verified["members"].items()
                if rel != "container-manifest.json"
            }
            overlap = sorted(set(primary_files) & set(default_files))
            if overlap:
                raise ValueError(
                    f"overlapping members between feature-gated and default native tests archives: {overlap}"
                )

            primary_cm = json.loads(
                (primary_stage / "container-manifest.json").read_text(encoding="utf-8")
            )
            default_cm = json.loads(
                (default_stage / "container-manifest.json").read_text(encoding="utf-8")
            )
            merged_entries = [
                *(primary_cm.get("entries") or []),
                *(default_cm.get("entries") or []),
            ]
            merged_groups = {
                entry.get("group") for entry in merged_entries if isinstance(entry, dict)
            }
            missing_groups = sorted(REQUIRED_CONTAINER_GROUPS - merged_groups)
            if missing_groups:
                raise ValueError(
                    f"merged container-manifest.json missing required groups: {missing_groups}"
                )

            if dest_dir.exists():
                shutil.rmtree(dest_dir)
            dest_dir.mkdir(parents=True, exist_ok=True)
            for source_stage, file_map in (
                (primary_stage, primary_files),
                (default_stage, default_files),
            ):
                for rel, meta in sorted(file_map.items()):
                    dest = ensure_within_directory(dest_dir, dest_dir / rel)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(source_stage / rel, dest)
                    dest.chmod(int(meta["mode"], 8))
            merged_manifest_path = dest_dir / "container-manifest.json"
            merged_manifest_path.write_text(
                json.dumps({"entries": merged_entries}, indent=2) + "\n",
                encoding="utf-8",
            )
            merged_manifest_path.chmod(0o644)
            total_members = len(primary_files) + len(default_files) + 1
            extra_result = {
                "defaultManifestSha256": default_verified["manifestSha256"],
                "defaultArchiveSha256": default_verified["archiveSha256"],
            }
        else:
            if dest_dir.exists():
                shutil.rmtree(dest_dir)
            dest_dir.mkdir(parents=True, exist_ok=True)
            for rel, meta in sorted(primary["members"].items()):
                dest = ensure_within_directory(dest_dir, dest_dir / rel)
                dest.parent.mkdir(parents=True, exist_ok=True)
                os.replace(primary_stage / rel, dest)
                dest.chmod(int(meta["mode"], 8))
            total_members = len(primary["members"])
            extra_result = {}

    if reaper_src is not None:
        reaper = require_executable(Path(reaper_src).resolve(), "areal-runtime-reaper")
        reaper_dest = dest_dir / "areal-runtime-reaper"
        stage_executable(reaper, reaper_dest)

    return {
        "passed": True,
        "groupSet": group_set,
        "manifestSha256": primary["manifestSha256"],
        "archiveSha256": primary["archiveSha256"],
        **extra_result,
        "memberCount": total_members,
        "destDir": str(dest_dir),
    }


def _workspace_package_names(root: Path) -> set[str]:
    # Ubuntu 22.04 发布环境运行系统 Python 3.10（无标准库 tomllib），仅在 CI 裁剪子命令按需导入。
    import tomllib

    manifest = tomllib.loads((root / "Cargo.toml").read_text(encoding="utf-8"))
    members = manifest.get("workspace", {}).get("members", [])
    names: set[str] = set()
    for pattern in members:
        if ".." in Path(pattern).parts or Path(pattern).is_absolute():
            raise ValueError(f"workspace member outside repository: {pattern}")
        directories = root.glob(pattern) if any(c in pattern for c in "*?[") else [root / pattern]
        for directory in directories:
            pkg_manifest = directory / "Cargo.toml"
            if not pkg_manifest.is_file():
                continue
            pkg = tomllib.loads(pkg_manifest.read_text(encoding="utf-8"))
            name = pkg.get("package", {}).get("name")
            if isinstance(name, str) and name:
                names.add(name)
    return names


def _is_hex16(value: str) -> bool:
    return len(value) == 16 and all(ch in "0123456789abcdef" for ch in value)


def _artifact_crate_prefix(entry_name: str) -> str | None:
    stem = entry_name
    for suffix in (".rmeta", ".rlib", ".so", ".a", ".d", ".o", ".rcgu.o"):
        if stem.endswith(suffix):
            stem = stem[: -len(suffix)]
            break
    head, sep, tail = stem.rpartition("-")
    if not sep or not _is_hex16(tail):
        return None
    if head.startswith("lib"):
        return head[3:]
    return head


def _dep_info_references_workspace(
    dep_file: Path,
    *,
    resolved_root: Path,
    resolved_target: Path,
    member_prefixes: tuple[str, ...],
) -> bool:
    try:
        text = dep_file.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return False
    first_line = text.splitlines()[0] if text else ""
    if ":" not in first_line:
        return False
    rhs = first_line.split(":", 1)[1].strip()
    if not rhs:
        return False
    root_prefix = str(resolved_root) + os.sep
    target_prefix = str(resolved_target) + os.sep
    repo_target_prefix = str(resolved_root / "target") + os.sep
    for raw_token in rhs.split():
        token = raw_token.replace("\\ ", " ")
        if not token or token == "\\":
            continue
        if token.startswith(target_prefix) or token.startswith(repo_target_prefix):
            continue
        if token.startswith(root_prefix):
            return True
        if not os.path.isabs(token) and token.startswith(member_prefixes):
            return True
    return False


def _dir_size_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    if path.is_file() or path.is_symlink():
        try:
            return path.lstat().st_size
        except OSError:
            return 0
    total = 0
    for root_dir, _, filenames in os.walk(path):
        for filename in filenames:
            try:
                total += (Path(root_dir) / filename).lstat().st_size
            except OSError:
                pass
    return total


def _remove_path(path: Path) -> int:
    if not path.exists() and not path.is_symlink():
        return 0
    size = _dir_size_bytes(path)
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)
    return size


def prune_clippy_target(target_dir: Path, *, root: Path = ROOT) -> dict[str, Any]:
    """裁剪 clippy target/debug 缓存中的工作区产物，仅保留第三方依赖 metadata、proc-macro 与 build-script 输出。"""
    resolved_root = root.resolve()
    resolved_target = target_dir.resolve()
    if not resolved_target.exists():
        return {
            "targetDir": str(resolved_target),
            "bytesBefore": 0,
            "bytesAfter": 0,
            "removedBytes": 0,
            "removedCount": 0,
            "workspacePackages": [],
        }

    workspace_names = _workspace_package_names(resolved_root)
    workspace_stems = workspace_names | {name.replace("-", "_") for name in workspace_names}
    member_prefixes = ("core/", "runtime/", "clients/")
    bytes_before = _dir_size_bytes(resolved_target)
    removed_bytes = 0
    removed_count = 0

    keep_top_dirs = {".fingerprint", "build", "deps"}
    for entry in sorted(resolved_target.iterdir()):
        if entry.name in keep_top_dirs and entry.is_dir() and not entry.is_symlink():
            continue
        removed_bytes += _remove_path(entry)
        removed_count += 1

    for subdir_name in (".fingerprint", "build"):
        subdir = resolved_target / subdir_name
        if not subdir.is_dir():
            continue
        for entry in sorted(subdir.iterdir()):
            head, sep, tail = entry.name.rpartition("-")
            if sep and _is_hex16(tail) and head in workspace_stems:
                removed_bytes += _remove_path(entry)
                removed_count += 1

    deps_dir = resolved_target / "deps"
    if deps_dir.is_dir():
        workspace_artifact_prefixes: set[str] = set()
        for dep_file in sorted(deps_dir.glob("*.d")):
            if _dep_info_references_workspace(
                dep_file,
                resolved_root=resolved_root,
                resolved_target=resolved_target,
                member_prefixes=member_prefixes,
            ):
                workspace_artifact_prefixes.add(dep_file.stem)
        for entry in sorted(deps_dir.iterdir()):
            name = entry.name
            matched_dep_prefix = any(
                name == prefix or name.startswith(prefix + ".")
                for prefix in workspace_artifact_prefixes
            )
            crate_prefix = _artifact_crate_prefix(name)
            matched_crate = crate_prefix is not None and crate_prefix in workspace_stems
            if matched_dep_prefix or matched_crate:
                removed_bytes += _remove_path(entry)
                removed_count += 1

    bytes_after = _dir_size_bytes(resolved_target)
    return {
        "targetDir": str(resolved_target),
        "bytesBefore": bytes_before,
        "bytesAfter": bytes_after,
        "removedBytes": removed_bytes,
        "removedCount": removed_count,
        "workspacePackages": sorted(workspace_names),
    }


def _resolve_repo_arg(explicit: str | None) -> str:
    if explicit:
        return explicit
    env_repo = os.environ.get("GITHUB_REPOSITORY")
    if env_repo:
        return env_repo
    raise SystemExit("missing --repo (and GITHUB_REPOSITORY is unset)")


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--verify-linux-mold",
        action="store_true",
        help="Run the clang + mold verbose linker smoke verification.",
    )
    parser.add_argument(
        "--bin-dir",
        type=Path,
        default=None,
        help="Optional bin directory prepended to PATH for --verify-linux-mold.",
    )
    subparsers = parser.add_subparsers(dest="command")

    install_parser = subparsers.add_parser(
        "install",
        help="Download, SHA-256 verify, and install pinned CI Rust tools.",
    )
    install_parser.add_argument(
        "--tools",
        nargs="+",
        choices=("sccache", "mold", "cargo-nextest"),
        help="Tools to install (defaults to all pinned tools for the platform).",
    )
    install_parser.add_argument(
        "--dest",
        type=Path,
        default=None,
        help="Base destination directory; binaries are installed into <dest>/bin.",
    )
    install_parser.add_argument("--os", dest="os_name", default=None)
    install_parser.add_argument("--arch", default=None)
    install_parser.add_argument(
        "--github-path",
        type=Path,
        default=None,
        help="Optional file (e.g. $GITHUB_PATH) to append <dest>/bin to.",
    )
    install_parser.add_argument(
        "--add-to-github-path",
        action="store_true",
        help="Append <dest>/bin to $GITHUB_PATH when set.",
    )

    mold_parser = subparsers.add_parser(
        "verify-linux-mold",
        help="Run the clang + mold verbose linker smoke verification.",
    )
    mold_parser.add_argument("--bin-dir", type=Path, default=None)

    prune_parser = subparsers.add_parser(
        "prune-caches",
        help="Prune stale main-branch GitHub Actions caches for owned prefixes.",
    )
    prune_parser.add_argument("--repo", default=None, help="GitHub repository owner/name.")
    prune_parser.add_argument("--ref", default=DEFAULT_MAIN_REF, help="Exact git ref to prune.")
    prune_parser.add_argument(
        "--max-bytes",
        type=int,
        default=DEFAULT_MAX_CACHE_BYTES,
        help="Maximum allowed compressed repo cache size in bytes (default: 8000000000).",
    )
    prune_parser.add_argument(
        "--include-closed-prs",
        action="store_true",
        help="Also reclaim owned caches on recently closed PR merge refs from main.",
    )
    prune_parser.add_argument("--dry-run", action="store_true")
    prune_parser.add_argument(
        "--fail-on-over-budget",
        action="store_true",
        help="Exit non-zero if total compressed cache size remains >= --max-bytes.",
    )

    verify_parser = subparsers.add_parser(
        "verify-nextest-partitions",
        help="Verify exact disjoint-union coverage across cargo nextest list JSON outputs.",
    )
    verify_parser.add_argument(
        "--unpartitioned",
        type=Path,
        required=True,
        help="Path to unpartitioned `cargo nextest list --message-format json` output.",
    )
    verify_parser.add_argument(
        "--partitions",
        type=Path,
        nargs="+",
        required=True,
        help="Paths to partitioned `cargo nextest list --message-format json` outputs.",
    )

    build_nextest_parser = subparsers.add_parser(
        "build-nextest-archives",
        help="Build planned cargo-nextest archives (workspace or narrowed -p) and verify parity in parallel.",
    )
    build_nextest_parser.add_argument("--plan-file", type=Path, required=True)
    build_nextest_parser.add_argument("--expected-plan-hash", default=None)
    build_nextest_parser.add_argument("--out-dir", type=Path, required=True)
    build_nextest_parser.add_argument("--root", type=Path, default=ROOT)
    build_nextest_parser.add_argument("--max-workers", type=int, default=None)
    build_nextest_parser.add_argument("--github-output", type=Path, default=None)

    stage_parser = subparsers.add_parser(
        "stage-native-tests",
        help="Build and package native integration and container test executables with SHA-256 manifest.",
    )
    stage_parser.add_argument("--root", type=Path, default=ROOT)
    stage_parser.add_argument("--out-dir", type=Path, required=True)
    stage_parser.add_argument("--archive-out", type=Path, required=True)
    stage_parser.add_argument("--manifest-out", type=Path, required=True)
    stage_parser.add_argument("--plan-hash", default=None)
    stage_parser.add_argument("--ci-run-id", default=None)
    stage_parser.add_argument(
        "--group-set",
        choices=("all", "default", "feature-gated"),
        default="all",
    )
    stage_parser.add_argument(
        "--workspace-reuse",
        action="store_true",
        help="Reuse binaries already compiled by --workspace nextest build (group-set=default only).",
    )
    stage_parser.add_argument("--github-output", type=Path, default=None)

    verify_native_parser = subparsers.add_parser(
        "verify-native-tests",
        help="Verify native tests manifest/archive SHA-256 and extract verified executables.",
    )
    verify_native_parser.add_argument("--root", type=Path, default=ROOT)
    verify_native_parser.add_argument("--archive", type=Path, required=True)
    verify_native_parser.add_argument("--manifest", type=Path, required=True)
    verify_native_parser.add_argument("--dest", type=Path, required=True)
    verify_native_parser.add_argument("--expected-manifest-sha256", required=True)
    verify_native_parser.add_argument(
        "--group-set",
        choices=("all", "default", "feature-gated"),
        default="all",
    )
    verify_native_parser.add_argument("--default-archive", type=Path, default=None)
    verify_native_parser.add_argument("--default-manifest", type=Path, default=None)
    verify_native_parser.add_argument("--expected-default-manifest-sha256", default=None)
    verify_native_parser.add_argument("--expected-plan-hash", default=None)
    verify_native_parser.add_argument("--expected-ci-run-id", default=None)
    verify_native_parser.add_argument("--reaper-src", type=Path, default=None)

    prune_clippy_parser = subparsers.add_parser(
        "prune-clippy-target",
        help="Prune workspace artifacts from a clippy target/debug directory before saving cache.",
    )
    prune_clippy_parser.add_argument("--target-dir", type=Path, required=True)
    prune_clippy_parser.add_argument("--root", type=Path, default=ROOT)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    if args.verify_linux_mold or args.command == "verify-linux-mold":
        try:
            result = verify_linux_mold(bin_dir=args.bin_dir)
        except ValueError as error:
            print(str(error), file=sys.stderr)
            return 1
        print(json.dumps(result, indent=2))
        return 0

    if args.command == "install":
        github_path = args.github_path
        if github_path is None and args.add_to_github_path:
            env_path = os.environ.get("GITHUB_PATH")
            if env_path:
                github_path = Path(env_path)
        try:
            result = install_tools(
                tools=args.tools,
                dest=args.dest,
                os_name=args.os_name,
                arch=args.arch,
                github_path=github_path,
            )
        except (ValueError, RuntimeError, urllib.error.URLError, OSError) as error:
            print(str(error), file=sys.stderr)
            return 1
        print(json.dumps(result, indent=2))
        return 0

    if args.command == "prune-caches":
        repo = _resolve_repo_arg(args.repo)
        try:
            result = prune_caches(
                repo=repo,
                target_ref=args.ref,
                max_bytes=args.max_bytes,
                dry_run=args.dry_run,
                include_closed_prs=args.include_closed_prs,
            )
        except (ValueError, RuntimeError) as error:
            print(str(error), file=sys.stderr)
            return 1
        print(json.dumps(result, indent=2))
        if result["quotaStatus"] != "ok":
            if os.environ.get("GITHUB_ACTIONS") == "true":
                print(
                    f"::warning::Actions cache still over budget ({result['totalBytesAfter']} bytes)",
                    file=sys.stderr,
                )
            if args.fail_on_over_budget:
                return 1
        return 0

    if args.command == "verify-nextest-partitions":
        try:
            unpartitioned = json.loads(args.unpartitioned.read_text(encoding="utf-8"))
            partitions = [
                (str(path), json.loads(path.read_text(encoding="utf-8")))
                for path in args.partitions
            ]
            result = verify_nextest_partitions(unpartitioned, partitions)
        except (OSError, ValueError, json.JSONDecodeError) as error:
            print(str(error), file=sys.stderr)
            return 1
        print(json.dumps(result, indent=2))
        return 0 if result["ok"] else 1

    if args.command == "build-nextest-archives":
        try:
            result = build_nextest_archives(
                plan_file=args.plan_file,
                expected_plan_hash=args.expected_plan_hash,
                out_dir=args.out_dir,
                root=args.root,
                max_workers=args.max_workers,
            )
        except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as error:
            print(str(error), file=sys.stderr)
            return 1
        if args.github_output is not None:
            archives = result["archives"]
            with args.github_output.open("a", encoding="utf-8") as handle:
                handle.write(f"build_mode={result['mode']}\n")
                handle.write(f"workspace_built={str(result['workspaceBuilt']).lower()}\n")
                for archive_name in ("engine", "host", "runtime"):
                    sha = archives.get(archive_name, {}).get("sha256", "")
                    handle.write(f"{archive_name}_archive_sha256={sha}\n")
        print(json.dumps(result, indent=2))
        return 0

    if args.command == "stage-native-tests":
        try:
            result = stage_native_tests(
                root=args.root,
                out_dir=args.out_dir,
                archive_out=args.archive_out,
                manifest_out=args.manifest_out,
                plan_hash=args.plan_hash,
                ci_run_id=args.ci_run_id or os.environ.get("GITHUB_RUN_ID"),
                group_set=args.group_set,
                workspace_reuse=args.workspace_reuse,
            )
        except (OSError, ValueError, RuntimeError, tarfile.TarError) as error:
            print(str(error), file=sys.stderr)
            return 1
        if args.github_output is not None:
            with args.github_output.open("a", encoding="utf-8") as handle:
                handle.write(f"manifest_sha256={result['manifestSha256']}\n")
                handle.write(f"archive_sha256={result['archiveSha256']}\n")
                handle.write(f"archive_bytes={result['archiveBytes']}\n")
                handle.write(f"raw_bytes={result['rawBytes']}\n")
        print(json.dumps({k: v for k, v in result.items() if k != "manifest"}, indent=2))
        return 0

    if args.command == "verify-native-tests":
        try:
            result = verify_native_tests(
                root=args.root,
                archive_path=args.archive,
                manifest_path=args.manifest,
                dest_dir=args.dest,
                expected_manifest_sha256=args.expected_manifest_sha256,
                group_set=args.group_set,
                default_archive_path=args.default_archive,
                default_manifest_path=args.default_manifest,
                expected_default_manifest_sha256=args.expected_default_manifest_sha256,
                expected_plan_hash=args.expected_plan_hash,
                expected_ci_run_id=args.expected_ci_run_id,
                reaper_src=args.reaper_src,
            )
        except (OSError, ValueError, json.JSONDecodeError, tarfile.TarError) as error:
            print(str(error), file=sys.stderr)
            return 1
        print(json.dumps(result, indent=2))
        return 0

    if args.command == "prune-clippy-target":
        try:
            result = prune_clippy_target(args.target_dir, root=args.root)
        except (OSError, ValueError) as error:
            print(str(error), file=sys.stderr)
            return 1
        print(json.dumps(result, indent=2))
        return 0

    parser.print_help(sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
