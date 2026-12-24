#!/usr/bin/env python3
"""把 CLI/TUI/Host 与 GUI 设为同一版本号（X.Y.Z 或 X.Y.Z-beta.N），不允许回退。"""

import argparse
import json
import re
from pathlib import Path

try:
    import tomllib
except ModuleNotFoundError:
    # Ubuntu 22.04 发布环境使用 Python 3.10，缺省不含标准库 tomllib。
    tomllib = None

ROOT = Path(__file__).resolve().parents[1]
PATTERN = re.compile(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.([1-9]\d*))?")
GUI_PACKAGES = ("clients/gui/package.json", "clients/gui/app/package.json")
CARGO_LOCKS = (
    "Cargo.lock",
    "clients/nsh/ext/areal-nsh-native/Cargo.lock",
    "clients/nsh/verification/Cargo.lock",
)


def order(version):
    match = PATTERN.fullmatch(version)
    if not match:
        raise ValueError(f"version must be X.Y.Z or X.Y.Z-beta.N: {version}")
    major, minor, patch, beta = match.groups()
    return (int(major), int(minor), int(patch), beta is None, int(beta or 0))


def current(root):
    cargo = (root / "Cargo.toml").read_text()
    cli = re.search(r'(?ms)^\[workspace\.package\].*?^version = "([^"]+)"', cargo)[1]
    gui = [json.loads((root / path).read_text())["version"] for path in GUI_PACKAGES]
    return cli, gui


def _local_lock_packages(lock):
    text = lock.read_text()
    if tomllib is not None:
        data = tomllib.loads(text)
        return [
            (pkg["name"], pkg["version"]) for pkg in data.get("package", []) if "source" not in pkg
        ]
    packages = []
    for block in re.split(r"(?m)^\[\[package\]\]\s*$", text)[1:]:
        if re.search(r'(?m)^source\s*=\s*"', block):
            continue
        name_match = re.search(r'(?m)^name\s*=\s*"([^"]+)"', block)
        version_match = re.search(r'(?m)^version\s*=\s*"([^"]+)"', block)
        if name_match and version_match:
            packages.append((name_match.group(1), version_match.group(1)))
    return packages


def _workspace_members(root):
    lock = root / "Cargo.lock"
    if not lock.exists():
        return set()
    return {name for name, _ in _local_lock_packages(lock)}


def check_versions(root):
    cli, gui = current(root)
    mismatches = []
    for path, version in zip(GUI_PACKAGES, gui):
        if version != cli:
            mismatches.append(f"{path}: {version} (expected {cli})")
    members = _workspace_members(root)
    for rel in CARGO_LOCKS:
        lock = root / rel
        if not lock.exists():
            continue
        for name, version in _local_lock_packages(lock):
            if (rel == "Cargo.lock" or name in members) and version != cli:
                mismatches.append(f"{rel}: {name} is {version} (expected {cli})")
    return mismatches


def set_version(root, version):
    cli, gui = current(root)
    for previous in [cli, *gui]:
        if PATTERN.fullmatch(previous) and order(version) < order(previous):
            raise ValueError(f"refusing to move version {previous} back to {version}")
    order(version)
    cargo = root / "Cargo.toml"
    text = cargo.read_text()
    cargo.write_text(
        re.sub(
            r'(?ms)(^\[workspace\.package\].*?^version = ")[^"]+(")',
            rf"\g<1>{version}\g<2>",
            text,
            count=1,
        )
    )
    members = _workspace_members(root)
    for rel in CARGO_LOCKS:
        lock = root / rel
        if not lock.exists():
            continue
        # 工作区成员在 Cargo.lock 里没有 source 行；同步根锁文件及独立子工作区锁文件中的根工作区路径依赖。
        blocks = lock.read_text().split("\n\n")
        for index, block in enumerate(blocks):
            if not block.startswith("[[package]]") or "\nsource = " in block:
                continue
            name_match = re.search(r'(?m)^name = "([^"]+)"$', block)
            if name_match and name_match.group(1) in members:
                blocks[index] = re.sub(
                    r'(?m)^version = "[^"]+"$',
                    f'version = "{version}"',
                    block,
                    count=1,
                )
        lock.write_text("\n\n".join(blocks))
    for path in GUI_PACKAGES:
        file = root / path
        text = file.read_text()
        file.write_text(re.sub(r'("version":\s*")[^"]+(")', rf"\g<1>{version}\g<2>", text, count=1))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", nargs="?")
    parser.add_argument(
        "--check",
        action="store_true",
        help="require CLI, GUI and workspace Cargo.lock versions to match",
    )
    args = parser.parse_args()
    if args.version:
        set_version(ROOT, args.version)
    cli, gui = current(ROOT)
    print(json.dumps({"cli": cli, "gui": gui}))
    if args.check:
        mismatches = check_versions(ROOT)
        if mismatches:
            details = "\n".join(mismatches)
            raise SystemExit(f"version mismatch; run scripts/set-version.py X.Y.Z\n{details}")


if __name__ == "__main__":
    main()
