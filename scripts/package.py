#!/usr/bin/env python3
"""Build a relocatable Harness bundle with an integrity manifest."""

import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
from pathlib import Path

UNKNOWN_NOGIT_HASH = "unknown-nogit"
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_CORE_RUNTIME_EXTENSIONS = (".py", ".js", ".md", ".txt", ".json")
_EXACT_SOURCE_INPUTS = frozenset(
    {
        "rust-toolchain.toml",
        "Makefile",
        ".cargo/config",
        ".cargo/config.toml",
        "scripts/install.py",
        "scripts/prepare-runtime-shell.py",
        "scripts/verification.py",
        "scripts/core-cache.py",
    }
)


def is_source_input_path(path: str) -> bool:
    """判断相对仓库根的路径是否属于 Core/CLI/Runtime/Server 编译期输入。

    与 core/server/build.rs 中的 is_source_input_path 保持严格一致。
    """
    if not path:
        return False
    if (
        path.endswith((".rs", "Cargo.toml", "Cargo.lock"))
        or path in _EXACT_SOURCE_INPUTS
        or (path.startswith("schemas/") and path.endswith(".json"))
        or (path.startswith("upstream/schemas/") and path.endswith(".json"))
        or path.startswith(("clients/cli/", "clients/tui/", "clients/client-core/"))
        or path.startswith("clients/gui/packages/workbench/assets/")
    ):
        return True
    if (
        path.startswith(("core/", "runtime/"))
        and not (path == "AGENTS.md" or path.endswith("/AGENTS.md"))
        and path.endswith(_CORE_RUNTIME_EXTENSIONS)
    ):
        return True
    return False


def _gitless_input_hash() -> str:
    candidate = os.environ.get("AREAL_SOURCE_INPUT_HASH", "")
    if _HEX64_RE.fullmatch(candidate):
        return candidate
    return UNKNOWN_NOGIT_HASH


def bundle_info(root):
    # 复用生成协议与 Store 版本常量，不能让包清单独立漂移。
    schema = json.loads((root / "schemas/areal-core-v1.json").read_text())
    versions = re.findall(
        r"^pub\(crate\) const STATE_VERSION: u32 = (\d+);$",
        (root / "core/engine/src/store.rs").read_text(),
        re.MULTILINE,
    )
    if len(versions) != 1 or not isinstance(schema.get("apiVersion"), str):
        raise ValueError("Core package metadata source is missing or ambiguous")
    return {"apiVersion": schema["apiVersion"], "stateVersion": int(versions[0])}


def source_input_paths(root):
    root = Path(root)
    raw = subprocess.check_output(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
        cwd=root,
        text=True,
    )
    paths = [path for path in raw.split("\0") if path]
    return sorted(
        {path for path in paths if is_source_input_path(path) and (root / path).is_file()}
    )


def source_input_hash(root):
    root = Path(root)
    try:
        selected = source_input_paths(root)
    except (subprocess.CalledProcessError, FileNotFoundError):
        return _gitless_input_hash()
    value = hashlib.sha256()
    for path in selected:
        value.update(path.encode())
        value.update(b"\0")
        value.update((root / path).read_bytes())
        value.update(b"\0")
    return value.hexdigest()


def validate_build_info(info, revision, fingerprint, metadata, reuse_core=False):
    if (
        not isinstance(info, dict)
        or fingerprint == UNKNOWN_NOGIT_HASH
        or info.get("inputHash") == UNKNOWN_NOGIT_HASH
        or (not reuse_core and info.get("sourceRevision") != revision)
        or info.get("inputHash") != fingerprint
        or any(info.get(key) != value for key, value in metadata.items())
    ):
        raise ValueError(
            "input Core binary does not match checkout inputs; rebuild before packaging"
        )
    if info.get("workingTree") not in ("true", "false"):
        raise ValueError("input Core build identity is unknown")
    return info


def private_shell_info(root, source):
    directory = source / "shells"
    info = json.loads((directory / "build.json").read_text())
    lock = root / "runtime/host-tools/bash.lock.json"
    expected = {
        "lockSha256": hashlib.sha256(lock.read_bytes()).hexdigest(),
        "builderSha256": hashlib.sha256(
            (root / "scripts/prepare-runtime-shell.py").read_bytes()
        ).hexdigest(),
        "version": json.loads(lock.read_text())["version"],
        "minimumMacOSVersion": json.loads(lock.read_text())["minimumMacOSVersion"],
        "license": "GPL-3.0-or-later",
    }
    if any(info.get(key) != value for key, value in expected.items()):
        raise ValueError("private shell build inputs changed; run make build/release first")
    for name, key in [
        ("bash", "binarySha256"),
        ("sh", "binarySha256"),
        ("corresponding-source.tar.gz", "sourceSha256"),
    ]:
        if hashlib.sha256((directory / name).read_bytes()).hexdigest() != info.get(key):
            raise ValueError(f"private shell artifact checksum mismatch: {name}")
    if not (directory / "COPYING").is_file():
        raise ValueError("private shell license is missing")
    return info


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--profile", choices=("debug", "release", "release-local"), default="release"
    )
    parser.add_argument("--output", type=Path)
    parser.add_argument("--check-inputs", action="store_true")
    parser.add_argument("--reuse-core", action="store_true")
    parser.add_argument(
        "--unsigned-local",
        action="store_true",
        help="preserve input bytes without creating signatures; local validation only",
    )
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    if not args.check_inputs and not args.output:
        parser.error("--output is required")
    destination = args.output.resolve() if args.output else None
    metadata = bundle_info(root)
    if destination and destination.exists():
        parser.error("output must not exist")
    targets = {("Darwin", "arm64"): "darwin/arm64", ("Linux", "x86_64"): "linux/x86_64"}
    target_platform = targets.get((platform.system(), platform.machine()))
    if target_platform is None:
        parser.error("package targets are macOS arm64 and Linux x86_64")
    names = ["areal", "areal-runtime", "areal-runtime-fs"]
    if platform.system() == "Linux":
        names.append("areal-runtime-reaper")
    source = root / "target" / args.profile
    for name in names:
        if not (source / name).is_file():
            parser.error(f"missing {name}; build the selected Cargo profile first")
    shell = private_shell_info(root, source) if platform.system() == "Darwin" else None
    if shell:
        names.extend(["shells/bash", "shells/sh"])
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
    identity = validate_build_info(
        json.loads(subprocess.check_output([str(source / "areal"), "build-info"], text=True)),
        revision,
        source_input_hash(root),
        metadata,
        reuse_core=args.reuse_core,
    )
    if args.reuse_core:
        # 复用原构建回执验证全部二进制，保留原提交身份，不把旧构建标成新提交。
        from verification import check_files, RECEIPT

        receipt = json.loads((source / RECEIPT).read_text())
        if receipt["inputHash"] != identity["inputHash"]:
            raise ValueError("Core receipt inputs differ from binary")
        check_files(source, receipt)
    if args.check_inputs:
        print(json.dumps(identity))
        return
    files = {}
    (destination / "bin").mkdir(parents=True)
    shutil.copy2(root / "LICENSE", destination / "LICENSE")
    files["LICENSE"] = hashlib.sha256((destination / "LICENSE").read_bytes()).hexdigest()
    for name in names:
        relative = Path("bin" if name == "areal" else "libexec/areal") / name
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source / name, target)
        if platform.system() == "Darwin" and not args.unsigned_local:
            # 保留构建产物的有效签名和字节，不能隐式改变已验收二进制的代码身份。
            # 缺失或损坏的签名必须由构建流程修复，打包阶段不能掩盖它们。
            subprocess.run(
                ["/usr/bin/codesign", "--verify", "--strict", str(target)],
                check=True,
                capture_output=True,
            )
        files[str(relative)] = hashlib.sha256(target.read_bytes()).hexdigest()
        if (
            args.unsigned_local
            and files[str(relative)] != hashlib.sha256((source / name).read_bytes()).hexdigest()
        ):
            raise ValueError(f"unsigned local copy changed input bytes: {name}")
    version = subprocess.check_output([str(source / "areal"), "--version"], text=True).strip()
    if shell:
        for name in ["COPYING", "corresponding-source.tar.gz", "build.json"]:
            relative = Path("libexec/areal/shells") / name
            target = destination / relative
            shutil.copy2(source / "shells" / name, target)
            files[str(relative)] = hashlib.sha256(target.read_bytes()).hexdigest()
    manifest = {
        "manifestVersion": 2,
        "productVersion": version,
        "sourceRevision": identity["sourceRevision"],
        "workingTree": identity["workingTree"] == "true",
        "coreBuild": identity,
        "profile": args.profile,
        **metadata,
        "platform": target_platform,
        "files": files,
        "thirdPartyComponents": [
            {
                "name": "Bash",
                "version": shell["version"],
                "license": shell["license"],
                "licenseFile": "libexec/areal/shells/COPYING",
                "correspondingSource": "libexec/areal/shells/corresponding-source.tar.gz",
            }
        ]
        if shell
        else [],
        "prerequisites": [
            *(
                [
                    {"path": "/usr/bin/sandbox-exec"},
                    {
                        "path": "/usr/bin/python3",
                        "requiredFor": "macOS Runtime and trusted helper launch; executable interpreter required",
                    },
                ]
                if platform.system() == "Darwin"
                else [
                    {"glibc": ">=2.35", "verifiedVersion": platform.libc_ver()[1]},
                    {
                        "path": "/usr/bin/bwrap",
                        "requiredFor": "restricted scopes; usable user namespaces required",
                    },
                ]
            ),
        ],
        "optionalRuntimes": "Node/Python for configured tool hosts; explicitly supplied by deployment",
        "signing": "no new signatures; input signatures preserved; local validation only"
        if args.unsigned_local
        else "input signatures preserved and verified; distribution signing and notarization handled separately"
        if platform.system() == "Darwin"
        else "unsigned; verify release SHA256SUMS",
    }
    (destination / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(json.dumps({"bundle": str(destination), "manifest": "manifest.json"}))


if __name__ == "__main__":
    main()
