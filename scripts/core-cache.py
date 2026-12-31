#!/usr/bin/env python3
"""Hash-verified canonical prebuilt Core cache library (key, pack, verify, restore-or-build)."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import tomllib
from typing import Any, Sequence

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from package import UNKNOWN_NOGIT_HASH, private_shell_info, source_input_hash  # noqa: E402

ROOT = SCRIPTS_DIR.parent
SCHEMA_VERSION = 1
ARCHIVE_NAME = "core-prebuilt.tar.gz"
RECEIPT_NAME = "core-prebuilt-receipt.json"
VERIFICATION_RECEIPT_NAME = "verification-build.json"
BOT_GATEWAY_ENV = "AREAL_DEFAULT_BOT_GATEWAY_URL"
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")

# 按 (target_os, target_arch) 声明唯一规范构建配方，避免由宿主环境隐式决定缓存键。
# Linux X64 的 v2 缓存键绑定 clang + mold，避免复用其他链接配方的产物。
TARGET_PROFILES: dict[tuple[str, str], dict[str, Any]] = {
    ("Linux", "X64"): {
        "targetOs": "Linux",
        "targetArch": "X64",
        "targetTriple": "x86_64-unknown-linux-gnu",
        "cargoProfile": "debug",
        "CARGO_PROFILE_DEV_DEBUG": "0",
        "CARGO_INCREMENTAL": "0",
        "RUSTFLAGS": "",
        "CARGO_ENCODED_RUSTFLAGS": "",
        "targetRustflags": "-C link-arg=-fuse-ld=mold",
        "targetRustflagsEnv": "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS",
        "linker": "clang",
        "targetLinkerEnv": "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER",
        "features": (),
        "deploymentTarget": "",
        "cacheGeneration": "v2",
        "botGatewayUrlPolicy": "unset",
    },
    ("macOS", "ARM64"): {
        "targetOs": "macOS",
        "targetArch": "ARM64",
        "targetTriple": "aarch64-apple-darwin",
        "cargoProfile": "debug",
        "CARGO_PROFILE_DEV_DEBUG": "0",
        "CARGO_INCREMENTAL": "0",
        "RUSTFLAGS": "",
        "CARGO_ENCODED_RUSTFLAGS": "",
        "targetRustflags": "",
        "targetRustflagsEnv": "CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS",
        "linker": "",
        "targetLinkerEnv": "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER",
        "features": (),
        "deploymentTarget": None,  # 运行期从 runtime/host-tools/bash.lock.json 解析 minimumMacOSVersion
        "cacheGeneration": "v1",
        "botGatewayUrlPolicy": "unset",
    },
}

_REQUIRED_EXECUTABLES: dict[tuple[str, str], tuple[str, ...]] = {
    ("Linux", "X64"): (
        "areal",
        "areal-runtime",
        "areal-runtime-fs",
        "areal-runtime-reaper",
    ),
    ("macOS", "ARM64"): (
        "areal",
        "areal-runtime",
        "areal-runtime-fs",
        "areal-runtime-reaper",
        "areal-browser-worker",
        "shells/bash",
        "shells/sh",
    ),
}

_REQUIRED_DATA_FILES: dict[tuple[str, str], tuple[str, ...]] = {
    ("Linux", "X64"): (VERIFICATION_RECEIPT_NAME,),
    ("macOS", "ARM64"): (
        "shells/build.json",
        "shells/COPYING",
        "shells/corresponding-source.tar.gz",
        VERIFICATION_RECEIPT_NAME,
    ),
}

_VERIFICATION_RECEIPT_FILES: dict[tuple[str, str], tuple[str, ...]] = {
    ("Linux", "X64"): (
        "areal",
        "areal-runtime",
        "areal-runtime-fs",
        "areal-runtime-reaper",
    ),
    ("macOS", "ARM64"): (
        "areal",
        "areal-runtime",
        "areal-runtime-fs",
        "shells/bash",
        "shells/sh",
        "shells/build.json",
        "shells/COPYING",
        "shells/corresponding-source.tar.gz",
    ),
}

_ALLOWED_TAR_DIRS: dict[tuple[str, str], frozenset[str]] = {
    ("Linux", "X64"): frozenset(),
    ("macOS", "ARM64"): frozenset({"shells"}),
}


def file_sha256(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(json.dumps(payload, indent=2, ensure_ascii=False) + "\n")
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def default_host_target() -> tuple[str, str]:
    mapping = {
        ("Linux", "x86_64"): ("Linux", "X64"),
        ("Darwin", "arm64"): ("macOS", "ARM64"),
    }
    target = mapping.get((platform.system(), platform.machine()))
    if target is None:
        raise ValueError(
            f"unsupported host platform {platform.system()}/{platform.machine()}; pass --target-os and --target-arch explicitly"
        )
    return target


def required_executables(target_os: str, target_arch: str) -> tuple[str, ...]:
    key = (target_os, target_arch)
    if key not in _REQUIRED_EXECUTABLES:
        raise ValueError(f"unsupported target profile: {target_os}/{target_arch}")
    return _REQUIRED_EXECUTABLES[key]


def required_files(target_os: str, target_arch: str) -> tuple[str, ...]:
    key = (target_os, target_arch)
    if key not in _REQUIRED_EXECUTABLES:
        raise ValueError(f"unsupported target profile: {target_os}/{target_arch}")
    return tuple(sorted((*_REQUIRED_EXECUTABLES[key], *_REQUIRED_DATA_FILES[key])))


def read_rust_toolchain_channel(root: Path) -> str:
    toolchain_path = root / "rust-toolchain.toml"
    data = tomllib.loads(toolchain_path.read_text(encoding="utf-8"))
    channel = data.get("toolchain", {}).get("channel")
    if not isinstance(channel, str) or not channel.strip():
        raise ValueError(f"missing toolchain.channel in {toolchain_path}")
    return channel.strip()


def read_macos_deployment_target(root: Path) -> str:
    lock_path = root / "runtime/host-tools/bash.lock.json"
    data = json.loads(lock_path.read_text(encoding="utf-8"))
    minimum = data.get("minimumMacOSVersion")
    if not isinstance(minimum, str) or not minimum.strip():
        raise ValueError(f"missing minimumMacOSVersion in {lock_path}")
    return minimum.strip()


def resolved_profile(root: Path, target_os: str, target_arch: str) -> dict[str, Any]:
    key = (target_os, target_arch)
    base = TARGET_PROFILES.get(key)
    if base is None:
        raise ValueError(f"unsupported target profile: {target_os}/{target_arch}")
    profile = dict(base)
    profile["features"] = list(base["features"])
    profile["rustToolchainChannel"] = read_rust_toolchain_channel(root)
    if target_os == "macOS":
        profile["deploymentTarget"] = read_macos_deployment_target(root)
    else:
        profile["deploymentTarget"] = str(base["deploymentTarget"] or "")
    return profile


def expected_effective_rustflags(profile: dict[str, Any]) -> str:
    if profile["CARGO_ENCODED_RUSTFLAGS"]:
        return f"encoded:{profile['CARGO_ENCODED_RUSTFLAGS']}"
    if profile["RUSTFLAGS"]:
        return str(profile["RUSTFLAGS"])
    return str(profile["targetRustflags"])


def expected_effective_linker(profile: dict[str, Any]) -> str:
    return str(profile["linker"])


def observe_effective_flags(profile: dict[str, Any], env: dict[str, str]) -> tuple[str, str]:
    encoded = env.get("CARGO_ENCODED_RUSTFLAGS", "")
    plain = env.get("RUSTFLAGS", "")
    target_flags = env.get(profile["targetRustflagsEnv"], "")
    if encoded:
        effective_rustflags = f"encoded:{encoded}"
    elif plain:
        effective_rustflags = plain
    else:
        effective_rustflags = target_flags
    effective_linker = env.get(profile["targetLinkerEnv"], "")
    return effective_rustflags, effective_linker


def check_bot_gateway_policy(env: dict[str, str]) -> None:
    # option_env!("AREAL_DEFAULT_BOT_GATEWAY_URL") 在设为 "" 时返回 Some("")，与未设置 None 语义不同，
    # 因此共享缓存发布与消费模式禁止该变量以任何值（含空串）存在。
    if BOT_GATEWAY_ENV in env:
        raise ValueError(f"{BOT_GATEWAY_ENV} must be unset for shared core cache operations")


def build_subprocess_env(
    profile: dict[str, Any], base_env: dict[str, str] | None = None
) -> dict[str, str]:
    env = dict(os.environ if base_env is None else base_env)
    for key in (
        BOT_GATEWAY_ENV,
        "RUSTFLAGS",
        "CARGO_ENCODED_RUSTFLAGS",
        profile["targetRustflagsEnv"],
        profile["targetLinkerEnv"],
    ):
        env.pop(key, None)
    env["CARGO_PROFILE_DEV_DEBUG"] = str(profile["CARGO_PROFILE_DEV_DEBUG"])
    env["CARGO_INCREMENTAL"] = str(profile["CARGO_INCREMENTAL"])
    if profile["CARGO_ENCODED_RUSTFLAGS"]:
        env["CARGO_ENCODED_RUSTFLAGS"] = str(profile["CARGO_ENCODED_RUSTFLAGS"])
    if profile["RUSTFLAGS"]:
        env["RUSTFLAGS"] = str(profile["RUSTFLAGS"])
    if profile["targetRustflags"]:
        env[profile["targetRustflagsEnv"]] = str(profile["targetRustflags"])
    if profile["linker"]:
        env[profile["targetLinkerEnv"]] = str(profile["linker"])
    if profile["deploymentTarget"]:
        env["MACOSX_DEPLOYMENT_TARGET"] = str(profile["deploymentTarget"])
    return env


def compute_target_cache_key(root: Path, target_os: str, target_arch: str) -> dict[str, Any]:
    root = Path(root).resolve()
    profile = resolved_profile(root, target_os, target_arch)
    input_hash = source_input_hash(root)
    if input_hash == UNKNOWN_NOGIT_HASH or not _HEX64_RE.fullmatch(input_hash):
        raise ValueError(
            f"cannot compute core cache key from invalid source_input_hash: {input_hash!r}"
        )
    verification_sha = file_sha256(root / "scripts/verification.py")
    core_cache_sha = file_sha256(root / "scripts/core-cache.py")
    canonical_profile = {
        "targetOs": profile["targetOs"],
        "targetArch": profile["targetArch"],
        "targetTriple": profile["targetTriple"],
        "rustToolchainChannel": profile["rustToolchainChannel"],
        "cargoProfile": profile["cargoProfile"],
        "CARGO_PROFILE_DEV_DEBUG": profile["CARGO_PROFILE_DEV_DEBUG"],
        "CARGO_INCREMENTAL": profile["CARGO_INCREMENTAL"],
        "RUSTFLAGS": profile["RUSTFLAGS"],
        "CARGO_ENCODED_RUSTFLAGS": profile["CARGO_ENCODED_RUSTFLAGS"],
        "targetRustflags": profile["targetRustflags"],
        "linker": profile["linker"],
        "features": list(profile["features"]),
        "deploymentTarget": profile["deploymentTarget"],
        "cacheGeneration": profile["cacheGeneration"],
        "botGatewayUrlPolicy": profile["botGatewayUrlPolicy"],
    }
    payload = {
        "cacheSchemaVersion": SCHEMA_VERSION,
        "sourceInputHash": input_hash,
        "profile": canonical_profile,
        "verificationScriptSha256": verification_sha,
        "coreCacheScriptSha256": core_cache_sha,
    }
    canonical_bytes = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    target_hash = hashlib.sha256(canonical_bytes).hexdigest()
    cache_key = (
        f"core-prebuilt-{profile['cacheGeneration']}-{target_os}-{target_arch}-{target_hash}"
    )
    return {
        "schemaVersion": SCHEMA_VERSION,
        "cacheGeneration": profile["cacheGeneration"],
        "targetOs": target_os,
        "targetArch": target_arch,
        "targetTriple": profile["targetTriple"],
        "cacheKey": cache_key,
        "targetCacheKey": cache_key,
        "targetHash": target_hash,
        "sourceInputHash": input_hash,
        "profile": canonical_profile,
        "verificationScriptSha256": verification_sha,
        "coreCacheScriptSha256": core_cache_sha,
    }


def observe_rustc(env: dict[str, str] | None = None) -> dict[str, str]:
    output = subprocess.check_output(["rustc", "-vV"], text=True, env=env)
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    if not lines:
        raise ValueError("rustc -vV returned empty output")
    fields: dict[str, str] = {}
    for line in lines[1:]:
        if ":" in line:
            key, value = line.split(":", 1)
            fields[key.strip()] = value.strip()
    release = fields.get("release", "")
    host = fields.get("host", "")
    if not release or not host:
        raise ValueError(f"failed to parse rustc -vV metadata: {output!r}")
    return {
        "rustcVersion": lines[0],
        "rustcChannel": release,
        "rustcHost": host,
    }


def verify_runner_rustc(
    profile: dict[str, Any], env: dict[str, str] | None = None
) -> dict[str, str]:
    info = observe_rustc(env=env)
    if info["rustcChannel"] != profile["rustToolchainChannel"]:
        raise ValueError(
            f"runner rustc channel mismatch: expected {profile['rustToolchainChannel']}, got {info['rustcChannel']}"
        )
    if info["rustcHost"] != profile["targetTriple"]:
        raise ValueError(
            f"runner rustc target triple mismatch: expected {profile['targetTriple']}, got {info['rustcHost']}"
        )
    return info


def observe_macos_sdk(target_os: str, env: dict[str, str] | None = None) -> str | None:
    if target_os != "macOS":
        return None
    try:
        return subprocess.check_output(
            ["/usr/bin/xcrun", "--show-sdk-version"], text=True, env=env
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return None


def git_head_revision(root: Path) -> str:
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()


def wipe_core_outputs(target_dir: Path) -> None:
    if not target_dir.exists():
        return
    for name in ("areal", "areal-browser-worker", VERIFICATION_RECEIPT_NAME, "shells"):
        path = target_dir / name
        if path.is_symlink() or path.is_file():
            path.unlink(missing_ok=True)
        elif path.is_dir():
            shutil.rmtree(path)
    for entry in list(target_dir.iterdir()):
        if entry.name.startswith("areal-runtime"):
            if entry.is_symlink() or entry.is_file():
                entry.unlink(missing_ok=True)
            elif entry.is_dir():
                shutil.rmtree(entry)


def _format_mode(mode_bits: int) -> str:
    return f"{mode_bits:04o}"


def _inspect_core_directory(
    root: Path,
    target_dir: Path,
    target_os: str,
    target_arch: str,
    expected_input_hash: str,
    *,
    env: dict[str, str] | None = None,
) -> dict[str, dict[str, str]]:
    execs = set(required_executables(target_os, target_arch))
    req_files = required_files(target_os, target_arch)
    if target_os == "macOS" and (target_dir / "shells").is_symlink():
        raise ValueError("Runtime shells must be a real directory, not a symlink")

    file_records: dict[str, dict[str, str]] = {}
    for rel in req_files:
        path = target_dir / rel
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"missing required core artifact: {rel}")
        mode_bits = stat.S_IMODE(path.stat().st_mode)
        if rel in execs and not os.access(path, os.X_OK):
            raise ValueError(f"required core executable is not executable: {rel}")
        file_records[rel] = {
            "sha256": file_sha256(path),
            "mode": _format_mode(mode_bits),
        }

    # 校验 verification-build.json 与磁盘产物完全一致
    vb_path = target_dir / VERIFICATION_RECEIPT_NAME
    vb = json.loads(vb_path.read_text(encoding="utf-8"))
    if vb.get("inputHash") != expected_input_hash:
        raise ValueError(
            f"verification-build.json inputHash mismatch: expected {expected_input_hash}, got {vb.get('inputHash')!r}"
        )
    vb_files = vb.get("files")
    if not isinstance(vb_files, dict):
        raise ValueError("verification-build.json missing files map")
    expected_vb_files = set(_VERIFICATION_RECEIPT_FILES[(target_os, target_arch)])
    missing_vb = sorted(expected_vb_files - set(vb_files))
    if missing_vb:
        raise ValueError(f"verification-build.json missing expected entries: {missing_vb}")
    for rel, vb_sha in vb_files.items():
        if rel not in file_records:
            raise ValueError(f"verification-build.json references unarchived file: {rel}")
        if file_records[rel]["sha256"] != vb_sha:
            raise ValueError(f"verification-build.json checksum mismatch for {rel}")

    # 执行 areal build-info 核验嵌入的 inputHash（禁止 unknown-nogit）
    build_info_raw = subprocess.check_output(
        [str(target_dir / "areal"), "build-info"],
        text=True,
        env=env,
        timeout=30,
    )
    build_info = json.loads(build_info_raw)
    embedded_hash = build_info.get("inputHash")
    if not isinstance(embedded_hash, str) or embedded_hash == UNKNOWN_NOGIT_HASH:
        raise ValueError(f"refusing core binary with invalid embedded inputHash: {embedded_hash!r}")
    if embedded_hash != expected_input_hash:
        raise ValueError(
            f"areal build-info inputHash mismatch: expected {expected_input_hash}, got {embedded_hash}"
        )

    if target_os == "macOS":
        private_shell_info(root, target_dir)
        for rel in required_executables(target_os, target_arch):
            subprocess.run(
                ["/usr/bin/codesign", "--verify", "--strict", str(target_dir / rel)],
                check=True,
                capture_output=True,
                text=True,
                timeout=30,
            )

    return file_records


def _build_manifest(
    *,
    key_info: dict[str, Any],
    core_source: str,
    source_revision: str,
    cached_from_revision: str | None,
    plan_hash: str | None,
    ci_run_id: str | None,
    effective_rustflags: str,
    effective_linker: str,
    rustc_version: str,
    file_records: dict[str, dict[str, str]],
) -> dict[str, Any]:
    return {
        "schemaVersion": SCHEMA_VERSION,
        "coreSource": core_source,
        "targetOs": key_info["targetOs"],
        "targetArch": key_info["targetArch"],
        "targetTriple": key_info["targetTriple"],
        "targetCacheKey": key_info["targetCacheKey"],
        "sourceInputHash": key_info["sourceInputHash"],
        "sourceRevision": source_revision,
        "cachedFromRevision": cached_from_revision,
        "planHash": plan_hash,
        "ciRunId": ci_run_id,
        "effectiveRustflags": effective_rustflags,
        "effectiveLinker": effective_linker,
        "deploymentTarget": key_info["profile"]["deploymentTarget"],
        "rustcVersion": rustc_version,
        "files": file_records,
    }


def _normalize_file_records(
    file_records: dict[str, dict[str, str]],
    target_os: str,
    target_arch: str,
) -> dict[str, dict[str, str]]:
    execs = set(required_executables(target_os, target_arch))
    req_files = required_files(target_os, target_arch)
    # 归档固定可执行位为 0755、数据文件为 0644，保持 receipt、manifest 与归档内权限精确一致。
    return {
        rel: {
            "sha256": file_records[rel]["sha256"],
            "mode": "0755" if rel in execs else "0644",
        }
        for rel in req_files
    }


def _resolve_plan_hash(plan_hash: str | None, env: dict[str, str]) -> str | None:
    if plan_hash is not None:
        return plan_hash
    return env.get("AREAL_VERIFICATION_PLAN_HASH") or None


def _resolve_ci_run_id(ci_run_id: str | None, env: dict[str, str]) -> str | None:
    if ci_run_id is not None:
        return ci_run_id
    return env.get("AREAL_VERIFICATION_CI_RUN_ID") or env.get("GITHUB_RUN_ID") or None


def _pack_root_members_archive(
    root: Path,
    archive_path: Path,
    member_modes: dict[str, int],
) -> str:
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=".core-artifact.", suffix=".tar.gz", dir=archive_path.parent
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with tarfile.open(tmp_path, "w:gz", compresslevel=6) as archive:
            for rel in sorted(member_modes):
                src = root / rel
                data = src.read_bytes()
                info = tarfile.TarInfo(name=rel)
                info.size = len(data)
                info.mode = member_modes[rel]
                info.mtime = 0
                info.uid = 0
                info.gid = 0
                info.uname = ""
                info.gname = ""
                with src.open("rb") as handle:
                    archive.addfile(info, handle)
        os.replace(tmp_path, archive_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return file_sha256(archive_path)


def _safe_extract_root_members(
    archive_path: Path,
    staging_dir: Path,
    expected_members: set[str],
) -> None:
    staging_resolved = staging_dir.resolve()
    seen_files: set[str] = set()
    with tarfile.open(archive_path, "r:gz") as archive:
        members = archive.getmembers()
        for member in members:
            if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                raise ValueError(f"unsafe tar member type for {member.name!r}")
            if not (member.isfile() or member.isdir()):
                raise ValueError(f"unsupported tar member type for {member.name!r}")
            rel = _validate_tar_member_name(member.name)
            if member.isdir():
                continue
            if rel not in expected_members:
                raise ValueError(f"unexpected file in archive: {rel!r}")
            if rel in seen_files:
                raise ValueError(f"duplicate file in archive: {rel!r}")
            seen_files.add(rel)

        missing = sorted(expected_members - seen_files)
        if missing:
            raise ValueError(f"archive missing required files: {missing}")

        for member in members:
            if not member.isfile():
                continue
            rel = _validate_tar_member_name(member.name)
            dest = (staging_dir / rel).resolve()
            if not dest.is_relative_to(staging_resolved):
                raise ValueError(f"tar extraction escaped staging dir: {rel!r}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            extracted = archive.extractfile(member)
            if extracted is None:
                raise ValueError(f"unable to read tar member: {rel!r}")
            with extracted, dest.open("wb") as out_stream:
                shutil.copyfileobj(extracted, out_stream)
            dest.chmod(member.mode & 0o777)


def _pack_archive(
    target_dir: Path,
    archive_path: Path,
    file_names: tuple[str, ...],
    exec_names: set[str],
) -> str:
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=".core-prebuilt.", suffix=".tar.gz", dir=archive_path.parent
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with tarfile.open(tmp_path, "w:gz", compresslevel=6) as archive:
            for rel in sorted(file_names):
                src = target_dir / rel
                data = src.read_bytes()
                info = tarfile.TarInfo(name=rel)
                info.size = len(data)
                info.mode = 0o755 if rel in exec_names else 0o644
                info.mtime = 0
                info.uid = 0
                info.gid = 0
                info.uname = ""
                info.gname = ""
                with src.open("rb") as handle:
                    archive.addfile(info, handle)
        os.replace(tmp_path, archive_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return file_sha256(archive_path)


def _validate_tar_member_name(name: str) -> str:
    if not name or "\\" in name or name.startswith("/"):
        raise ValueError(f"unsafe tar member path: {name!r}")
    pure = PurePosixPath(name)
    if pure.is_absolute() or ".." in pure.parts or "." in pure.parts:
        raise ValueError(f"unsafe tar member traversal: {name!r}")
    normalized = pure.as_posix()
    if normalized != name.rstrip("/"):
        raise ValueError(f"non-canonical tar member path: {name!r}")
    return normalized


def safe_extract_archive(
    archive_path: Path,
    staging_dir: Path,
    expected_files: set[str],
    target_os: str,
    target_arch: str,
) -> None:
    allowed_dirs = _ALLOWED_TAR_DIRS[(target_os, target_arch)]
    staging_resolved = staging_dir.resolve()
    seen_files: set[str] = set()
    with tarfile.open(archive_path, "r:gz") as archive:
        members = archive.getmembers()
        for member in members:
            if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                raise ValueError(f"unsafe tar member type for {member.name!r}")
            if not (member.isfile() or member.isdir()):
                raise ValueError(f"unsupported tar member type for {member.name!r}")
            rel = _validate_tar_member_name(member.name)
            if member.isdir():
                if rel not in allowed_dirs:
                    raise ValueError(f"unexpected directory in archive: {rel!r}")
                continue
            if rel not in expected_files:
                raise ValueError(f"unexpected file in archive: {rel!r}")
            if rel in seen_files:
                raise ValueError(f"duplicate file in archive: {rel!r}")
            seen_files.add(rel)

        missing = sorted(expected_files - seen_files)
        if missing:
            raise ValueError(f"archive missing required files: {missing}")

        for member in members:
            if not member.isfile():
                continue
            rel = _validate_tar_member_name(member.name)
            dest = (staging_dir / rel).resolve()
            if not dest.is_relative_to(staging_resolved):
                raise ValueError(f"tar extraction escaped staging dir: {rel!r}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            extracted = archive.extractfile(member)
            if extracted is None:
                raise ValueError(f"unable to read tar member: {rel!r}")
            with extracted, dest.open("wb") as out_stream:
                shutil.copyfileobj(extracted, out_stream)
            dest.chmod(member.mode & 0o777)


def pack(
    root: Path,
    target_os: str,
    target_arch: str,
    out_dir: Path,
    *,
    manifest_out: Path | None = None,
    plan_hash: str | None = None,
    ci_run_id: str | None = None,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    root = Path(root).resolve()
    out_dir = Path(out_dir).resolve()
    active_env = dict(os.environ if env is None else env)
    check_bot_gateway_policy(active_env)

    profile = resolved_profile(root, target_os, target_arch)
    observed_flags, observed_linker = observe_effective_flags(profile, active_env)
    exp_flags = expected_effective_rustflags(profile)
    exp_linker = expected_effective_linker(profile)
    if observed_flags != exp_flags:
        raise ValueError(
            f"effective RUSTFLAGS mismatch for {target_os}/{target_arch}: expected {exp_flags!r}, got {observed_flags!r}"
        )
    if observed_linker != exp_linker:
        raise ValueError(
            f"effective linker mismatch for {target_os}/{target_arch}: expected {exp_linker!r}, got {observed_linker!r}"
        )

    key_info = compute_target_cache_key(root, target_os, target_arch)
    rustc_info = verify_runner_rustc(profile, env=active_env)
    target_dir = root / "target" / profile["cargoProfile"]
    file_records = _inspect_core_directory(
        root,
        target_dir,
        target_os,
        target_arch,
        key_info["sourceInputHash"],
        env=active_env,
    )

    execs = set(required_executables(target_os, target_arch))
    req_files = required_files(target_os, target_arch)
    normalized_records = _normalize_file_records(file_records, target_os, target_arch)

    out_dir.mkdir(parents=True, exist_ok=True)
    archive_path = out_dir / ARCHIVE_NAME
    archive_sha = _pack_archive(target_dir, archive_path, req_files, execs)
    revision = git_head_revision(root)
    receipt: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "cacheGeneration": profile["cacheGeneration"],
        "targetOs": target_os,
        "targetArch": target_arch,
        "targetCacheKey": key_info["targetCacheKey"],
        "sourceInputHash": key_info["sourceInputHash"],
        "builtFromRevision": revision,
        "targetTriple": profile["targetTriple"],
        "rustcVersion": rustc_info["rustcVersion"],
        "rustcChannel": rustc_info["rustcChannel"],
        "effectiveRustflags": observed_flags,
        "effectiveLinker": observed_linker,
        "deploymentTarget": profile["deploymentTarget"],
        "observedMacOSSdk": observe_macos_sdk(target_os, env=active_env),
        "archiveName": ARCHIVE_NAME,
        "archiveSha256": archive_sha,
        "files": normalized_records,
    }
    write_json_atomic(out_dir / RECEIPT_NAME, receipt)

    if manifest_out is not None:
        manifest = _build_manifest(
            key_info=key_info,
            core_source="fresh-build",
            source_revision=revision,
            cached_from_revision=None,
            plan_hash=_resolve_plan_hash(plan_hash, active_env),
            ci_run_id=_resolve_ci_run_id(ci_run_id, active_env),
            effective_rustflags=observed_flags,
            effective_linker=observed_linker,
            rustc_version=rustc_info["rustcVersion"],
            file_records=normalized_records,
        )
        write_json_atomic(Path(manifest_out).resolve(), manifest)

    return receipt


def verify(
    root: Path,
    target_os: str,
    target_arch: str,
    cache_dir: Path,
    *,
    manifest_out: Path | None = None,
    plan_hash: str | None = None,
    ci_run_id: str | None = None,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    root = Path(root).resolve()
    cache_dir = Path(cache_dir).resolve()
    active_env = dict(os.environ if env is None else env)
    profile = resolved_profile(root, target_os, target_arch)
    target_dir = root / "target" / profile["cargoProfile"]

    try:
        check_bot_gateway_policy(active_env)
        key_info = compute_target_cache_key(root, target_os, target_arch)
        rustc_info = verify_runner_rustc(profile, env=active_env)

        receipt_path = cache_dir / RECEIPT_NAME
        if receipt_path.is_symlink() or not receipt_path.is_file():
            raise ValueError(f"missing core cache receipt: {receipt_path}")
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        if not isinstance(receipt, dict):
            raise ValueError("core cache receipt must be a JSON object")

        if receipt.get("schemaVersion") != SCHEMA_VERSION:
            raise ValueError(f"unsupported receipt schemaVersion: {receipt.get('schemaVersion')!r}")
        if receipt.get("targetOs") != target_os or receipt.get("targetArch") != target_arch:
            raise ValueError("receipt targetOs/targetArch mismatch")
        if receipt.get("targetTriple") != profile["targetTriple"]:
            raise ValueError(
                f"receipt targetTriple mismatch: expected {profile['targetTriple']}, got {receipt.get('targetTriple')!r}"
            )
        if receipt.get("targetCacheKey") != key_info["targetCacheKey"]:
            raise ValueError(
                f"receipt targetCacheKey mismatch: expected {key_info['targetCacheKey']}, got {receipt.get('targetCacheKey')!r}"
            )
        if receipt.get("sourceInputHash") != key_info["sourceInputHash"]:
            raise ValueError("receipt sourceInputHash mismatch")
        if receipt.get("rustcChannel") != profile["rustToolchainChannel"]:
            raise ValueError("receipt rustcChannel mismatch")

        exp_flags = expected_effective_rustflags(profile)
        exp_linker = expected_effective_linker(profile)
        if receipt.get("effectiveRustflags") != exp_flags:
            raise ValueError(
                f"receipt effectiveRustflags mismatch: expected {exp_flags!r}, got {receipt.get('effectiveRustflags')!r}"
            )
        if receipt.get("effectiveLinker") != exp_linker:
            raise ValueError(
                f"receipt effectiveLinker mismatch: expected {exp_linker!r}, got {receipt.get('effectiveLinker')!r}"
            )
        if receipt.get("deploymentTarget") != profile["deploymentTarget"]:
            raise ValueError(
                f"receipt deploymentTarget mismatch: expected {profile['deploymentTarget']!r}, got {receipt.get('deploymentTarget')!r}"
            )

        receipt_files = receipt.get("files")
        expected_files = set(required_files(target_os, target_arch))
        if not isinstance(receipt_files, dict) or set(receipt_files) != expected_files:
            raise ValueError("receipt file inventory does not match required target artifacts")

        archive_name = receipt.get("archiveName", ARCHIVE_NAME)
        if (
            not isinstance(archive_name, str)
            or "/" in archive_name
            or "\\" in archive_name
            or archive_name in ("", ".", "..")
        ):
            raise ValueError(f"invalid receipt archiveName: {archive_name!r}")
        archive_path = cache_dir / archive_name
        if archive_path.is_symlink() or not archive_path.is_file():
            raise ValueError(f"missing core cache archive: {archive_path}")
        if file_sha256(archive_path) != receipt.get("archiveSha256"):
            raise ValueError("core cache archive SHA-256 mismatch")

        target_dir.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".core-cache-stage-", dir=target_dir) as stage_str:
            stage_dir = Path(stage_str)
            safe_extract_archive(archive_path, stage_dir, expected_files, target_os, target_arch)

            execs = set(required_executables(target_os, target_arch))
            for rel in sorted(expected_files):
                staged_file = stage_dir / rel
                meta = receipt_files[rel]
                if not isinstance(meta, dict):
                    raise ValueError(f"invalid receipt file entry for {rel}")
                actual_sha = file_sha256(staged_file)
                if actual_sha != meta.get("sha256"):
                    raise ValueError(f"extracted file SHA-256 mismatch: {rel}")
                actual_mode = _format_mode(stat.S_IMODE(staged_file.stat().st_mode))
                expected_mode = meta.get("mode")
                if actual_mode != expected_mode:
                    raise ValueError(
                        f"extracted file mode mismatch for {rel}: expected {expected_mode!r}, got {actual_mode!r}"
                    )
                if rel in execs and not os.access(staged_file, os.X_OK):
                    raise ValueError(f"extracted executable lacks execute permission: {rel}")

            # 清理旧产物后再落盘，并核验 verification-build.json、areal build-info 与 macOS 签名。
            wipe_core_outputs(target_dir)
            for rel in sorted(expected_files):
                dest = target_dir / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                os.replace(stage_dir / rel, dest)

        verified_records = _inspect_core_directory(
            root,
            target_dir,
            target_os,
            target_arch,
            key_info["sourceInputHash"],
            env=active_env,
        )
        for rel in sorted(expected_files):
            if verified_records[rel]["sha256"] != receipt_files[rel]["sha256"]:
                raise ValueError(f"installed file SHA-256 mismatch: {rel}")
            if verified_records[rel]["mode"] != receipt_files[rel]["mode"]:
                raise ValueError(f"installed file mode mismatch: {rel}")

        revision = git_head_revision(root)
        manifest = _build_manifest(
            key_info=key_info,
            core_source="cache",
            source_revision=revision,
            cached_from_revision=str(receipt.get("builtFromRevision") or ""),
            plan_hash=_resolve_plan_hash(plan_hash, active_env),
            ci_run_id=_resolve_ci_run_id(ci_run_id, active_env),
            effective_rustflags=exp_flags,
            effective_linker=exp_linker,
            rustc_version=rustc_info["rustcVersion"],
            file_records=verified_records,
        )
        if manifest_out is not None:
            write_json_atomic(Path(manifest_out).resolve(), manifest)
        return {
            "passed": True,
            "cacheHit": True,
            "coreSource": "cache",
            "targetCacheKey": key_info["targetCacheKey"],
            "sourceInputHash": key_info["sourceInputHash"],
            "sourceRevision": revision,
            "cachedFromRevision": manifest["cachedFromRevision"],
            "manifest": manifest,
        }
    except Exception:
        # 任何校验失败都必须 fail-closed 清理 target/debug 中的 Core/Runtime 产物。
        wipe_core_outputs(target_dir)
        raise


def restore_or_build(
    root: Path,
    target_os: str,
    target_arch: str,
    *,
    cache_dir: Path | None = None,
    manifest_out: Path | None = None,
    pack_out: Path | None = None,
    plan_hash: str | None = None,
    ci_run_id: str | None = None,
    verify_only: bool = False,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    root = Path(root).resolve()
    active_env = dict(os.environ if env is None else env)
    check_bot_gateway_policy(active_env)
    profile = resolved_profile(root, target_os, target_arch)
    target_dir = root / "target" / profile["cargoProfile"]

    resolved_cache_dir = Path(cache_dir).resolve() if cache_dir is not None else None
    resolved_pack_out = Path(pack_out).resolve() if pack_out is not None else None
    if verify_only:
        if resolved_cache_dir is None:
            raise ValueError("--verify-only requires --cache-dir")
        verified = verify(
            root,
            target_os,
            target_arch,
            resolved_cache_dir,
            manifest_out=manifest_out,
            plan_hash=plan_hash,
            ci_run_id=ci_run_id,
            env=active_env,
        )
        if resolved_pack_out is not None and resolved_pack_out != resolved_cache_dir:
            for stale_name in (RECEIPT_NAME, ARCHIVE_NAME):
                (resolved_pack_out / stale_name).unlink(missing_ok=True)
        return verified

    if resolved_cache_dir is not None and (resolved_cache_dir / RECEIPT_NAME).is_file():
        try:
            verified = verify(
                root,
                target_os,
                target_arch,
                resolved_cache_dir,
                manifest_out=manifest_out,
                plan_hash=plan_hash,
                ci_run_id=ci_run_id,
                env=active_env,
            )
            # 命中缓存时清理独立的 pack_out 目录，避免旧残留误触发后续缓存上传。
            if resolved_pack_out is not None and resolved_pack_out != resolved_cache_dir:
                for stale_name in (RECEIPT_NAME, ARCHIVE_NAME):
                    (resolved_pack_out / stale_name).unlink(missing_ok=True)
            return verified
        except (
            OSError,
            ValueError,
            KeyError,
            json.JSONDecodeError,
            subprocess.SubprocessError,
            tarfile.TarError,
        ) as error:
            print(
                f"core-cache: cached artifact rejected ({error}); rebuilding via make build",
                file=sys.stderr,
                flush=True,
            )

    wipe_core_outputs(target_dir)
    build_env = build_subprocess_env(profile, active_env)
    subprocess.run(["make", "build"], cwd=root, env=build_env, check=True)

    key_info = compute_target_cache_key(root, target_os, target_arch)
    rustc_info = verify_runner_rustc(profile, env=build_env)
    file_records = _inspect_core_directory(
        root,
        target_dir,
        target_os,
        target_arch,
        key_info["sourceInputHash"],
        env=build_env,
    )
    normalized_records = _normalize_file_records(file_records, target_os, target_arch)
    revision = git_head_revision(root)
    exp_flags = expected_effective_rustflags(profile)
    exp_linker = expected_effective_linker(profile)
    manifest = _build_manifest(
        key_info=key_info,
        core_source="fresh-build",
        source_revision=revision,
        cached_from_revision=None,
        plan_hash=_resolve_plan_hash(plan_hash, active_env),
        ci_run_id=_resolve_ci_run_id(ci_run_id, active_env),
        effective_rustflags=exp_flags,
        effective_linker=exp_linker,
        rustc_version=rustc_info["rustcVersion"],
        file_records=normalized_records,
    )
    if manifest_out is not None:
        write_json_atomic(Path(manifest_out).resolve(), manifest)

    packed_receipt = None
    if resolved_pack_out is not None:
        for stale_name in (RECEIPT_NAME, ARCHIVE_NAME):
            (resolved_pack_out / stale_name).unlink(missing_ok=True)
        packed_receipt = pack(
            root,
            target_os,
            target_arch,
            resolved_pack_out,
            manifest_out=None,
            plan_hash=plan_hash,
            ci_run_id=ci_run_id,
            env=build_env,
        )

    return {
        "passed": True,
        "cacheHit": False,
        "coreSource": "fresh-build",
        "targetCacheKey": key_info["targetCacheKey"],
        "sourceInputHash": key_info["sourceInputHash"],
        "sourceRevision": revision,
        "cachedFromRevision": None,
        "manifest": manifest,
        "packed": packed_receipt is not None,
    }


def finalize_core_artifact(
    root: Path,
    target_os: str,
    target_arch: str,
    *,
    manifest_in: Path,
    manifest_out: Path,
    archive_out: Path,
    report_path: Path | None = None,
    report_paths: Sequence[Path] | None = None,
    pack_dir: Path | None = None,
    sync_cache_dir: Path | None = None,
    plan_hash: str | None = None,
    ci_run_id: str | None = None,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """在 Core 生产者作业完成后封包可复用的运行期产物并写入带归档/成员摘要的权威清单。"""
    root = Path(root).resolve()
    manifest_in = Path(manifest_in).resolve()
    manifest_out = Path(manifest_out).resolve()
    archive_out = Path(archive_out).resolve()
    active_env = dict(os.environ if env is None else env)
    check_bot_gateway_policy(active_env)

    if manifest_in.is_symlink() or not manifest_in.is_file():
        raise ValueError(f"missing core producer manifest: {manifest_in}")
    manifest = json.loads(manifest_in.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict):
        raise ValueError("core producer manifest must be a JSON object")

    profile = resolved_profile(root, target_os, target_arch)
    key_info = compute_target_cache_key(root, target_os, target_arch)
    revision = git_head_revision(root)
    target_dir = root / "target" / profile["cargoProfile"]

    if manifest.get("schemaVersion") != SCHEMA_VERSION:
        raise ValueError(
            f"unsupported core manifest schemaVersion: {manifest.get('schemaVersion')!r}"
        )
    if manifest.get("targetOs") != target_os or manifest.get("targetArch") != target_arch:
        raise ValueError("core manifest targetOs/targetArch mismatch")
    if manifest.get("targetTriple") != profile["targetTriple"]:
        raise ValueError("core manifest targetTriple mismatch")
    if manifest.get("targetCacheKey") != key_info["targetCacheKey"]:
        raise ValueError("core manifest targetCacheKey mismatch")
    if manifest.get("sourceInputHash") != key_info["sourceInputHash"]:
        raise ValueError("core manifest sourceInputHash mismatch")
    if manifest.get("sourceRevision") != revision:
        raise ValueError("core manifest sourceRevision mismatch")

    core_source = manifest.get("coreSource")
    if core_source not in ("cache", "fresh-build"):
        raise ValueError(f"invalid coreSource in core manifest: {core_source!r}")
    if core_source == "cache" and not manifest.get("cachedFromRevision"):
        raise ValueError("cached core manifest must record cachedFromRevision")
    if core_source == "fresh-build" and manifest.get("cachedFromRevision") is not None:
        raise ValueError("fresh-build core manifest must record cachedFromRevision=null")

    resolved_plan_hash = _resolve_plan_hash(plan_hash, active_env) or manifest.get("planHash")
    resolved_ci_run_id = _resolve_ci_run_id(ci_run_id, active_env) or manifest.get("ciRunId")
    if plan_hash is not None and manifest.get("planHash") not in (None, plan_hash):
        raise ValueError("core manifest planHash mismatch")
    if ci_run_id is not None and manifest.get("ciRunId") not in (None, ci_run_id):
        raise ValueError("core manifest ciRunId mismatch")

    file_records = _inspect_core_directory(
        root,
        target_dir,
        target_os,
        target_arch,
        key_info["sourceInputHash"],
        env=active_env,
    )
    normalized_files = _normalize_file_records(file_records, target_os, target_arch)
    manifest_files = manifest.get("files")
    if not isinstance(manifest_files, dict) or set(manifest_files) != set(normalized_files):
        raise ValueError("core manifest files inventory mismatch")
    for rel, expected in normalized_files.items():
        if manifest_files[rel].get("sha256") != expected["sha256"]:
            raise ValueError(f"core output mutated after build/restore: {rel}")

    execs = set(required_executables(target_os, target_arch))
    member_modes: dict[str, int] = {}
    members: dict[str, dict[str, str]] = {}
    for rel in sorted(normalized_files):
        member_rel = f"target/{profile['cargoProfile']}/{rel}"
        member_modes[member_rel] = 0o755 if rel in execs else 0o644
        members[member_rel] = dict(normalized_files[rel])

    all_reports: list[Path] = []
    if report_path is not None:
        all_reports.append(report_path)
    if report_paths is not None:
        all_reports.extend(report_paths)
    for candidate in all_reports:
        resolved_report = Path(candidate).resolve()
        if resolved_report.is_symlink():
            raise ValueError(f"refusing symlink report path: {candidate}")
        if resolved_report.is_file():
            if not resolved_report.is_relative_to(root):
                raise ValueError(f"report path escapes repository root: {candidate}")
            report_rel = resolved_report.relative_to(root).as_posix()
            member_modes[report_rel] = 0o644
            members[report_rel] = {
                "sha256": file_sha256(resolved_report),
                "mode": "0644",
            }

    archive_sha = _pack_root_members_archive(root, archive_out, member_modes)
    finalized = {
        **manifest,
        "planHash": resolved_plan_hash,
        "ciRunId": resolved_ci_run_id,
        "files": normalized_files,
        "archiveName": archive_out.name,
        "archiveSha256": archive_sha,
        "members": members,
    }
    write_json_atomic(manifest_out, finalized)
    manifest_sha = file_sha256(manifest_out)

    packed_ready = False
    if core_source == "fresh-build" and pack_dir is not None:
        resolved_pack = Path(pack_dir).resolve()
        receipt_src = resolved_pack / RECEIPT_NAME
        archive_src = resolved_pack / ARCHIVE_NAME
        if (
            receipt_src.is_file()
            and not receipt_src.is_symlink()
            and archive_src.is_file()
            and not archive_src.is_symlink()
        ):
            pack_receipt = json.loads(receipt_src.read_text(encoding="utf-8"))
            if pack_receipt.get("targetCacheKey") == key_info["targetCacheKey"] and file_sha256(
                archive_src
            ) == pack_receipt.get("archiveSha256"):
                packed_ready = True
                if sync_cache_dir is not None:
                    resolved_sync = Path(sync_cache_dir).resolve()
                    if resolved_sync != resolved_pack:
                        resolved_sync.mkdir(parents=True, exist_ok=True)
                        for name in (ARCHIVE_NAME, RECEIPT_NAME):
                            src = resolved_pack / name
                            dst = resolved_sync / name
                            tmp_dst = resolved_sync / f".{name}.{os.getpid()}.tmp"
                            shutil.copyfile(src, tmp_dst)
                            os.replace(tmp_dst, dst)

    return {
        "passed": True,
        "coreSource": core_source,
        "cachedFromRevision": finalized["cachedFromRevision"],
        "manifestSha256": manifest_sha,
        "archiveSha256": archive_sha,
        "packedReady": packed_ready,
        "memberCount": len(members),
        "manifest": finalized,
    }


def verify_core_artifact(
    root: Path,
    target_os: str,
    target_arch: str,
    *,
    manifest_path: Path,
    archive_path: Path,
    expected_manifest_sha256: str,
    expected_plan_hash: str | None = None,
    expected_ci_run_id: str | None = None,
    extract: bool = True,
) -> dict[str, Any]:
    """消费者在解包前校验 Core 运行期清单与归档摘要，解包后核验每个成员的摘要与权限。"""
    root = Path(root).resolve()
    manifest_path = Path(manifest_path).resolve()
    archive_path = Path(archive_path).resolve()
    profile = resolved_profile(root, target_os, target_arch)
    target_dir = root / "target" / profile["cargoProfile"]

    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError(f"missing core artifact manifest: {manifest_path}")
    actual_manifest_sha = file_sha256(manifest_path)
    if actual_manifest_sha != expected_manifest_sha256:
        raise ValueError(
            f"core manifest SHA-256 mismatch: expected {expected_manifest_sha256}, got {actual_manifest_sha}"
        )

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict):
        raise ValueError("core artifact manifest must be a JSON object")

    key_info = compute_target_cache_key(root, target_os, target_arch)
    revision = git_head_revision(root)
    if manifest.get("schemaVersion") != SCHEMA_VERSION:
        raise ValueError(
            f"unsupported core manifest schemaVersion: {manifest.get('schemaVersion')!r}"
        )
    if manifest.get("targetOs") != target_os or manifest.get("targetArch") != target_arch:
        raise ValueError("core manifest targetOs/targetArch mismatch")
    if manifest.get("targetTriple") != profile["targetTriple"]:
        raise ValueError("core manifest targetTriple mismatch")
    if manifest.get("targetCacheKey") != key_info["targetCacheKey"]:
        raise ValueError("core manifest targetCacheKey mismatch")
    if manifest.get("sourceInputHash") != key_info["sourceInputHash"]:
        raise ValueError("core manifest sourceInputHash mismatch")
    if manifest.get("sourceRevision") != revision:
        raise ValueError(
            f"core manifest sourceRevision mismatch: expected {revision}, got {manifest.get('sourceRevision')!r}"
        )
    if expected_plan_hash is not None and manifest.get("planHash") != expected_plan_hash:
        raise ValueError(
            f"core manifest planHash mismatch: expected {expected_plan_hash}, got {manifest.get('planHash')!r}"
        )
    if expected_ci_run_id is not None and manifest.get("ciRunId") != expected_ci_run_id:
        raise ValueError(
            f"core manifest ciRunId mismatch: expected {expected_ci_run_id}, got {manifest.get('ciRunId')!r}"
        )
    core_source = manifest.get("coreSource")
    if core_source not in ("cache", "fresh-build"):
        raise ValueError(f"invalid coreSource: {core_source!r}")
    if core_source == "cache" and not manifest.get("cachedFromRevision"):
        raise ValueError("cached core manifest missing cachedFromRevision")
    if core_source == "fresh-build" and manifest.get("cachedFromRevision") is not None:
        raise ValueError("fresh-build core manifest must have cachedFromRevision=null")

    expected_req = set(required_files(target_os, target_arch))
    manifest_files = manifest.get("files")
    if not isinstance(manifest_files, dict) or set(manifest_files) != expected_req:
        raise ValueError("core manifest files do not match required target artifacts")

    members = manifest.get("members")
    if not isinstance(members, dict) or not members:
        raise ValueError("core manifest missing members map")
    prefix = f"target/{profile['cargoProfile']}/"
    for rel in sorted(expected_req):
        member_rel = prefix + rel
        if member_rel not in members:
            raise ValueError(f"core manifest members missing required target file: {member_rel}")
        if members[member_rel] != manifest_files[rel]:
            raise ValueError(f"core manifest member entry diverges from files for {member_rel}")

    for member_rel, meta in members.items():
        _validate_tar_member_name(member_rel)
        if not isinstance(meta, dict):
            raise ValueError(f"invalid member metadata for {member_rel}")
        sha = meta.get("sha256")
        mode = meta.get("mode")
        if not isinstance(sha, str) or not _HEX64_RE.fullmatch(sha):
            raise ValueError(f"invalid member sha256 for {member_rel}")
        if mode not in ("0644", "0755"):
            raise ValueError(f"invalid member mode for {member_rel}: {mode!r}")

    if archive_path.is_symlink() or not archive_path.is_file():
        raise ValueError(f"missing core artifact archive: {archive_path}")
    if manifest.get("archiveName") != archive_path.name:
        raise ValueError(
            f"core archive filename mismatch: expected {manifest.get('archiveName')!r}, got {archive_path.name!r}"
        )
    actual_archive_sha = file_sha256(archive_path)
    if actual_archive_sha != manifest.get("archiveSha256"):
        raise ValueError(
            f"core archive SHA-256 mismatch: expected {manifest.get('archiveSha256')}, got {actual_archive_sha}"
        )

    exec_members = {prefix + rel for rel in required_executables(target_os, target_arch)}
    if extract:
        stage_parent = root / "target/ci"
        stage_parent.mkdir(parents=True, exist_ok=True)
        try:
            with tempfile.TemporaryDirectory(
                prefix=".core-artifact-stage-", dir=stage_parent
            ) as stage_str:
                stage_dir = Path(stage_str)
                _safe_extract_root_members(archive_path, stage_dir, set(members))
                for member_rel, meta in sorted(members.items()):
                    staged_file = stage_dir / member_rel
                    if file_sha256(staged_file) != meta["sha256"]:
                        raise ValueError(f"staged core member SHA-256 mismatch: {member_rel}")
                    actual_mode = _format_mode(stat.S_IMODE(staged_file.stat().st_mode))
                    if actual_mode != meta["mode"]:
                        raise ValueError(
                            f"staged core member mode mismatch for {member_rel}: expected {meta['mode']}, got {actual_mode}"
                        )
                wipe_core_outputs(target_dir)
                for member_rel, meta in sorted(members.items()):
                    dest = (root / member_rel).resolve()
                    if not dest.is_relative_to(root):
                        raise ValueError(f"core member escapes repository root: {member_rel}")
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(stage_dir / member_rel, dest)
                    dest.chmod(int(meta["mode"], 8))
        except Exception:
            wipe_core_outputs(target_dir)
            raise

    for member_rel, meta in sorted(members.items()):
        dest = root / member_rel
        if dest.is_symlink() or not dest.is_file():
            raise ValueError(f"missing extracted core member: {member_rel}")
        if file_sha256(dest) != meta["sha256"]:
            raise ValueError(f"extracted core member SHA-256 mismatch: {member_rel}")
        actual_mode = _format_mode(stat.S_IMODE(dest.stat().st_mode))
        if actual_mode != meta["mode"]:
            raise ValueError(
                f"extracted core member mode mismatch for {member_rel}: expected {meta['mode']}, got {actual_mode}"
            )
        if member_rel in exec_members and not os.access(dest, os.X_OK):
            raise ValueError(f"extracted core executable lacks execute bit: {member_rel}")

    return {
        "passed": True,
        "manifestSha256": actual_manifest_sha,
        "archiveSha256": actual_archive_sha,
        "coreSource": core_source,
        "cachedFromRevision": manifest["cachedFromRevision"],
        "memberCount": len(members),
    }


def _add_target_args(parser: argparse.ArgumentParser, *, required: bool) -> None:
    parser.add_argument(
        "--target-os",
        "--os",
        dest="target_os",
        choices=("Linux", "macOS"),
        required=required,
    )
    parser.add_argument(
        "--target-arch",
        "--arch",
        dest="target_arch",
        choices=("X64", "ARM64"),
        required=required,
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    sub = parser.add_subparsers(dest="command", required=True)

    p_key = sub.add_parser("key", help="Compute canonical target cache key and metadata")
    _add_target_args(p_key, required=False)
    p_key.add_argument("--key-only", action="store_true")
    p_key.add_argument("--github-output", type=Path)

    p_pack = sub.add_parser("pack", help="Verify and pack target/debug into core-prebuilt cache")
    _add_target_args(p_pack, required=True)
    p_pack.add_argument("--out-dir", type=Path, required=True)
    p_pack.add_argument("--manifest-out", type=Path)
    p_pack.add_argument("--plan-hash")
    p_pack.add_argument("--ci-run-id")

    p_verify = sub.add_parser(
        "verify", help="Verify cached archive/receipt and restore into target/debug"
    )
    _add_target_args(p_verify, required=True)
    p_verify.add_argument("--cache-dir", type=Path, required=True)
    p_verify.add_argument("--manifest-out", type=Path)
    p_verify.add_argument("--plan-hash")
    p_verify.add_argument("--ci-run-id")

    p_rob = sub.add_parser(
        "restore-or-build",
        help="Restore verified prebuilt core cache or fall back to canonical make build",
    )
    _add_target_args(p_rob, required=True)
    p_rob.add_argument("--cache-dir", type=Path)
    p_rob.add_argument("--manifest-out", type=Path)
    p_rob.add_argument("--pack-out", type=Path)
    p_rob.add_argument("--plan-hash")
    p_rob.add_argument("--ci-run-id")
    p_rob.add_argument(
        "--verify-only",
        action="store_true",
        help="Verify and restore from --cache-dir strictly; fail closed without falling back to make build",
    )

    p_fin = sub.add_parser(
        "finalize-artifact",
        help="Finalize durable run Core artifact archive and manifest with member digests",
    )
    _add_target_args(p_fin, required=True)
    p_fin.add_argument("--manifest-in", type=Path, required=True)
    p_fin.add_argument("--manifest-out", type=Path, required=True)
    p_fin.add_argument("--archive-out", type=Path, required=True)
    p_fin.add_argument("--report", type=Path, action="append", default=[])
    p_fin.add_argument("--pack-dir", type=Path)
    p_fin.add_argument("--sync-cache-dir", type=Path)
    p_fin.add_argument("--plan-hash")
    p_fin.add_argument("--ci-run-id")
    p_fin.add_argument("--github-output", type=Path)

    p_vart = sub.add_parser(
        "verify-artifact",
        help="Verify durable run Core manifest/archive SHA-256 and extract verified members",
    )
    _add_target_args(p_vart, required=True)
    p_vart.add_argument("--manifest", type=Path, required=True)
    p_vart.add_argument("--archive", type=Path, required=True)
    p_vart.add_argument("--expected-manifest-sha256", required=True)
    p_vart.add_argument("--expected-plan-hash")
    p_vart.add_argument("--expected-ci-run-id")
    p_vart.add_argument("--no-extract", action="store_true")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    root = args.root.resolve()
    try:
        if args.command == "key":
            target_os = args.target_os
            target_arch = args.target_arch
            if target_os is None or target_arch is None:
                default_os, default_arch = default_host_target()
                target_os = target_os or default_os
                target_arch = target_arch or default_arch
            result = compute_target_cache_key(root, target_os, target_arch)
            if args.github_output is not None:
                with args.github_output.open("a", encoding="utf-8") as handle:
                    handle.write(f"cache_key={result['cacheKey']}\n")
                    handle.write(f"target_hash={result['targetHash']}\n")
                    handle.write(f"source_input_hash={result['sourceInputHash']}\n")
            if args.key_only:
                print(result["cacheKey"])
            else:
                print(json.dumps(result, indent=2, ensure_ascii=False))
            return 0
        if args.command == "pack":
            receipt = pack(
                root,
                args.target_os,
                args.target_arch,
                args.out_dir,
                manifest_out=args.manifest_out,
                plan_hash=args.plan_hash,
                ci_run_id=args.ci_run_id,
            )
            print(json.dumps(receipt, indent=2, ensure_ascii=False))
            return 0
        if args.command == "verify":
            result = verify(
                root,
                args.target_os,
                args.target_arch,
                args.cache_dir,
                manifest_out=args.manifest_out,
                plan_hash=args.plan_hash,
                ci_run_id=args.ci_run_id,
            )
            print(json.dumps(result, indent=2, ensure_ascii=False))
            return 0
        if args.command == "finalize-artifact":
            result = finalize_core_artifact(
                root,
                args.target_os,
                args.target_arch,
                manifest_in=args.manifest_in,
                manifest_out=args.manifest_out,
                archive_out=args.archive_out,
                report_paths=args.report,
                pack_dir=args.pack_dir,
                sync_cache_dir=args.sync_cache_dir,
                plan_hash=args.plan_hash,
                ci_run_id=args.ci_run_id,
            )
            if args.github_output is not None:
                with args.github_output.open("a", encoding="utf-8") as handle:
                    handle.write(f"manifest_sha256={result['manifestSha256']}\n")
                    handle.write(f"archive_sha256={result['archiveSha256']}\n")
                    handle.write(f"core_source={result['coreSource']}\n")
                    handle.write(f"packed_ready={str(result['packedReady']).lower()}\n")
            print(json.dumps(result, indent=2, ensure_ascii=False))
            return 0
        if args.command == "verify-artifact":
            result = verify_core_artifact(
                root,
                args.target_os,
                args.target_arch,
                manifest_path=args.manifest,
                archive_path=args.archive,
                expected_manifest_sha256=args.expected_manifest_sha256,
                expected_plan_hash=args.expected_plan_hash,
                expected_ci_run_id=args.expected_ci_run_id,
                extract=not args.no_extract,
            )
            print(json.dumps(result, indent=2, ensure_ascii=False))
            return 0
        result = restore_or_build(
            root,
            args.target_os,
            args.target_arch,
            cache_dir=args.cache_dir,
            manifest_out=args.manifest_out,
            pack_out=args.pack_out,
            plan_hash=args.plan_hash,
            ci_run_id=args.ci_run_id,
            verify_only=args.verify_only,
        )
        print(json.dumps(result, indent=2, ensure_ascii=False))
        return 0
    except (
        OSError,
        ValueError,
        KeyError,
        json.JSONDecodeError,
        subprocess.SubprocessError,
        tarfile.TarError,
    ) as error:
        print(
            json.dumps({"passed": False, "error": str(error)}, ensure_ascii=False), file=sys.stderr
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
