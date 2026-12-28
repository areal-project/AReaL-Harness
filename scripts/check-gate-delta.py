#!/usr/bin/env python3
"""对照基准提交，拦截测试禁用、阅读合同删除及生产 JS 预算放宽。"""

import argparse
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys

SCRIPTS = Path(__file__).resolve().parent
scope = runpy.run_path(str(SCRIPTS / "ci-scope.py"))
advance = runpy.run_path(str(SCRIPTS / "check-fault-isolation-gates.py"))["_advance_rust_non_code"]
oracle = runpy.run_path(str(SCRIPTS / "check-oracle-escalation.py"))
BUDGET = scope["BUNDLE_BUDGET"]
P0 = scope["READING_P0"]
REFERENCES_BASELINE = scope["REFERENCES_BASELINE"]


def rust_tests(source):
    # 从完整文件识别属性组。按行搜新增文本无法区分文档、原始字符串及原来就忽略的测试。
    code = []
    i = 0
    while i < len(source):
        end = advance(source, i)
        if end is None:
            code.append(source[i])
            i += 1
        else:
            token = source[i:end]
            # 只保留属性中是否有非空字符串，不把字符串里的代码当成真实测试。
            content = token.partition('"')[2].rpartition('"')[0]
            code.append(' "reason" ' if not token.startswith("/") and content.strip() else " ")
            i = end
    # 同一文件的内联模块可以定义同名测试，需分别跟踪。
    modules = []
    for match in re.finditer(
        r"\bmod\s+(\w+)\s*\{|[{}]|"
        r"((?:#\s*\[[^\]]*\]\s*)+)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)",
        "".join(code),
    ):
        module, attrs, name = match.groups()
        if not attrs:
            if match[0] != "}":
                modules.append(module)
            elif modules:
                modules.pop()
            continue
        if not re.search(r"\[\s*(?:\w+\s*::\s*)*test\b", attrs):
            continue
        ignored = re.search(r"\[\s*ignore\b([^\]]*)\]", attrs)
        status = "active"
        if ignored:
            status = "manual" if '"reason"' in ignored[1] else "bare"
        yield "::".join([part for part in modules if part] + [name]), status


def validate_budget(data):
    if (
        not isinstance(data, dict)
        or type(data.get("schemaVersion")) is not int
        or data["schemaVersion"] != 1
    ):
        raise ValueError("invalid schemaVersion")

    def limit(key, value):
        if type(value) is not int or value < 0:
            raise ValueError(f"invalid {key} byte limit")

    limit("totalJsBytes", data.get("totalJsBytes"))
    for group in ("entries", "lazyChunks"):
        if not isinstance(data.get(group), dict):
            raise ValueError(f"invalid {group}")
        for name, value in data[group].items():
            limit(f"{group}.{name}", value)
    forbidden = data.get("forbiddenInitialModules")
    if not isinstance(forbidden, list) or not all(isinstance(s, str) and s for s in forbidden):
        raise ValueError("invalid forbiddenInitialModules")
    return data


def budget_errors(before, after):
    if after["totalJsBytes"] > before["totalJsBytes"]:
        yield f"totalJsBytes increased from {before['totalJsBytes']} to {after['totalJsBytes']}"
    for group in ("entries", "lazyChunks"):
        for key, value in before[group].items():
            if key not in after[group]:
                if group == "entries":
                    yield f"removed entries.{key}"
            elif after[group][key] > value:
                yield f"{group}.{key} increased from {value} to {after[group][key]}"
    for module in sorted(
        set(before["forbiddenInitialModules"]) - set(after["forbiddenInitialModules"])
    ):
        yield f"removed forbiddenInitialModules member {module}"


def validate_references_baseline(data):
    if not isinstance(data, dict):
        raise ValueError("invalid references baseline object")
    allowlist = data.get("standaloneSmokeAllowlist")
    if allowlist is not None and (
        not isinstance(allowlist, list) or not all(isinstance(s, str) and s for s in allowlist)
    ):
        raise ValueError("invalid standaloneSmokeAllowlist")
    return allowlist


def check(root, base, paths):
    git = scope["git"]
    # 固定文件按原路径保护，Rust 重命名则沿 Git 识别的原路径找原测试。
    renamed = git(root, "diff", "-M", "--name-status", "-z", "--diff-filter=R", base, "--").split(
        b"\0"
    )
    originals = {
        os.fsdecode(new): os.fsdecode(old) for old, new in zip(renamed[1::3], renamed[2::3])
    }
    tracked = set(git(root, "ls-tree", "-r", "--name-only", "-z", base).split(b"\0"))
    for path in paths:
        file = root / path
        if not file.resolve().is_relative_to(root) or file.is_symlink():
            yield f"{path}: expected a repository file"
            continue
        if not file.is_file():
            if path in (P0, BUDGET, REFERENCES_BASELINE):
                yield f"{path}: protected file removed"
            continue
        if path == P0:
            continue
        source = file.read_text()
        if path not in (BUDGET, REFERENCES_BASELINE) and "ignore" not in source:
            continue
        old = originals.get(path, path) if path not in (BUDGET, REFERENCES_BASELINE) else path
        previous = (
            git(root, "show", f"{base}:{old}").decode() if os.fsencode(old) in tracked else ""
        )
        if path == BUDGET:
            try:
                before, after = (validate_budget(json.loads(s)) for s in (previous, source))
                for reason in budget_errors(before, after):
                    yield f"{path}: {reason}"
            except ValueError as exc:
                yield f"{path}: {exc}"
            continue
        if path == REFERENCES_BASELINE:
            try:
                after_allowlist = validate_references_baseline(json.loads(source))
                before_allowlist = (
                    validate_references_baseline(json.loads(previous)) if previous else None
                )
            except ValueError as exc:
                yield f"{path}: {exc}"
                continue
            if before_allowlist is not None:
                if after_allowlist is None:
                    yield f"{path}: removed standaloneSmokeAllowlist"
                else:
                    added = sorted(set(after_allowlist) - set(before_allowlist))
                    if added:
                        yield (
                            f"{path}: standaloneSmokeAllowlist cannot add entries: "
                            + ", ".join(added)
                        )
            continue
        original = dict(rust_tests(previous))
        for name, status in rust_tests(source):
            if status == "active" or original.get(name) == status:
                continue
            if status == "manual" and name not in original:
                print(f"review: {path}::{name}: new manual fixture")
            elif status == "bare" or original.get(name) == "active":
                yield f"{path}::{name}: added #[ignore] to test"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True)
    parser.add_argument("--files", nargs="+")
    parser.add_argument("--no-oracle", action="store_true")
    args = parser.parse_args()
    root = Path.cwd()
    git = scope["git"]
    try:
        if not args.base:
            raise ValueError("missing comparison base")
        base = (
            git(root, "rev-parse", "--verify", "--end-of-options", f"{args.base}^{{commit}}")
            .decode()
            .strip()
        )
        if base == git(root, "rev-parse", "HEAD").decode().strip():
            raise ValueError("comparison base equals HEAD")
        changed = args.files or scope["changed_paths"](root, base)
        paths = scope["gate_delta_paths"](changed)
        errors = list(check(root, base, paths))
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        print(f"gate-delta: cannot compare base: {exc}", file=sys.stderr)
        return 2
    for error in errors:
        print(error, file=sys.stderr)
    if not args.no_oracle:
        try:
            oracles = oracle["load_effective_oracles"](root, base=base, allow_missing=True)
            oracle_report = oracle["evaluate_paths"](changed, oracles) if oracles else None
            if oracle_report and oracle_report["oracle_escalation"]:
                oracle["emit_notice"](oracle_report)
        except (OSError, ValueError, subprocess.CalledProcessError) as exc:
            print(f"gate-delta: warning: oracle escalation skipped: {exc}", file=sys.stderr)
    return int(bool(errors))


if __name__ == "__main__":
    raise SystemExit(main())
