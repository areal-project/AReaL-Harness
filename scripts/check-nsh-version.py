#!/usr/bin/env python3
"""核对全仓 NSH 固定版本与校验和是否与唯一真源（.github/workflows/nsh.yml）一致。

防止 NSH CLI、验证脚本、补丁文件、nsh.lock、nsh-cargo 及独立 Cargo.toml / Cargo.lock
发生版本漂移、双份 nsh-* 依赖或静默漏检。

    python3 scripts/check-nsh-version.py
"""

import ast
import io
import json
from pathlib import Path
import re
import sys
import tokenize

try:
    import tomllib
except ModuleNotFoundError:
    # Ubuntu 22.04 发布环境使用 Python 3.10，缺省不含标准库 tomllib。
    tomllib = None

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_REL = ".github/workflows/nsh.yml"
SEMVER_RE = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
GIT_REV_RE = re.compile(r"^[0-9a-f]{40}$")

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


class NshLockPins:
    def __init__(
        self,
        icon_versions: dict[str, str],
        longbridge_github: str | None = None,
        longbridge_rev: str | None = None,
        longbridge_version: str | None = None,
    ) -> None:
        self.icon_versions = icon_versions
        self.longbridge_github = longbridge_github
        self.longbridge_rev = longbridge_rev
        self.longbridge_version = longbridge_version


def _read_text(root: Path, rel: str, errors: list[str]) -> str | None:
    path = root / rel
    if not path.is_file():
        errors.append(f"{rel}: missing required NSH version file")
        return None
    return path.read_text(encoding="utf-8")


def _strip_hash_comment(line: str, *, require_space: bool = True) -> str:
    """移除单行中引号外的 `# ...` 注释，避免注释内容伪造或干扰有效声明。"""
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and not in_single:
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if not require_space or idx == 0 or line[idx - 1].isspace():
                return line[:idx]
    return line


def _active_lines(text: str, *, require_space: bool = True) -> str:
    return "\n".join(
        _strip_hash_comment(line, require_space=require_space) for line in text.splitlines()
    )


def _strip_python_comments(text: str, rel: str, errors: list[str]) -> str | None:
    """用 Python tokenizer 移除注释，保留字符串字面量与换行位置。"""
    lines = text.splitlines(keepends=True)
    masked = [list(line) for line in lines]
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(text).readline))
    except (tokenize.TokenError, IndentationError) as exc:
        errors.append(f"{rel}: failed to parse Python syntax: {exc}")
        return None
    for tok in tokens:
        if tok.type != tokenize.COMMENT:
            continue
        row, start_col = tok.start
        _, end_col = tok.end
        if 1 <= row <= len(masked):
            line_chars = masked[row - 1]
            for col in range(start_col, min(end_col, len(line_chars))):
                line_chars[col] = " "
    return "".join("".join(row) for row in masked)


def _parse_yaml_scalar(rhs: str) -> str:
    val = rhs.strip()
    if val.startswith("'"):
        m = re.match(r"^'((?:[^']|'')*)'$", val)
        return m.group(1).replace("''", "'") if m else val
    if val.startswith('"'):
        m = re.match(r'^"((?:[^"\\]|\\.)*)"$', val)
        return m.group(1) if m else val
    return val


def _read_yaml_flow_token(text: str, pos: int, stop_chars: str) -> tuple[str, int]:
    """读取 YAML flow 映射中的键或标量值；遇到未闭合引号等异常原样返回以 fail-closed。"""
    n = len(text)
    while pos < n and text[pos] in " \t\r\n":
        pos += 1
    if pos >= n:
        return "", pos
    ch = text[pos]
    if ch == "'":
        end = pos + 1
        chars: list[str] = []
        while end < n:
            if text[end] == "'":
                if end + 1 < n and text[end + 1] == "'":
                    chars.append("'")
                    end += 2
                    continue
                return "".join(chars), end + 1
            chars.append(text[end])
            end += 1
        return text[pos:], n
    if ch == '"':
        end = pos + 1
        chars = []
        while end < n:
            if text[end] == "\\" and end + 1 < n:
                chars.append(text[end : end + 2])
                end += 2
                continue
            if text[end] == '"':
                return "".join(chars), end + 1
            chars.append(text[end])
            end += 1
        return text[pos:], n

    start = pos
    expr_depth = 0
    while pos < n:
        if text[pos : pos + 3] == "${{":
            expr_depth += 1
            pos += 3
            continue
        if expr_depth > 0 and text[pos : pos + 2] == "}}":
            expr_depth -= 1
            pos += 2
            continue
        if expr_depth == 0 and text[pos] in stop_chars:
            break
        pos += 1
    return text[start:pos].strip(), pos


def _scan_yaml_flow_mapping(text: str, pos: int, versions: list[str], sha256s: list[str]) -> int:
    """递归扫描 `{ ... }` YAML flow 映射，提取所有 NSH_VERSION / NSH_SHA256 赋值。"""
    n = len(text)
    assert text[pos] == "{"
    pos += 1
    while pos < n:
        while pos < n and text[pos] in " \t\r\n,":
            pos += 1
        if pos >= n:
            return n
        if text[pos] == "}":
            return pos + 1
        key, pos = _read_yaml_flow_token(text, pos, ":,}\r\n")
        while pos < n and text[pos] in " \t\r\n":
            pos += 1
        if pos >= n:
            return n
        if text[pos] != ":":
            if text[pos] == "}":
                return pos + 1
            pos += 1
            continue
        pos += 1
        while pos < n and text[pos] in " \t\r\n":
            pos += 1
        if pos < n and text[pos] == "{":
            if key in ("NSH_VERSION", "NSH_SHA256"):
                # 映射值无法作为版本/校验和标量，fail-closed 记录原片段。
                if key == "NSH_VERSION":
                    versions.append("{...}")
                else:
                    sha256s.append("{...}")
            pos = _scan_yaml_flow_mapping(text, pos, versions, sha256s)
            continue
        if pos < n and text[pos] == "[":
            if key in ("NSH_VERSION", "NSH_SHA256"):
                if key == "NSH_VERSION":
                    versions.append("[...]")
                else:
                    sha256s.append("[...]")
            pos = _scan_yaml_flow_sequence(text, pos, versions, sha256s)
            continue
        value, pos = _read_yaml_flow_token(text, pos, ",}\r\n")
        # 若引号后在同一项里还紧跟非法尾随字符，保留整段以 fail-closed。
        trail_start = pos
        while pos < n and text[pos] not in ",}\r\n":
            pos += 1
        trailing = text[trail_start:pos].strip()
        if trailing:
            value = f"{value} {trailing}".strip()
        if key == "NSH_VERSION":
            versions.append(value)
        elif key == "NSH_SHA256":
            sha256s.append(value)
    return pos


def _scan_yaml_flow_sequence(text: str, pos: int, versions: list[str], sha256s: list[str]) -> int:
    n = len(text)
    assert text[pos] == "["
    pos += 1
    in_single = False
    in_double = False
    while pos < n:
        ch = text[pos]
        if in_single:
            if ch == "'":
                if pos + 1 < n and text[pos + 1] == "'":
                    pos += 2
                    continue
                in_single = False
            pos += 1
            continue
        if in_double:
            if ch == "\\" and pos + 1 < n:
                pos += 2
                continue
            if ch == '"':
                in_double = False
            pos += 1
            continue
        if text[pos : pos + 3] == "${{":
            end_expr = text.find("}}", pos + 3)
            pos = end_expr + 2 if end_expr != -1 else n
            continue
        if ch == "'":
            in_single = True
            pos += 1
        elif ch == '"':
            in_double = True
            pos += 1
        elif ch == "{":
            pos = _scan_yaml_flow_mapping(text, pos, versions, sha256s)
        elif ch == "[":
            pos = _scan_yaml_flow_sequence(text, pos, versions, sha256s)
        elif ch == "]":
            return pos + 1
        else:
            pos += 1
    return pos


def _strip_yaml_comment(line: str) -> str:
    """移除单行 YAML 中引号外的 `# ...` 注释，避免普通标量中的撇号（如 NSH's）误开引号。"""
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and in_double:
            escaped = True
            continue
        if in_single:
            if ch == "'":
                in_single = False
            continue
        if in_double:
            if ch == '"':
                in_double = False
            continue
        if ch == "'" and (idx == 0 or line[idx - 1] in " \t:,[{?-"):
            in_single = True
        elif ch == '"' and (idx == 0 or line[idx - 1] in " \t:,[{?-"):
            in_double = True
        elif ch == "#" and (idx == 0 or line[idx - 1].isspace()):
            return line[:idx]
    return line


def _parse_workflow_pins(text: str) -> tuple[list[str], list[str]]:
    """提取 workflow YAML 中所有块级、引号键及 flow 映射里的 NSH_VERSION / NSH_SHA256。"""
    cleaned_lines = [_strip_yaml_comment(line) for line in text.splitlines()]
    versions: list[str] = []
    sha256s: list[str] = []

    # 1) 块级映射声明（兼容裸键与单/双引号键，以及 `- KEY: val` 列表项）。
    block_key_re = re.compile(
        r"""^\s*(?:-\s+)?(?:(['"])(NSH_VERSION|NSH_SHA256)\1|(NSH_VERSION|NSH_SHA256))\s*:(.*)$"""
    )
    for line in cleaned_lines:
        m = block_key_re.match(line)
        if not m:
            continue
        key = m.group(2) or m.group(3)
        value = _parse_yaml_scalar(m.group(4))
        if key == "NSH_VERSION":
            versions.append(value)
        else:
            sha256s.append(value)

    # 2) 按行边界定位 YAML flow 集合起点（如 `env: { NSH_VERSION: '0.10.0' }`、`- { ... }`
    #    或缩进续行 `{ ... }`），避免上行普通标量中的撇号（如 `Verify NSH's archive`）吞掉后续 flow 映射。
    flow_start_re = re.compile(
        r"""^\s*(?:-\s+)*(?:(?:(?:'(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^:\r\n{}[\]'"]+)\s*:\s*))?([{\[])"""
    )
    cleaned_text = "\n".join(cleaned_lines)
    line_offsets: list[int] = []
    offset = 0
    for line in cleaned_lines:
        line_offsets.append(offset)
        offset += len(line) + 1

    pos = 0
    line_idx = 0
    num_lines = len(cleaned_lines)
    while line_idx < num_lines:
        line_start = line_offsets[line_idx]
        line = cleaned_lines[line_idx]
        if line_start + len(line) < pos:
            line_idx += 1
            continue
        if pos <= line_start:
            m = flow_start_re.match(line)
            if m:
                start_pos = line_start + m.start(1)
                if cleaned_text[start_pos] == "{":
                    pos = _scan_yaml_flow_mapping(cleaned_text, start_pos, versions, sha256s)
                else:
                    pos = _scan_yaml_flow_sequence(cleaned_text, start_pos, versions, sha256s)
                while (
                    line_idx < num_lines
                    and line_offsets[line_idx] + len(cleaned_lines[line_idx]) < pos
                ):
                    line_idx += 1
                continue
        line_idx += 1
        pos = line_start + len(line) + 1

    return versions, sha256s


def _parse_workflow_pin(text: str) -> tuple[str | None, str | None]:
    versions, sha256s = _parse_workflow_pins(text)
    version = versions[0] if len(versions) == 1 and SEMVER_RE.fullmatch(versions[0]) else None
    sha256 = (
        sha256s[0].lower()
        if len(sha256s) == 1 and SHA256_RE.fullmatch(sha256s[0].lower())
        else None
    )
    return version, sha256


def _require_single_match(
    matches: list[str],
    expected: str,
    rel: str,
    label: str,
    errors: list[str],
    *,
    case_insensitive: bool = False,
) -> None:
    if not matches:
        errors.append(f"{rel}: missing active {label} (expected `{expected}`)")
        return
    if len(matches) > 1:
        errors.append(
            f"{rel}: duplicate active {label} declarations {matches} (expected single `{expected}`)"
        )
    for found in matches:
        actual = found.lower() if case_insensitive else found
        target = expected.lower() if case_insensitive else expected
        if actual != target:
            errors.append(f"{rel}: {label} is `{found}` (expected `{expected}`)")


def _parse_lock_packages(text: str, rel: str, errors: list[str]) -> list[tuple[str, str]] | None:
    if tomllib is not None:
        try:
            data = tomllib.loads(text)
        except tomllib.TOMLDecodeError as exc:
            errors.append(f"{rel}: invalid TOML: {exc}")
            return None
        packages: list[tuple[str, str]] = []
        for pkg in data.get("package", []):
            if (
                isinstance(pkg, dict)
                and isinstance(pkg.get("name"), str)
                and isinstance(pkg.get("version"), str)
            ):
                packages.append((pkg["name"], pkg["version"]))
        return packages
    packages = []
    for block in re.split(r"(?m)^\[\[package\]\]\s*$", text)[1:]:
        name_match = re.search(r'(?m)^name\s*=\s*"([^"]+)"', block)
        ver_match = re.search(r'(?m)^version\s*=\s*"([^"]+)"', block)
        if name_match and ver_match:
            packages.append((name_match.group(1), ver_match.group(1)))
    return packages


def _check_nsh_manifest_and_lock(root: Path, errors: list[str]) -> NshLockPins:
    pins = NshLockPins(icon_versions={})
    manifest_rel = "clients/nsh/nsh.json"
    lock_rel = "clients/nsh/nsh.lock"

    manifest_text = _read_text(root, manifest_rel, errors)
    lock_text = _read_text(root, lock_rel, errors)

    manifest_deps: dict[str, object] | None = None
    if manifest_text is not None:
        try:
            manifest_data = json.loads(manifest_text)
        except ValueError as exc:
            errors.append(f"{manifest_rel}: invalid JSON: {exc}")
        else:
            deps = manifest_data.get("dependencies") if isinstance(manifest_data, dict) else None
            if not isinstance(deps, dict):
                errors.append(f"{manifest_rel}: missing or invalid `dependencies` object")
            else:
                manifest_deps = deps

    lock_by_name: dict[str, dict[str, object]] | None = None
    if lock_text is not None:
        try:
            lock_data = json.loads(lock_text)
        except ValueError as exc:
            errors.append(f"{lock_rel}: invalid JSON: {exc}")
        else:
            raw_pkgs = lock_data.get("packages") if isinstance(lock_data, dict) else None
            if not isinstance(raw_pkgs, list):
                errors.append(f"{lock_rel}: missing or invalid `packages` list")
            else:
                lock_by_name = {}
                for item in raw_pkgs:
                    if not isinstance(item, dict) or not isinstance(item.get("name"), str):
                        errors.append(f"{lock_rel}: malformed package entry {item!r}")
                        continue
                    pkg_name = item["name"]
                    if pkg_name in lock_by_name:
                        errors.append(f"{lock_rel}: duplicate package entry `{pkg_name}`")
                        continue
                    lock_by_name[pkg_name] = item

    # 校验独立版本的图标 nshm（nsh-icon / nsh-icon-lucide）
    for icon_pkg in ("nsh-icon", "nsh-icon-lucide"):
        manifest_ver: str | None = None
        if manifest_deps is not None:
            raw_dep = manifest_deps.get(icon_pkg)
            if not isinstance(raw_dep, str) or not SEMVER_RE.fullmatch(raw_dep):
                errors.append(
                    f"{manifest_rel}: missing or invalid `{icon_pkg}` version `{raw_dep!r}`"
                )
            else:
                manifest_ver = raw_dep
                pins.icon_versions[icon_pkg] = manifest_ver

        if lock_by_name is not None:
            lock_entry = lock_by_name.get(icon_pkg)
            if lock_entry is None:
                errors.append(f"{lock_rel}: missing `{icon_pkg}` package entry")
                continue
            lock_ver = lock_entry.get("version")
            if not isinstance(lock_ver, str) or not SEMVER_RE.fullmatch(lock_ver):
                errors.append(f"{lock_rel}: invalid `{icon_pkg}` version `{lock_ver!r}`")
            elif manifest_ver is not None and lock_ver != manifest_ver:
                errors.append(
                    f"{lock_rel}: `{icon_pkg}` version is `{lock_ver}` (expected `{manifest_ver}` from {manifest_rel})"
                )
            elif manifest_ver is None:
                pins.icon_versions[icon_pkg] = lock_ver
            if lock_entry.get("source") != "crates.io":
                errors.append(
                    f"{lock_rel}: `{icon_pkg}` source is `{lock_entry.get('source')!r}` (expected `crates.io`)"
                )
            expected_ver = manifest_ver or (lock_ver if isinstance(lock_ver, str) else None)
            if expected_ver is not None:
                expected_dir = f"{icon_pkg}/{expected_ver}"
                if lock_entry.get("dir") != expected_dir:
                    errors.append(
                        f"{lock_rel}: `{icon_pkg}` dir is `{lock_entry.get('dir')!r}` (expected `{expected_dir}`)"
                    )

    # 校验 nsh-longbridge git revision / source / dir
    manifest_github: str | None = None
    manifest_rev: str | None = None
    if manifest_deps is not None:
        lb_dep = manifest_deps.get("nsh-longbridge")
        if not isinstance(lb_dep, dict):
            errors.append(f"{manifest_rel}: missing or invalid `nsh-longbridge` dependency object")
        else:
            gh = lb_dep.get("github")
            rev = lb_dep.get("rev")
            if not isinstance(gh, str) or not gh or "/" not in gh:
                errors.append(f"{manifest_rel}: invalid `nsh-longbridge.github` `{gh!r}`")
            else:
                manifest_github = gh
                pins.longbridge_github = gh
            if not isinstance(rev, str) or not GIT_REV_RE.fullmatch(rev):
                errors.append(f"{manifest_rel}: invalid 40-hex `nsh-longbridge.rev` `{rev!r}`")
            else:
                manifest_rev = rev
                pins.longbridge_rev = rev

    if lock_by_name is not None:
        lb_lock = lock_by_name.get("nsh-longbridge")
        if lb_lock is None:
            errors.append(f"{lock_rel}: missing `nsh-longbridge` package entry")
        else:
            lb_ver = lb_lock.get("version")
            if not isinstance(lb_ver, str) or not SEMVER_RE.fullmatch(lb_ver):
                errors.append(f"{lock_rel}: invalid `nsh-longbridge` version `{lb_ver!r}`")
            else:
                pins.longbridge_version = lb_ver

            lb_commit = lb_lock.get("commit")
            if not isinstance(lb_commit, str) or not GIT_REV_RE.fullmatch(lb_commit):
                errors.append(f"{lock_rel}: invalid 40-hex `nsh-longbridge.commit` `{lb_commit!r}`")
            else:
                if manifest_rev is not None and lb_commit != manifest_rev:
                    errors.append(
                        f"{lock_rel}: `nsh-longbridge` commit is `{lb_commit}` (expected `{manifest_rev}` from {manifest_rel})"
                    )
                if pins.longbridge_rev is None:
                    pins.longbridge_rev = lb_commit

            effective_github = manifest_github or "longbridge/nsh-longbridge"
            effective_rev = manifest_rev or (lb_commit if isinstance(lb_commit, str) else None)
            if effective_rev is not None:
                expected_source = f"git+https://github.com/{effective_github}?rev={effective_rev}"
                if lb_lock.get("source") != expected_source:
                    errors.append(
                        f"{lock_rel}: `nsh-longbridge` source is `{lb_lock.get('source')!r}` (expected `{expected_source}`)"
                    )
                expected_dir = f"github.com/{effective_github}/{effective_rev[:12]}"
                if lb_lock.get("dir") != expected_dir:
                    errors.append(
                        f"{lock_rel}: `nsh-longbridge` dir is `{lb_lock.get('dir')!r}` (expected `{expected_dir}`)"
                    )

    return pins


def _check_cargo_toml(
    root: Path,
    rel: str,
    required_crates: tuple[str, ...],
    expected_version: str,
    errors: list[str],
    *,
    extra_exact_pins: dict[str, str] | None = None,
    longbridge_pins: NshLockPins | None = None,
) -> None:
    text = _read_text(root, rel, errors)
    if text is None:
        return

    parsed_toml: dict[str, object] | None = None
    if tomllib is not None:
        try:
            parsed_toml = tomllib.loads(text)
        except tomllib.TOMLDecodeError as exc:
            errors.append(f"{rel}: invalid TOML: {exc}")

    active = _active_lines(text, require_space=False)
    all_exact_pins: dict[str, str] = {crate: expected_version for crate in required_crates}
    if extra_exact_pins:
        all_exact_pins.update(extra_exact_pins)

    for crate, crate_expected in all_exact_pins.items():
        # 同时兼容 `crate = "=X.Y.Z"` 与 `crate = { version = "=X.Y.Z", ... }`（单/双引号）。
        pattern = re.compile(
            rf"""(?m)^\s*{re.escape(crate)}\s*=\s*(?:["']([^"']+)["']|\{{[^}}]*\bversion\s*=\s*["']([^"']+)["'])"""
        )
        matches = [m.group(1) or m.group(2) for m in pattern.finditer(active)]
        _require_single_match(matches, f"={crate_expected}", rel, f"`{crate}` pin", errors)

    if longbridge_pins is not None:
        github = longbridge_pins.longbridge_github or "longbridge/nsh-longbridge"
        expected_git_url = f"https://github.com/{github}"
        rev = longbridge_pins.longbridge_rev

        # 检查 [dependencies] 中的 nsh-longbridge git + rev 声明
        dep_pattern = re.compile(r"""(?m)^\s*nsh-longbridge\s*=\s*\{([^}]*\bgit\s*=[^}]*)\}""")
        dep_matches = [m.group(1) for m in dep_pattern.finditer(active)]
        if not dep_matches:
            errors.append(f"{rel}: missing active `nsh-longbridge` git dependency declaration")
        else:
            if len(dep_matches) > 1:
                errors.append(
                    f"{rel}: duplicate active `nsh-longbridge` git dependency declarations"
                )
            for body in dep_matches:
                git_m = re.search(r"""\bgit\s*=\s*["']([^"']+)["']""", body)
                rev_m = re.search(r"""\brev\s*=\s*["']([^"']+)["']""", body)
                if not git_m or git_m.group(1) != expected_git_url:
                    errors.append(
                        f"{rel}: `nsh-longbridge` git URL is `{git_m.group(1) if git_m else None}` (expected `{expected_git_url}`)"
                    )
                if rev is not None:
                    if not rev_m or rev_m.group(1) != rev:
                        errors.append(
                            f"{rel}: `nsh-longbridge` rev is `{rev_m.group(1) if rev_m else None}` (expected `{rev}`)"
                        )

        # 检查 [patch."https://github.com/..."] 中的 nsh-longbridge 本地重定向路径（禁止空匹配静默通过）
        patch_pattern = re.compile(
            r"""(?m)^\s*nsh-longbridge\s*=\s*\{[^}]*\bpath\s*=\s*["']([^"']+)["'][^}]*\}"""
        )
        patch_paths = patch_pattern.findall(active)
        if rev is not None:
            expected_patch_path = f"../.nsh/nsh-longbridge-{rev[:12]}-{expected_version}"
            _require_single_match(
                patch_paths,
                expected_patch_path,
                rel,
                "retargeted `nsh-longbridge` patch path",
                errors,
            )
            if parsed_toml is not None:
                patch_table = parsed_toml.get("patch")
                repo_patch = (
                    patch_table.get(expected_git_url) if isinstance(patch_table, dict) else None
                )
                lb_patch = (
                    repo_patch.get("nsh-longbridge") if isinstance(repo_patch, dict) else None
                )
                toml_path = lb_patch.get("path") if isinstance(lb_patch, dict) else None
                if toml_path != expected_patch_path:
                    errors.append(
                        f'{rel}: `[patch."{expected_git_url}"]` `nsh-longbridge.path` is `{toml_path!r}` '
                        f"(expected `{expected_patch_path}`)"
                    )
        else:
            if len(patch_paths) != 1:
                errors.append(
                    f"{rel}: expected single active retargeted `nsh-longbridge` patch path, found {patch_paths}"
                )
            else:
                expected_re = re.compile(
                    rf"^\.\./\.nsh/nsh-longbridge-[0-9a-f]{{12}}-{re.escape(expected_version)}$"
                )
                if not expected_re.fullmatch(patch_paths[0]):
                    errors.append(
                        f"{rel}: retargeted `nsh-longbridge` patch path is `{patch_paths[0]}` "
                        f"(expected `../.nsh/nsh-longbridge-<12hex>-{expected_version}`)"
                    )


def _check_cargo_lock(
    root: Path,
    rel: str,
    required_crates: tuple[str, ...],
    expected_version: str,
    errors: list[str],
    *,
    expected_non_upstream: dict[str, str] | None = None,
) -> None:
    text = _read_text(root, rel, errors)
    if text is None:
        return
    packages = _parse_lock_packages(text, rel, errors)
    if packages is None:
        return

    # 先统计所有 nsh-* crate（含 nsh-icon / nsh-icon-lucide / nsh-longbridge 等）的重复版本，
    # 再对上游工作区成员做精确 CLI 版本等值检查。
    all_nsh_versions: dict[str, list[str]] = {}
    for name, pkg_version in packages:
        if name.startswith("nsh-"):
            all_nsh_versions.setdefault(name, []).append(pkg_version)

    for crate, versions in sorted(all_nsh_versions.items()):
        if len(versions) > 1:
            errors.append(
                f"{rel}: duplicate `{crate}` versions {versions} (expected single version)"
            )

    for crate in required_crates:
        if crate not in all_nsh_versions:
            errors.append(
                f"{rel}: missing required crate `{crate}` (expected `{expected_version}`)"
            )

    for crate, versions in sorted(all_nsh_versions.items()):
        if crate in NON_UPSTREAM_NSH_CRATES:
            continue
        for found in versions:
            if found != expected_version:
                errors.append(f"{rel}: `{crate}` is `{found}` (expected `{expected_version}`)")

    if expected_non_upstream:
        for crate, crate_expected in sorted(expected_non_upstream.items()):
            versions = all_nsh_versions.get(crate, [])
            if not versions:
                errors.append(
                    f"{rel}: missing required crate `{crate}` (expected `{crate_expected}`)"
                )
                continue
            for found in versions:
                if found != crate_expected:
                    errors.append(f"{rel}: `{crate}` is `{found}` (expected `{crate_expected}`)")


def _expr_references_nsh_macos_source(node: ast.AST) -> bool:
    """判断 AST 表达式是否从环境变量 NSH_MACOS_SOURCE 取值。"""
    for sub in ast.walk(node):
        if isinstance(sub, ast.Subscript):
            key = sub.slice
            if isinstance(key, ast.Constant) and key.value == "NSH_MACOS_SOURCE":
                return True
        elif isinstance(sub, ast.Call) and sub.args:
            first = sub.args[0]
            if isinstance(first, ast.Constant) and first.value == "NSH_MACOS_SOURCE":
                return True
    return False


def _is_macos_patch_override_expr(node: ast.AST, source_vars: set[str], prefix: str) -> bool:
    """判断 AST 表达式是否构造 `<prefix><NSH_MACOS_SOURCE 变量或读取表达式>`。"""
    if isinstance(node, ast.JoinedStr) and len(node.values) == 2:
        head, tail = node.values
        if (
            isinstance(head, ast.Constant)
            and head.value == prefix
            and isinstance(tail, ast.FormattedValue)
        ):
            val = tail.value
            return (isinstance(val, ast.Name) and val.id in source_vars) or (
                _expr_references_nsh_macos_source(val)
            )
    if (
        isinstance(node, ast.BinOp)
        and isinstance(node.op, ast.Add)
        and isinstance(node.left, ast.Constant)
        and node.left.value == prefix
    ):
        right = node.right
        return (isinstance(right, ast.Name) and right.id in source_vars) or (
            _expr_references_nsh_macos_source(right)
        )
    return False


def _check_nsh_cargo(root: Path, errors: list[str]) -> None:
    rel = "clients/nsh/scripts/nsh-cargo"
    text = _read_text(root, rel, errors)
    if text is None:
        return
    code = _strip_python_comments(text, rel, errors)
    if code is None:
        return
    try:
        tree = ast.parse(text, filename=rel)
    except SyntaxError as exc:
        errors.append(f"{rel}: failed to parse Python AST: {exc}")
        return

    source_vars: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and _expr_references_nsh_macos_source(node.value):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    source_vars.add(target.id)
        elif (
            isinstance(node, ast.AnnAssign)
            and node.value is not None
            and isinstance(node.target, ast.Name)
            and _expr_references_nsh_macos_source(node.value)
        ):
            source_vars.add(node.target.id)

    has_env_lookup = bool(source_vars) or _expr_references_nsh_macos_source(tree)
    if not has_env_lookup:
        errors.append(f"{rel}: missing required `NSH_MACOS_SOURCE` environment lookup")

    patch_key = "patch.crates-io.nsh-platform-macos.path"
    patch_prefix = f"{patch_key}="
    inline_prefix = f"--config={patch_prefix}"
    total_bindings = len(re.findall(re.escape(patch_key), code))
    override_count = 0
    for node in ast.walk(tree):
        if not isinstance(node, (ast.List, ast.Tuple)):
            continue
        elts = node.elts
        for idx, elem in enumerate(elts):
            if _is_macos_patch_override_expr(elem, source_vars, inline_prefix):
                override_count += 1
            elif (
                isinstance(elem, ast.Constant)
                and elem.value == "--config"
                and idx + 1 < len(elts)
                and _is_macos_patch_override_expr(elts[idx + 1], source_vars, patch_prefix)
            ):
                override_count += 1

    if total_bindings > 1:
        errors.append(
            f"{rel}: expected single `{patch_key}` binding, found {total_bindings} "
            f"(conflicting or duplicate patch bindings are forbidden)"
        )
    if override_count == 0:
        errors.append(
            f"{rel}: missing required `--config` immediately preceding "
            f"`patch.crates-io.nsh-platform-macos.path=...` override backed by `NSH_MACOS_SOURCE`"
        )
    elif override_count > 1:
        errors.append(
            f"{rel}: duplicate `--config` `patch.crates-io.nsh-platform-macos.path=` overrides ({override_count})"
        )

    obsolete = re.findall(r"(?i)\b(?:nsh[-_]dev|nsh_dev_source)\b", code)
    if obsolete:
        errors.append(
            f"{rel}: contains obsolete `nsh-dev` workaround tokens {sorted(set(obsolete))}"
        )


def check_nsh_versions(root: Path = ROOT) -> list[str]:
    """返回所有 NSH 版本/校验和不一致错误；空列表表示全部一致。"""
    errors: list[str] = []

    workflow_text = _read_text(root, WORKFLOW_REL, errors)
    if workflow_text is None:
        return errors

    wf_versions, wf_sha256s = _parse_workflow_pins(workflow_text)
    version: str | None = None
    sha256: str | None = None
    if len(wf_versions) != 1 or not SEMVER_RE.fullmatch(wf_versions[0]):
        errors.append(f"{WORKFLOW_REL}: missing, duplicate, or invalid NSH_VERSION ({wf_versions})")
    else:
        version = wf_versions[0]
    if len(wf_sha256s) != 1 or not SHA256_RE.fullmatch(wf_sha256s[0].lower()):
        errors.append(
            f"{WORKFLOW_REL}: missing, duplicate, or invalid 64-hex NSH_SHA256 ({wf_sha256s})"
        )
    else:
        sha256 = wf_sha256s[0].lower()
    if errors or version is None or sha256 is None:
        return errors

    # 1. 其他 workflow 中每一处 NSH_VERSION / NSH_SHA256 声明都必须与主 workflow 一致。
    workflows_dir = root / ".github/workflows"
    if workflows_dir.is_dir():
        for wf in sorted(workflows_dir.glob("*.y*ml")):
            rel = wf.relative_to(root).as_posix()
            if rel == WORKFLOW_REL:
                continue
            wf_text = wf.read_text(encoding="utf-8")
            other_vers, other_shas = _parse_workflow_pins(wf_text)
            for other_ver in other_vers:
                if other_ver != version:
                    errors.append(f"{rel}: NSH_VERSION is `{other_ver}` (expected `{version}`)")
            for other_sha in other_shas:
                if other_sha.lower() != sha256:
                    errors.append(f"{rel}: NSH_SHA256 is `{other_sha}` (expected `{sha256}`)")

    # 2. scripts/check-nsh-macos.sh（仅检查非注释的有效命令/赋值）
    check_macos_rel = "scripts/check-nsh-macos.sh"
    check_macos_text = _read_text(root, check_macos_rel, errors)
    if check_macos_text is not None:
        active_macos = _active_lines(check_macos_text)
        sha_matches: list[str] = []
        for line in active_macos.splitlines():
            assign_m = re.match(
                r"""^\s*(?:export\s+|local\s+)?NSH_SHA256\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))""",
                line,
            )
            if assign_m:
                sha_matches.append(next(g for g in assign_m.groups() if g is not None))
                continue
            echo_m = re.match(
                r"""^\s*echo\s+(?:"([^\s"]+)\s+\$\{?archive\}?"|'([^\s']+)\s+\$\{?archive\}?')\s*\|\s*shasum\s+-a\s+256\s+-c\s+-""",
                line,
            )
            if echo_m:
                sha_matches.append(next(g for g in echo_m.groups() if g is not None))
        _require_single_match(
            sha_matches,
            sha256,
            check_macos_rel,
            "NSH_SHA256 verification/assignment",
            errors,
            case_insensitive=True,
        )

        cli_versions = re.findall(r"""["']nsh\s+([^\s"']+)\s+\(["']""", active_macos)
        _require_single_match(
            cli_versions,
            version,
            check_macos_rel,
            "`nsh <ver> (` version assertion",
            errors,
        )

    # 3. clients/nsh/scripts/smoke.sh
    smoke_rel = "clients/nsh/scripts/smoke.sh"
    smoke_text = _read_text(root, smoke_rel, errors)
    if smoke_text is not None:
        active_smoke = _active_lines(smoke_text)
        cond_versions = re.findall(r"""!=\s*["']nsh\s+([^\s"']+)["']""", active_smoke)
        _require_single_match(
            cond_versions,
            version,
            smoke_rel,
            "`nsh <ver>` version guard",
            errors,
        )
        smoke_versions = re.findall(r"\bnsh ([0-9]+\.[0-9]+\.[0-9]+)\b", active_smoke)
        if not smoke_versions:
            errors.append(f"{smoke_rel}: missing active `nsh {version}` version assertion")
        for found in smoke_versions:
            if found != version:
                errors.append(f"{smoke_rel}: references `nsh {found}` (expected `nsh {version}`)")

    for fixture in ("Stage4RepairModeProbe.tsx", "Stage4Standalone.test.tsx"):
        rel = f"clients/nsh/tests/{fixture}"
        content = _read_text(root, rel, errors)
        if content is not None:
            _require_single_match(
                re.findall(r"""\bnshVersion\s*:\s*["']([^"']+)["']""", content),
                version,
                rel,
                "shellInfo.nshVersion",
                errors,
            )

    # 4. clients/nsh/nsh.json 与 clients/nsh/nsh.lock 交叉校验
    lock_pins = _check_nsh_manifest_and_lock(root, errors)

    # 5. clients/nsh/scripts/nsh.sh 及对应平台补丁文件
    nsh_sh_rel = "clients/nsh/scripts/nsh.sh"
    nsh_sh_text = _read_text(root, nsh_sh_rel, errors)
    if nsh_sh_text is not None:
        active_nsh_sh = _active_lines(nsh_sh_text)

        crate_vers = re.findall(r"""nsh-platform-macos-([^\s"';#/]+)""", active_nsh_sh)
        _require_single_match(
            crate_vers,
            version,
            nsh_sh_rel,
            "`nsh-platform-macos-<ver>` declaration",
            errors,
        )

        unpack_vers = [
            next(g for g in m.groups() if g is not None)
            for m in re.finditer(
                r"""(?m)^\s*unpack_crate\s+nsh-platform-macos\s+(?:"([^"]+)"|'([^']+)'|([^\s;]+))""",
                active_nsh_sh,
            )
        ]
        _require_single_match(
            unpack_vers,
            version,
            nsh_sh_rel,
            "`unpack_crate nsh-platform-macos <ver>` call",
            errors,
        )

        graph_vers = re.findall(r"""cores\s*!=\s*\[\(\s*["']([^"']+)["']""", active_nsh_sh)
        _require_single_match(
            graph_vers,
            version,
            nsh_sh_rel,
            "verify-graph `nsh-core` version",
            errors,
        )

        lb_vers = [
            next(g for g in m.groups() if g is not None)
            for m in re.finditer(
                r"""python3\s+-\s+(?:"\$PWD"|'\$PWD'|\$PWD)\s+(?:"([^"]+)"|'([^']+)'|([^\s<;]+))""",
                active_nsh_sh,
            )
        ]
        _require_single_match(
            lb_vers,
            version,
            nsh_sh_rel,
            "`prepare-longbridge` version pin",
            errors,
        )

        pinned_revs = re.findall(
            r"""(?m)^\s*PINNED_LONGBRIDGE_REV\s*=\s*["']([^"']+)["']""", active_nsh_sh
        )
        if lock_pins.longbridge_rev is not None:
            _require_single_match(
                pinned_revs,
                lock_pins.longbridge_rev,
                nsh_sh_rel,
                "`PINNED_LONGBRIDGE_REV` pin",
                errors,
            )
        elif len(pinned_revs) != 1 or not GIT_REV_RE.fullmatch(pinned_revs[0]):
            errors.append(
                f"{nsh_sh_rel}: missing, duplicate, or invalid `PINNED_LONGBRIDGE_REV` ({pinned_revs})"
            )

        pinned_digests = re.findall(
            r"""(?m)^\s*PINNED_LONGBRIDGE_SOURCE_SHA256\s*=\s*["']([^"']+)["']""", active_nsh_sh
        )
        if len(pinned_digests) != 1 or not SHA256_RE.fullmatch(pinned_digests[0]):
            errors.append(
                f"{nsh_sh_rel}: missing, duplicate, or invalid `PINNED_LONGBRIDGE_SOURCE_SHA256` ({pinned_digests})"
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

    # 6. clients/nsh/scripts/nsh-cargo
    _check_nsh_cargo(root, errors)

    # 7. clients/nsh/ext/areal-nsh-native/Cargo.toml & Cargo.lock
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

    # 8. clients/nsh/verification/Cargo.toml & Cargo.lock
    expected_non_upstream: dict[str, str] = dict(lock_pins.icon_versions)
    if lock_pins.longbridge_version is not None:
        expected_non_upstream["nsh-longbridge"] = lock_pins.longbridge_version

    _check_cargo_toml(
        root,
        "clients/nsh/verification/Cargo.toml",
        ("nsh-base", "nsh-engine", "nsh-testing", "nsh-core"),
        version,
        errors,
        extra_exact_pins=lock_pins.icon_versions,
        longbridge_pins=lock_pins,
    )
    _check_cargo_lock(
        root,
        "clients/nsh/verification/Cargo.lock",
        ("nsh-base", "nsh-engine", "nsh-testing", "nsh-core"),
        version,
        errors,
        expected_non_upstream=expected_non_upstream,
    )

    # 9. clients/nsh/verification/verify.sh
    verify_sh_rel = "clients/nsh/verification/verify.sh"
    verify_sh_text = _read_text(root, verify_sh_rel, errors)
    if verify_sh_text is not None:
        active_verify = _active_lines(verify_sh_text)
        verify_vers = re.findall(r"""cores\s*!=\s*\[\(\s*["']([^"']+)["']""", active_verify)
        _require_single_match(
            verify_vers,
            version,
            verify_sh_rel,
            "`nsh-core` version check",
            errors,
        )

        retargeted_paths = re.findall(
            r"""retargeted\s*=\s*\(\s*Path\(\s*["']\.nsh["']\s*\)\s*/\s*f["']([^"']+)["']\s*/\s*["']Cargo\.toml["']\s*\)\.resolve\(\)""",
            active_verify,
        )
        expected_retargeted = f"nsh-longbridge-{{rev[:12]}}-{version}"
        _require_single_match(
            retargeted_paths,
            expected_retargeted,
            verify_sh_rel,
            "retargeted `nsh-longbridge` verification path",
            errors,
        )

    # 10. clients/nsh/verification/cold-start.py
    cold_rel = "clients/nsh/verification/cold-start.py"
    cold_text = _read_text(root, cold_rel, errors)
    if cold_text is not None:
        cold_code = _strip_python_comments(cold_text, cold_rel, errors)
        if cold_code is not None:
            cold_vers = re.findall(
                r"""description\[["']nsh["']\]\s*!=\s*["']([^"']+)["']""", cold_code
            )
            _require_single_match(
                cold_vers,
                version,
                cold_rel,
                '`description["nsh"]` version assertion',
                errors,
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
