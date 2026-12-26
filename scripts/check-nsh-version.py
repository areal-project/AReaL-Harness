#!/usr/bin/env python3
"""核对全仓 NSH 固定版本与校验和是否与唯一真源（.github/workflows/nsh.yml）一致。

防止 NSH CLI、验证脚本、补丁文件及独立 Cargo.toml / Cargo.lock 发生版本漂移或双份 nsh-core。

    python3 scripts/check-nsh-version.py
"""

from pathlib import Path
import re
import sys

try:
    import tomllib
except ModuleNotFoundError:
    # Ubuntu 22.04 发布环境使用 Python 3.10，缺省不含标准库 tomllib。
    tomllib = None

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_REL = ".github/workflows/nsh.yml"
SEMVER_RE = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

# 非上游 longbridge/nsh 工作区成员（外部 nshm 或本仓验证包），不跟随 NSH CLI 版本号。
NON_UPSTREAM_NSH_CRATES = frozenset(
    {
        "nsh-host-verification",
        "nsh-icon",
        "nsh-icon-lucide",
        "nsh-longbridge",
        "nsh-ui",
    }
)


def _read_text(root: Path, rel: str, errors: list[str]) -> str | None:
    path = root / rel
    if not path.is_file():
        errors.append(f"{rel}: missing required NSH version file")
        return None
    return path.read_text(encoding="utf-8")


def _parse_workflow_pin(text: str) -> tuple[str | None, str | None]:
    ver_match = re.search(
        r"""(?m)^\s*NSH_VERSION:\s*['"]?([0-9]+\.[0-9]+\.[0-9]+)['"]?\s*$""", text
    )
    sha_match = re.search(r"""(?m)^\s*NSH_SHA256:\s*['"]?([0-9a-fA-F]{64})['"]?\s*$""", text)
    return (
        ver_match.group(1) if ver_match else None,
        sha_match.group(1).lower() if sha_match else None,
    )


def _parse_lock_packages(text: str) -> list[tuple[str, str]]:
    if tomllib is not None:
        data = tomllib.loads(text)
        return [(pkg["name"], pkg["version"]) for pkg in data.get("package", [])]
    packages: list[tuple[str, str]] = []
    for block in re.split(r"(?m)^\[\[package\]\]\s*$", text)[1:]:
        name_match = re.search(r'(?m)^name\s*=\s*"([^"]+)"', block)
        ver_match = re.search(r'(?m)^version\s*=\s*"([^"]+)"', block)
        if name_match and ver_match:
            packages.append((name_match.group(1), ver_match.group(1)))
    return packages


def _check_cargo_toml(
    root: Path,
    rel: str,
    required_crates: tuple[str, ...],
    expected_version: str,
    errors: list[str],
    *,
    check_longbridge_patch: bool = False,
) -> None:
    text = _read_text(root, rel, errors)
    if text is None:
        return
    for crate in required_crates:
        # 同时兼容 `crate = "=X.Y.Z"` 与 `crate = { version = "=X.Y.Z", ... }`。
        pattern = re.compile(
            rf'(?m)^\s*{re.escape(crate)}\s*=\s*(?:"=([^"]+)"|\{{[^}}]*\bversion\s*=\s*"=([^"]+)")'
        )
        matches = [m.group(1) or m.group(2) for m in pattern.finditer(text)]
        if not matches:
            errors.append(f'{rel}: missing exact pin `{crate} = "={expected_version}"`')
            continue
        for found in matches:
            if found != expected_version:
                errors.append(f"{rel}: {crate} is `={found}` (expected `={expected_version}`)")
    if check_longbridge_patch:
        for found in re.findall(r"nsh-longbridge-[0-9a-f]+-([0-9]+\.[0-9]+\.[0-9]+)", text):
            if found != expected_version:
                errors.append(
                    f"{rel}: retargeted nsh-longbridge path uses `{found}` (expected `{expected_version}`)"
                )


def _check_cargo_lock(
    root: Path,
    rel: str,
    required_crates: tuple[str, ...],
    expected_version: str,
    errors: list[str],
) -> None:
    text = _read_text(root, rel, errors)
    if text is None:
        return
    packages = _parse_lock_packages(text)
    upstream_versions: dict[str, list[str]] = {}
    for name, version in packages:
        if not name.startswith("nsh-") or name in NON_UPSTREAM_NSH_CRATES:
            continue
        upstream_versions.setdefault(name, []).append(version)

    for crate in required_crates:
        versions = upstream_versions.get(crate, [])
        if not versions:
            errors.append(
                f"{rel}: missing required crate `{crate}` (expected `{expected_version}`)"
            )
        elif len(versions) > 1:
            errors.append(
                f"{rel}: duplicate `{crate}` versions {versions} (expected single `{expected_version}`)"
            )

    for crate, versions in sorted(upstream_versions.items()):
        if len(versions) > 1:
            if crate not in required_crates:
                errors.append(
                    f"{rel}: duplicate upstream crate `{crate}` versions {versions} (expected single `{expected_version}`)"
                )
        for found in versions:
            if found != expected_version:
                errors.append(f"{rel}: `{crate}` is `{found}` (expected `{expected_version}`)")


def check_nsh_versions(root: Path = ROOT) -> list[str]:
    """返回所有 NSH 版本/校验和不一致错误；空列表表示全部一致。"""
    errors: list[str] = []

    workflow_text = _read_text(root, WORKFLOW_REL, errors)
    if workflow_text is None:
        return errors
    version, sha256 = _parse_workflow_pin(workflow_text)
    if not version or not SEMVER_RE.fullmatch(version):
        errors.append(f"{WORKFLOW_REL}: missing or invalid NSH_VERSION")
    if not sha256 or not SHA256_RE.fullmatch(sha256):
        errors.append(f"{WORKFLOW_REL}: missing or invalid 64-hex NSH_SHA256")
    if errors or version is None or sha256 is None:
        return errors

    # 1. 其他 workflow 若声明了 NSH_VERSION / NSH_SHA256，必须与主 workflow 一致。
    workflows_dir = root / ".github/workflows"
    if workflows_dir.is_dir():
        for wf in sorted(workflows_dir.glob("*.y*ml")):
            rel = wf.relative_to(root).as_posix()
            if rel == WORKFLOW_REL:
                continue
            wf_text = wf.read_text(encoding="utf-8")
            other_ver, other_sha = _parse_workflow_pin(wf_text)
            if other_ver is not None and other_ver != version:
                errors.append(f"{rel}: NSH_VERSION is `{other_ver}` (expected `{version}`)")
            if other_sha is not None and other_sha != sha256:
                errors.append(f"{rel}: NSH_SHA256 is `{other_sha}` (expected `{sha256}`)")

    # 2. scripts/check-nsh-macos.sh
    check_macos_rel = "scripts/check-nsh-macos.sh"
    check_macos_text = _read_text(root, check_macos_rel, errors)
    if check_macos_text is not None:
        if sha256 not in check_macos_text:
            errors.append(f"{check_macos_rel}: missing NSH_SHA256 `{sha256}`")
        cli_versions = re.findall(r"nsh ([0-9]+\.[0-9]+\.[0-9]+) \(", check_macos_text)
        if not cli_versions:
            errors.append(f"{check_macos_rel}: missing `nsh {version} (` version assertion")
        for found in cli_versions:
            if found != version:
                errors.append(
                    f"{check_macos_rel}: asserts `nsh {found} (` (expected `nsh {version} (`)"
                )

    # 3. clients/nsh/scripts/smoke.sh
    smoke_rel = "clients/nsh/scripts/smoke.sh"
    smoke_text = _read_text(root, smoke_rel, errors)
    if smoke_text is not None:
        smoke_versions = re.findall(r"\bnsh ([0-9]+\.[0-9]+\.[0-9]+)\b", smoke_text)
        if not smoke_versions:
            errors.append(f"{smoke_rel}: missing `nsh {version}` version assertion")
        for found in smoke_versions:
            if found != version:
                errors.append(f"{smoke_rel}: references `nsh {found}` (expected `nsh {version}`)")

    # 4. clients/nsh/scripts/nsh.sh 及对应平台补丁文件
    nsh_sh_rel = "clients/nsh/scripts/nsh.sh"
    nsh_sh_text = _read_text(root, nsh_sh_rel, errors)
    if nsh_sh_text is not None:
        crate_vers = re.findall(r"nsh-platform-macos-([0-9]+\.[0-9]+\.[0-9]+)", nsh_sh_text)
        if not crate_vers:
            errors.append(f"{nsh_sh_rel}: missing `nsh-platform-macos-{version}` declaration")
        for found in crate_vers:
            if found != version:
                errors.append(
                    f"{nsh_sh_rel}: uses `nsh-platform-macos-{found}` (expected `{version}`)"
                )

        unpack_vers = re.findall(
            r"unpack_crate\s+nsh-platform-macos\s+([0-9]+\.[0-9]+\.[0-9]+)\b", nsh_sh_text
        )
        if not unpack_vers:
            errors.append(f"{nsh_sh_rel}: missing `unpack_crate nsh-platform-macos {version}`")
        for found in unpack_vers:
            if found != version:
                errors.append(
                    f"{nsh_sh_rel}: unpacks `nsh-platform-macos {found}` (expected `{version}`)"
                )

        graph_vers = re.findall(
            r'cores\s*!=\s*\[\("([0-9]+\.[0-9]+\.[0-9]+)"',
            nsh_sh_text,
        )
        if not graph_vers:
            errors.append(f"{nsh_sh_rel}: missing verify-graph `nsh-core` version `{version}`")
        for found in graph_vers:
            if found != version:
                errors.append(
                    f"{nsh_sh_rel}: verify-graph expects `{found}` (expected `{version}`)"
                )

        lb_vers = re.findall(r'python3\s+-\s+"\$PWD"\s+"([0-9]+\.[0-9]+\.[0-9]+)"', nsh_sh_text)
        for found in lb_vers:
            if found != version:
                errors.append(
                    f"{nsh_sh_rel}: prepare-longbridge uses `{found}` (expected `{version}`)"
                )

    patches_dir = root / "clients/nsh/patches"
    expected_patch = f"nsh-platform-macos-{version}.patch"
    if not (patches_dir / expected_patch).is_file():
        errors.append(f"clients/nsh/patches/{expected_patch}: missing matching platform patch")
    if patches_dir.is_dir():
        for patch_file in sorted(patches_dir.glob("nsh-platform-macos-*.patch")):
            if patch_file.name != expected_patch:
                errors.append(
                    f"clients/nsh/patches/{patch_file.name}: stale platform patch (expected only `{expected_patch}`)"
                )

    # 5. clients/nsh/ext/areal-nsh-native/Cargo.toml & Cargo.lock
    _check_cargo_toml(
        root,
        "clients/nsh/ext/areal-nsh-native/Cargo.toml",
        ("nsh-core", "nsh-base"),
        version,
        errors,
    )
    _check_cargo_lock(
        root,
        "clients/nsh/ext/areal-nsh-native/Cargo.lock",
        ("nsh-core", "nsh-base"),
        version,
        errors,
    )

    # 6. clients/nsh/verification/Cargo.toml & Cargo.lock
    _check_cargo_toml(
        root,
        "clients/nsh/verification/Cargo.toml",
        ("nsh-base", "nsh-engine", "nsh-testing", "nsh-core"),
        version,
        errors,
        check_longbridge_patch=True,
    )
    _check_cargo_lock(
        root,
        "clients/nsh/verification/Cargo.lock",
        ("nsh-base", "nsh-engine", "nsh-testing", "nsh-core"),
        version,
        errors,
    )

    # 7. clients/nsh/verification/verify.sh
    verify_sh_rel = "clients/nsh/verification/verify.sh"
    verify_sh_text = _read_text(root, verify_sh_rel, errors)
    if verify_sh_text is not None:
        verify_vers = re.findall(r'cores\s*!=\s*\[\("([0-9]+\.[0-9]+\.[0-9]+)"', verify_sh_text)
        if not verify_vers:
            errors.append(f"{verify_sh_rel}: missing `nsh-core` version check `{version}`")
        for found in verify_vers:
            if found != version:
                errors.append(
                    f"{verify_sh_rel}: checks `nsh-core` `{found}` (expected `{version}`)"
                )
        for found in re.findall(r"nsh-longbridge-[^-\s]+-([0-9]+\.[0-9]+\.[0-9]+)", verify_sh_text):
            if found != version:
                errors.append(
                    f"{verify_sh_rel}: retargeted nsh-longbridge check uses `{found}` (expected `{version}`)"
                )

    # 8. clients/nsh/verification/cold-start.py
    cold_rel = "clients/nsh/verification/cold-start.py"
    cold_text = _read_text(root, cold_rel, errors)
    if cold_text is not None:
        cold_vers = re.findall(r'description\["nsh"\]\s*!=\s*"([0-9]+\.[0-9]+\.[0-9]+)"', cold_text)
        if not cold_vers:
            errors.append(f'{cold_rel}: missing `description["nsh"] != "{version}"` assertion')
        for found in cold_vers:
            if found != version:
                errors.append(
                    f'{cold_rel}: asserts `description["nsh"]` `{found}` (expected `{version}`)'
                )

    return errors


def main() -> int:
    errors = check_nsh_versions(ROOT)
    if errors:
        print("NSH version consistency check failed:", file=sys.stderr)
        for item in errors:
            print(f"  - {item}", file=sys.stderr)
        return 1
    workflow_text = (ROOT / WORKFLOW_REL).read_text(encoding="utf-8")
    version, sha256 = _parse_workflow_pin(workflow_text)
    print(f"NSH version consistency OK: {version} ({sha256[:12]}...)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
