#!/usr/bin/env python3
"""Deterministic diff-scoped per-turn verifier with atomic JSON receipts and assertion guards."""

from __future__ import annotations

import argparse
import ast
from collections import Counter
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import tokenize
import uuid

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_RECEIPT_REL = Path("target/ci/verify-turn/latest.json")
TAIL_LINES = 40

CARGO_PKG_NAME_RE = re.compile(r'^\s*name\s*=\s*"([^"]+)"', re.MULTILINE)

RUST_IGNORE_RE = re.compile(r"#\s*\[\s*ignore\b", re.DOTALL)
RUST_FN_AFTER_RE = re.compile(r"\bfn\s+([A-Za-z_][A-Za-z0-9_]*)")
RUST_ASSERT_RE = re.compile(r"(?<!\bfn\s)\b(?:debug_)?assert\w*!?\s*\(")

TS_EXTS = frozenset({".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"})
NSH_TOKEN_SYNC_PREFIXES = ("packages/ui-tokens/",)
NSH_TOKEN_SYNC_EXACT = frozenset(
    {
        "clients/nsh/theme.json",
        "clients/nsh/ui-kit/tokens.ts",
        "clients/nsh/ui-kit/desktopTokens.ts",
        "clients/nsh/nsh.json",
        "scripts/sync-nsh-tokens.mjs",
        "clients/gui/scripts/sync-nsh-tokens.mjs",
    }
)
HOST_UNKNOWN_OUTCOME_PREFIXES = ("core/host/src/", "core/app-server/src/")
HOST_UNKNOWN_OUTCOME_EXACT = frozenset(
    {
        "clients/gui/scripts/unknown-outcome-sources.test.mjs",
        "clients/gui/scripts/unknown-outcome-baseline.json",
    }
)
TS_SKIP_RE = re.compile(
    r"(?:"
    r"\b(?P<callee>test|it|describe|suite|context)\s*\.\s*skip\b"
    r"|\.\s*skip\s*\("
    r"|(?:\{|\,)\s*skip\s*:\s*true\b"
    r")",
    re.DOTALL,
)
TS_TEST_CALL_BEFORE_PAREN_RE = re.compile(
    r"\b(?:test|it|describe|suite|context)(?:\s*\.\s*[A-Za-z_$][\w$]*)?\s*$"
)
TS_ASSERT_RE = re.compile(r"(?<!\bfunction\s)(?:\bassert(?:\.\w+|[A-Z]\w*)?\s*\(|\bexpect\s*\()")
PY_SKIP_DECORATOR_SUFFIXES = frozenset(
    {
        "unittest.skip",
        "unittest.skipIf",
        "unittest.skipUnless",
        "pytest.mark.skip",
        "pytest.mark.skipif",
        "mark.skip",
        "mark.skipif",
    }
)


def _verification_env(overrides: dict[str, str] | None = None) -> dict[str, str]:
    return {**os.environ, **(overrides or {}), "GIT_TRACE2_EVENT": "0"}


def _tail_lines(text: str, limit: int = TAIL_LINES) -> list[str]:
    if not text:
        return []
    lines = text.splitlines()
    return lines[-limit:] if len(lines) > limit else lines


def _git_run_bytes(
    root: Path, *args: str, check: bool = True
) -> subprocess.CompletedProcess[bytes]:
    proc = subprocess.run(
        ["git", *args],
        cwd=root,
        env=_verification_env(),
        text=False,
        capture_output=True,
        check=False,
    )
    if check and proc.returncode != 0:
        detail = (
            proc.stderr.decode("utf-8", errors="replace").strip()
            or proc.stdout.decode("utf-8", errors="replace").strip()
            or f"exit {proc.returncode}"
        )
        raise RuntimeError(f"git {' '.join(args)} failed: {detail}")
    return proc


def _git_run(root: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        ["git", *args],
        cwd=root,
        env=_verification_env(),
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        check=False,
    )
    if check and proc.returncode != 0:
        detail = proc.stderr.strip() or proc.stdout.strip() or f"exit {proc.returncode}"
        raise RuntimeError(f"git {' '.join(args)} failed: {detail}")
    return proc


def _git_object_exists(root: Path, rev: str, path: str) -> bool:
    proc = _git_run_bytes(root, "cat-file", "-e", f"{rev}:{path}", check=False)
    return proc.returncode == 0


def _decode_source_bytes(data: bytes) -> tuple[str | None, str | None]:
    if b"\x00" in data:
        return None, "binary content (NUL byte)"
    try:
        return data.decode("utf-8"), None
    except UnicodeDecodeError as exc:
        return None, f"invalid UTF-8 ({exc.reason} at byte {exc.start})"


def _git_lines(root: Path, *args: str) -> list[str]:
    proc = _git_run(root, *args, check=True)
    stdout = proc.stdout or ""
    if "-z" in args:
        return [item for item in stdout.split("\0") if item]
    return [line.strip() for line in stdout.splitlines() if line.strip()]


def detect_default_base(root: Path) -> str | None:
    configured = _git_run(root, "config", "--get", "areal.ciBase", check=False)
    ci_base = (configured.stdout or "").strip() if configured.returncode == 0 else None
    for ref in (ci_base, "@{upstream}", "origin/main", "upstream-readonly/main", "main"):
        if not ref:
            continue
        proc = _git_run(
            root,
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            f"{ref}^{{commit}}",
            check=False,
        )
        if proc.returncode == 0:
            return ref
    return None


def resolve_git_state(root: Path, base_arg: str | None) -> dict[str, object]:
    head_sha = _git_run(root, "rev-parse", "HEAD").stdout.strip()
    base_ref = base_arg if base_arg is not None else detect_default_base(root)
    if not base_ref:
        raise RuntimeError(
            "unable to resolve default git base ref; pass --base <ref> or --files <paths>"
        )
    base_sha = _git_run(
        root, "rev-parse", "--verify", "--end-of-options", f"{base_ref}^{{commit}}"
    ).stdout.strip()
    mb_proc = _git_run(root, "merge-base", base_sha, "HEAD", check=False)
    merge_base_sha = mb_proc.stdout.strip() if mb_proc.returncode == 0 else base_sha
    status = _git_run(root, "status", "--porcelain", "--untracked-files=normal").stdout
    return {
        "base_ref": base_ref,
        "base_sha": base_sha,
        "merge_base_sha": merge_base_sha,
        "head_sha": head_sha,
        "dirty": bool(status.strip()),
    }


def collect_changed_files(root: Path, base_ref: str) -> list[str]:
    changed: set[str] = set()
    changed.update(_git_lines(root, "diff", "--no-renames", "--name-only", "-z"))
    changed.update(_git_lines(root, "diff", "--cached", "--no-renames", "--name-only", "-z"))
    changed.update(_git_lines(root, "ls-files", "--others", "--exclude-standard", "-z"))
    changed.update(
        _git_lines(root, "diff", "--no-renames", "--name-only", "-z", f"{base_ref}...HEAD")
    )
    return sorted(changed)


def normalize_explicit_files(
    root: Path,
    raw_files: list[str],
    *,
    existing_revs: tuple[str, ...] = (),
) -> list[str]:
    resolved_root = root.resolve()
    normalized: set[str] = set()
    for raw in raw_files:
        text = raw.strip()
        if not text:
            raise RuntimeError("--files requires non-empty relative paths")
        candidate = Path(text.replace("\\", "/"))
        try:
            abs_path = (
                candidate.resolve()
                if candidate.is_absolute()
                else (resolved_root / candidate).resolve()
            )
            rel = abs_path.relative_to(resolved_root).as_posix()
        except ValueError as exc:
            raise RuntimeError(f"path escapes repository root: {raw}") from exc
        if not rel or rel == ".":
            raise RuntimeError(f"--files requires file paths, got repository root: {raw}")
        if abs_path.exists():
            if not abs_path.is_file():
                raise RuntimeError(f"--files path is not a regular file: {raw}")
        elif not any(_git_object_exists(resolved_root, rev, rel) for rev in existing_revs if rev):
            raise RuntimeError(f"--files path does not exist: {raw}")
        normalized.add(rel)
    return sorted(normalized)


def crate_name_for_path(root: Path, rel_path: str) -> str | None:
    root_resolved = root.resolve()
    current = (root_resolved / rel_path).parent
    while True:
        manifest = current / "Cargo.toml"
        if manifest.is_file():
            text = manifest.read_text(encoding="utf-8", errors="ignore")
            if current != root_resolved and re.search(r"^\s*\[workspace\]", text, re.MULTILINE):
                return None
            if "[package]" in text:
                section = text.split("[package]", 1)[1].split("\n[", 1)[0]
                match = CARGO_PKG_NAME_RE.search(section)
                if match:
                    return match.group(1)
        if current == root_resolved or current.parent == current:
            break
        current = current.parent
    return None


def classify_test_file(rel_path: str) -> str | None:
    path = Path(rel_path.replace("\\", "/"))
    name = path.name
    suffix = path.suffix.lower()
    if suffix == ".rs":
        if (
            name.endswith("_test.rs")
            or name.endswith("_tests.rs")
            or name == "tests.rs"
            or "tests" in path.parts[:-1]
        ):
            return "rust"
        return None
    if suffix in TS_EXTS:
        if re.search(r"\.(?:test|spec)\.[^/]+$", name, re.IGNORECASE) or name.startswith("test_"):
            return "ts"
        return None
    if suffix == ".py":
        if name.startswith("test_") or name.endswith("_test.py"):
            return "python"
        return None
    return None


def strip_rust_non_code(source: str) -> str:
    """Replace Rust comments and string literals with spaces while preserving newlines."""
    out: list[str] = []
    n = len(source)
    i = 0
    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            while i < n and source[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if ch == "/" and nxt == "*":
            depth = 1
            out.append("  ")
            i += 2
            while i < n and depth > 0:
                if source[i] == "/" and i + 1 < n and source[i + 1] == "*":
                    depth += 1
                    out.append("  ")
                    i += 2
                elif source[i] == "*" and i + 1 < n and source[i + 1] == "/":
                    depth -= 1
                    out.append("  ")
                    i += 2
                else:
                    out.append("\n" if source[i] == "\n" else " ")
                    i += 1
            continue
        raw_match = None
        if ch in ("r", "b", "c"):
            raw_match = re.match(r'(?:br|cr|r)(#*)"', source[i:])
        if raw_match:
            hashes = raw_match.group(1)
            prefix_len = len(raw_match.group(0))
            out.append(" " * prefix_len)
            i += prefix_len
            closing = '"' + hashes
            while i < n:
                if source.startswith(closing, i):
                    out.append(" " * len(closing))
                    i += len(closing)
                    break
                out.append("\n" if source[i] == "\n" else " ")
                i += 1
            continue
        if ch == '"' or (ch in ("b", "c") and nxt == '"'):
            start_len = 2 if ch in ("b", "c") else 1
            out.append(" " * start_len)
            i += start_len
            while i < n:
                c = source[i]
                if c == "\\" and i + 1 < n:
                    out.append(" ")
                    out.append("\n" if source[i + 1] == "\n" else " ")
                    i += 2
                    continue
                if c == '"':
                    out.append(" ")
                    i += 1
                    break
                out.append("\n" if c == "\n" else " ")
                i += 1
            continue
        if ch == "'":
            # Char literal (not lifetime): `'x'` or `'\n'` or `'\u{...}'`
            char_match = re.match(
                r"'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'", source[i:]
            )
            if char_match:
                span = char_match.group(0)
                out.append(" " * len(span))
                i += len(span)
                continue
        out.append(ch)
        i += 1
    return "".join(out)


def strip_js_non_code(source: str) -> str:
    """Replace JS/TS comments, regexes, and string/template literals with spaces."""
    out: list[str] = []
    n = len(source)
    i = 0
    last_non_ws = ""
    regex_prev = frozenset({"", "(", "[", "{", ",", ";", ":", "?", "=", "!", "&", "|", "\n"})
    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            while i < n and source[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if ch == "/" and nxt == "*":
            out.append("  ")
            i += 2
            while i < n:
                if source[i] == "*" and i + 1 < n and source[i + 1] == "/":
                    out.append("  ")
                    i += 2
                    break
                out.append("\n" if source[i] == "\n" else " ")
                i += 1
            continue
        if ch == "/" and last_non_ws in regex_prev:
            out.append(" ")
            i += 1
            in_class = False
            while i < n and source[i] != "\n":
                rc = source[i]
                if rc == "\\" and i + 1 < n:
                    out.append("  ")
                    i += 2
                    continue
                if rc == "[":
                    in_class = True
                elif rc == "]":
                    in_class = False
                elif rc == "/" and not in_class:
                    out.append(" ")
                    i += 1
                    while i < n and source[i].isalpha():
                        out.append(" ")
                        i += 1
                    break
                out.append(" ")
                i += 1
            last_non_ws = "/"
            continue
        if ch in ('"', "'", "`"):
            quote = ch
            out.append(" ")
            i += 1
            while i < n:
                c = source[i]
                if c == "\\" and i + 1 < n:
                    out.append(" ")
                    out.append("\n" if source[i + 1] == "\n" else " ")
                    i += 2
                    continue
                if c == quote:
                    out.append(" ")
                    i += 1
                    break
                out.append("\n" if c == "\n" else " ")
                i += 1
            last_non_ws = quote
            continue
        out.append(ch)
        if not ch.isspace() or ch == "\n":
            last_non_ws = ch
        i += 1
    return "".join(out)


def _dotted_name(node: ast.AST) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        parent = _dotted_name(node.value)
        return f"{parent}.{node.attr}" if parent else node.attr
    if isinstance(node, ast.Call):
        return _dotted_name(node.func)
    return None


def _python_skip_sites(source: str) -> list[tuple[str, int, str]]:
    sites: list[tuple[str, int, str]] = []
    try:
        tree = ast.parse(source)
    except SyntaxError:
        try:
            tokens = list(tokenize.generate_tokens(io.StringIO(source).readline))
        except tokenize.TokenError:
            return sites
        lines = source.splitlines()
        code_lines = {
            tok.start[0] for tok in tokens if tok.type == tokenize.OP and tok.string == "@"
        }
        for lineno in sorted(code_lines):
            if 1 <= lineno <= len(lines):
                text = lines[lineno - 1]
                if re.search(
                    r"@\s*(?:unittest\.skip(?:If|Unless)?|pytest\.mark\.skip(?:if)?)\b", text
                ):
                    target_name = None
                    for follow in lines[lineno:]:
                        m = re.match(r"^\s*(?:async\s+def|def|class)\s+([A-Za-z_]\w*)", follow)
                        if m:
                            target_name = m.group(1)
                            break
                    sig = f"py:{target_name}" if target_name else f"py:raw:{text.strip()}"
                    sites.append((sig, lineno, text.strip()))
        return sites

    def visit(body: list[ast.stmt], scope: list[str]) -> None:
        for node in body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                qualname = ".".join([*scope, node.name])
                for dec in node.decorator_list:
                    name = _dotted_name(dec)
                    if name and any(
                        name == suffix or name.endswith("." + suffix)
                        for suffix in PY_SKIP_DECORATOR_SUFFIXES
                    ):
                        sites.append((f"py:{qualname}", dec.lineno, f"@{name}"))
                visit(node.body, [*scope, node.name])
            else:
                for child in ast.iter_child_nodes(node):
                    if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                        visit([child], scope)

    visit(tree.body, [])
    sites.sort(key=lambda item: item[1])
    return sites


def _extract_first_js_arg(source: str, open_paren_idx: int) -> str | None:
    n = len(source)
    i = open_paren_idx + 1
    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if ch.isspace():
            i += 1
            continue
        if ch == "/" and nxt == "/":
            nl = source.find("\n", i + 2)
            i = n if nl == -1 else nl + 1
            continue
        if ch == "/" and nxt == "*":
            end = source.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        break
    if i >= n or source[i] == ")":
        return None
    if source[i] in ('"', "'", "`"):
        quote = source[i]
        i += 1
        chars: list[str] = []
        while i < n:
            c = source[i]
            if c == "\\" and i + 1 < n:
                chars.append(source[i + 1])
                i += 2
                continue
            if c == quote:
                return "".join(chars).strip() or None
            chars.append(c)
            i += 1
        return None
    start = i
    depth_paren = 0
    depth_bracket = 0
    depth_brace = 0
    while i < n:
        c = source[i]
        if c == "(":
            depth_paren += 1
        elif c == ")":
            if depth_paren == 0 and depth_bracket == 0 and depth_brace == 0:
                break
            depth_paren = max(0, depth_paren - 1)
        elif c == "[":
            depth_bracket += 1
        elif c == "]":
            depth_bracket = max(0, depth_bracket - 1)
        elif c == "{":
            depth_brace += 1
        elif c == "}":
            depth_brace = max(0, depth_brace - 1)
        elif c == "," and depth_paren == 0 and depth_bracket == 0 and depth_brace == 0:
            break
        i += 1
    expr = " ".join(source[start:i].split())
    return expr or None


def _find_enclosing_js_call_chain(source: str, stripped: str, pos: int) -> list[str]:
    """Collect enclosing describe/suite/context/test/it call titles from outermost to innermost."""
    chain: list[str] = []
    depth = 0
    i = pos - 1
    while i >= 0:
        ch = stripped[i]
        if ch == ")":
            depth += 1
        elif ch == "(":
            if depth == 0:
                if TS_TEST_CALL_BEFORE_PAREN_RE.search(stripped[:i]):
                    arg = _extract_first_js_arg(source, i)
                    if arg:
                        chain.append(arg)
            else:
                depth -= 1
        i -= 1
    chain.reverse()
    return chain


def _match_snippet(source: str, start: int, end: int) -> str:
    line_start = source.rfind("\n", 0, start) + 1
    line_end = source.find("\n", end)
    if line_end == -1:
        line_end = len(source)
    return " ".join(source[line_start:line_end].split())


def _rust_skip_sites(source: str) -> list[tuple[str, int, str]]:
    stripped = strip_rust_non_code(source)
    sites: list[tuple[str, int, str]] = []
    for match in RUST_IGNORE_RE.finditer(stripped):
        lineno = source.count("\n", 0, match.start()) + 1
        snippet = _match_snippet(source, match.start(), match.end())
        fn_match = RUST_FN_AFTER_RE.search(stripped, match.end())
        sig = f"rust:{fn_match.group(1)}" if fn_match else f"rust:raw:{snippet}"
        sites.append((sig, lineno, snippet))
    return sites


def _js_skip_sites(source: str) -> list[tuple[str, int, str]]:
    stripped = strip_js_non_code(source)
    sites: list[tuple[str, int, str]] = []
    for match in TS_SKIP_RE.finditer(stripped):
        lineno = source.count("\n", 0, match.start()) + 1
        snippet = _match_snippet(source, match.start(), match.end())
        enclosing = _find_enclosing_js_call_chain(source, stripped, match.start())
        parts: list[str] = list(enclosing)
        if match.group("callee"):
            open_match = re.match(r"\s*\(", stripped[match.end() :])
            own_arg = (
                _extract_first_js_arg(source, match.end() + open_match.end() - 1)
                if open_match
                else None
            )
            if own_arg:
                parts.append(own_arg)
        elif stripped[match.start()] == ".":
            if not parts:
                own_arg = _extract_first_js_arg(source, match.end() - 1)
                if own_arg:
                    parts.append(own_arg)
        sig = f"ts:{' > '.join(parts)}" if parts else f"ts:raw:{snippet}"
        sites.append((sig, lineno, snippet))
    return sites


def count_assertions(lang: str, source: str) -> int:
    if not source:
        return 0
    if lang == "rust":
        return len(RUST_ASSERT_RE.findall(strip_rust_non_code(source)))
    if lang == "ts":
        return len(TS_ASSERT_RE.findall(strip_js_non_code(source)))
    if lang == "python":
        try:
            tree = ast.parse(source)
        except SyntaxError:
            return len(re.findall(r"\b(?:self\.assert\w*\s*\(|assert\b|expect\s*\()", source))
        total = 0
        for node in ast.walk(tree):
            if isinstance(node, ast.Assert):
                total += 1
            elif isinstance(node, ast.Call):
                func = node.func
                if isinstance(func, ast.Attribute) and func.attr.startswith("assert"):
                    total += 1
                elif isinstance(func, ast.Name) and (
                    func.id.startswith("assert") or func.id == "expect"
                ):
                    total += 1
        return total
    return 0


def _skip_sites_by_lang(lang: str, source: str) -> list[tuple[str, int, str]]:
    if not source:
        return []
    if lang == "python":
        return _python_skip_sites(source)
    if lang == "rust":
        return _rust_skip_sites(source)
    return _js_skip_sites(source)


def _git_show_bytes_optional(root: Path, rev: str, path: str) -> bytes | None:
    proc = _git_run_bytes(root, "show", f"{rev}:{path}", check=False)
    if proc.returncode != 0:
        return None
    return proc.stdout


def _collect_diff_entries(root: Path, base_rev: str) -> tuple[list[tuple[str, str, str]], set[str]]:
    """Return ([(status, old_path, new_path), ...], untracked_set) against base_rev."""
    proc = _git_run(
        root,
        "-c",
        "core.quotePath=false",
        "diff",
        "-M",
        "--name-status",
        "-z",
        base_rev,
        "--",
    )
    tokens = [tok for tok in (proc.stdout or "").split("\0") if tok]
    entries: list[tuple[str, str, str]] = []
    i = 0
    while i < len(tokens):
        status = tokens[i]
        i += 1
        if status.startswith(("R", "C")):
            old_path = tokens[i]
            new_path = tokens[i + 1]
            i += 2
            entries.append((status[0], old_path, new_path))
        else:
            path = tokens[i]
            i += 1
            entries.append((status[0], path, path))
    untracked = set(_git_lines(root, "ls-files", "--others", "--exclude-standard", "-z"))
    return entries, untracked


def run_assertion_deletion_guard(
    root: Path,
    base_rev: str,
    *,
    scoped_files: set[str] | None = None,
    allow_test_pruning: bool = False,
) -> dict[str, object]:
    entries, untracked = _collect_diff_entries(root, base_rev)
    rust_ignored_added: list[str] = []
    ts_skipped_added: list[str] = []
    py_skipped_added: list[str] = []
    deleted_test_files: list[str] = []
    renamed_out_of_discovery: list[str] = []
    unreadable_test_files: list[str] = []
    assertions_net_delta_by_file: dict[str, int] = {}
    violations: list[str] = []

    seen_entries: set[tuple[str, str, str]] = set()
    seen_new_paths: set[str] = set()
    work_items: list[tuple[str, str, str]] = list(entries)
    for path in sorted(untracked):
        work_items.append(("A", path, path))

    for status, old_path, new_path in work_items:
        target_path = old_path if status == "D" else new_path
        if (
            scoped_files is not None
            and target_path not in scoped_files
            and old_path not in scoped_files
        ):
            continue
        dedup_key = (status, old_path, new_path)
        if dedup_key in seen_entries:
            continue
        if status == "A" and new_path in seen_new_paths:
            continue
        seen_entries.add(dedup_key)
        if status != "D":
            seen_new_paths.add(new_path)

        old_test_lang = classify_test_file(old_path)
        new_test_lang = classify_test_file(new_path)
        is_rust_file = new_path.endswith(".rs")

        if status == "D":
            if old_test_lang is not None:
                deleted_test_files.append(old_path)
                violations.append(f"{old_path}: deleted test file")
            continue

        if status == "R" and old_test_lang is not None and new_test_lang is None:
            renamed_out_of_discovery.append(f"{old_path} -> {new_path}")
            violations.append(f"{old_path} -> {new_path}: test file renamed out of test discovery")
            if not is_rust_file:
                continue

        test_lang = new_test_lang
        if test_lang is None and not is_rust_file:
            continue

        file_path = root / new_path
        if not file_path.is_file() or file_path.is_symlink():
            continue

        current_source, current_err = _decode_source_bytes(file_path.read_bytes())
        base_bytes = None if status == "A" else _git_show_bytes_optional(root, base_rev, old_path)
        base_source: str | None = None
        base_err: str | None = None
        if base_bytes is not None:
            base_source, base_err = _decode_source_bytes(base_bytes)

        if base_err is not None or current_err is not None:
            unreadable_test_files.append(new_path)
            if base_err is not None:
                violations.append(f"{old_path}: unreadable base test blob ({base_err})")
            if current_err is not None:
                violations.append(f"{new_path}: unreadable current test file ({current_err})")
            continue
        assert current_source is not None

        skip_lang = test_lang if test_lang is not None else "rust"
        new_sites = _skip_sites_by_lang(skip_lang, current_source)

        added_skip_entries: list[str] = []
        if base_source is None:
            for _sig, lineno, snippet in new_sites:
                added_skip_entries.append(f"{new_path}:{lineno}: {snippet}")
        else:
            old_sites = _skip_sites_by_lang(skip_lang, base_source)
            old_counts = Counter(sig for sig, _ln, _snip in old_sites)
            seen_new_counts: Counter[str] = Counter()
            for sig, lineno, snippet in new_sites:
                seen_new_counts[sig] += 1
                if seen_new_counts[sig] > old_counts[sig]:
                    added_skip_entries.append(f"{new_path}:{lineno}: {snippet}")

        if added_skip_entries:
            if skip_lang == "rust":
                rust_ignored_added.extend(added_skip_entries)
            elif skip_lang == "ts":
                ts_skipped_added.extend(added_skip_entries)
            elif skip_lang == "python":
                py_skipped_added.extend(added_skip_entries)
            for item in added_skip_entries:
                violations.append(f"{item} (added test skip/ignore)")

        if test_lang is not None and base_source is not None:
            before_count = count_assertions(test_lang, base_source)
            after_count = count_assertions(test_lang, current_source)
            delta = after_count - before_count
            assertions_net_delta_by_file[new_path] = delta
            if delta < 0:
                violations.append(
                    f"{new_path}: net assertion count decreased by {-delta} "
                    f"({before_count} -> {after_count})"
                )

    passed = (len(violations) == 0) or allow_test_pruning
    return {
        "passed": passed,
        "allow_test_pruning": allow_test_pruning,
        "rust_ignored_added": rust_ignored_added,
        "ts_skipped_added": ts_skipped_added,
        "py_skipped_added": py_skipped_added,
        "deleted_test_files": sorted(deleted_test_files),
        "renamed_out_of_discovery": sorted(renamed_out_of_discovery),
        "unreadable_test_files": sorted(set(unreadable_test_files)),
        "assertions_net_delta_by_file": dict(sorted(assertions_net_delta_by_file.items())),
        "violations": violations,
    }


def _ruff_prefix(root: Path) -> list[str]:
    if shutil.which("uv") and (root / "pyproject.toml").is_file() and (root / "uv.lock").is_file():
        return ["uv", "run", "--locked", "--only-group", "dev", "ruff"]
    return ["ruff"]


def _match_script_tests(root: Path, script_py_files: list[str]) -> list[str]:
    modules: set[str] = set()
    for rel in script_py_files:
        path = Path(rel)
        if rel.startswith("scripts/tests/test_") and rel.endswith(".py") and (root / rel).is_file():
            modules.add(f"scripts.tests.{path.stem}")
            continue
        if len(path.parts) == 2 and path.parts[0] == "scripts" and path.suffix == ".py":
            stem = path.stem.replace("-", "_")
            candidates = [f"test_{stem}"]
            if stem.startswith("check_"):
                candidates.append(f"test_{stem.removeprefix('check_')}")
            for candidate in candidates:
                test_file = root / "scripts" / "tests" / f"{candidate}.py"
                if test_file.is_file():
                    modules.add(f"scripts.tests.{candidate}")
    return sorted(modules)


def plan_commands(
    root: Path,
    changed_files: list[str],
    *,
    base_ref: str,
    base_sha: str,
    dry_run: bool = False,
) -> list[dict[str, object]]:
    commands: list[dict[str, object]] = []
    existing_changed = [
        p for p in changed_files if (root / p).is_file() and not (root / p).is_symlink()
    ]

    hygiene_script = root / "scripts/check-public-hygiene.py"
    if not hygiene_script.is_file():
        hygiene_script = ROOT / "scripts/check-public-hygiene.py"
    if existing_changed and hygiene_script.is_file():
        if root.resolve() == ROOT.resolve():
            hygiene_cmd = [sys.executable, "scripts/check-public-hygiene.py", *existing_changed]
        else:
            hygiene_cmd = [
                sys.executable,
                str(hygiene_script),
                "--root",
                str(root),
                *existing_changed,
            ]
        commands.append({"id": "public-hygiene", "cmd": hygiene_cmd, "cwd": "."})

    if any(p.startswith("clients/client-ts/") for p in changed_files):
        commands.append(
            {
                "id": "client-ts-unit",
                "cmd": ["node", "--test", "clients/client-ts/src/**/*.test.ts"],
                "cwd": ".",
            }
        )

    nsh_files = [p for p in changed_files if p.startswith("clients/nsh/")]
    if nsh_files:
        commands.append(
            {
                "id": "nsh-typecheck",
                "cmd": ["npm", "--prefix", "clients/nsh", "run", "typecheck"],
                "cwd": ".",
            }
        )
        nsh_existing = [p for p in nsh_files if (root / p).is_file()]
        if nsh_existing:
            commands.append(
                {
                    "id": "nsh-style",
                    "cmd": ["node", "clients/nsh/verification/style.mjs", "--files", *nsh_existing],
                    "cwd": ".",
                }
            )
            commands.append(
                {
                    "id": "nsh-ui-copy",
                    "cmd": [
                        "node",
                        "clients/nsh/scripts/check-ui-copy.mjs",
                        "--files",
                        *nsh_existing,
                    ],
                    "cwd": ".",
                }
            )
        nsh_unit_tests: list[str] = []
        if (
            any(
                p
                in {
                    "clients/nsh/scripts/check-ui-copy.mjs",
                    "clients/nsh/scripts/check-ui-copy.test.mjs",
                }
                for p in nsh_files
            )
            and (root / "clients/nsh/scripts/check-ui-copy.test.mjs").is_file()
        ):
            nsh_unit_tests.append("clients/nsh/scripts/check-ui-copy.test.mjs")
        if (
            any(
                p == "clients/nsh/verification/style.mjs"
                or p.startswith("clients/nsh/oxlint-plugin-nsh/")
                for p in nsh_files
            )
            and (root / "clients/nsh/oxlint-plugin-nsh/rules.test.mjs").is_file()
        ):
            nsh_unit_tests.append("clients/nsh/oxlint-plugin-nsh/rules.test.mjs")
        if nsh_unit_tests:
            commands.append(
                {
                    "id": "nsh-lint-tests",
                    "cmd": ["node", "--test", *sorted(set(nsh_unit_tests))],
                    "cwd": ".",
                }
            )

    if any(
        p in NSH_TOKEN_SYNC_EXACT or p.startswith(NSH_TOKEN_SYNC_PREFIXES) for p in changed_files
    ):
        commands.append(
            {
                "id": "nsh-token-sync",
                "cmd": ["node", "scripts/sync-nsh-tokens.mjs", "--check"],
                "cwd": ".",
            }
        )

    if any(
        p in HOST_UNKNOWN_OUTCOME_EXACT or p.startswith(HOST_UNKNOWN_OUTCOME_PREFIXES)
        for p in changed_files
    ):
        commands.append(
            {
                "id": "host-unknown-outcome-sources",
                "cmd": ["node", "clients/gui/scripts/unknown-outcome-sources.test.mjs"],
                "cwd": ".",
            }
        )

    if any(p.startswith("clients/gui/") for p in changed_files):
        commands.append(
            {
                "id": "gui-check",
                "cmd": ["node", "clients/gui/scripts/check.mjs"],
                "cwd": ".",
                "env": {"AREAL_CHECK_BASE": base_sha or base_ref},
            }
        )

    script_py_files = [p for p in changed_files if p.startswith("scripts/") and p.endswith(".py")]
    existing_script_py = [p for p in script_py_files if (root / p).is_file()]
    if existing_script_py:
        ruff = _ruff_prefix(root)
        commands.append(
            {
                "id": "scripts-ruff-check",
                "cmd": [*ruff, "check", *existing_script_py],
                "cwd": ".",
            }
        )
        commands.append(
            {
                "id": "scripts-ruff-format",
                "cmd": [*ruff, "format", "--check", *existing_script_py],
                "cwd": ".",
            }
        )
    matched_script_tests = _match_script_tests(root, script_py_files)
    if matched_script_tests:
        commands.append(
            {
                "id": "scripts-unittest",
                "cmd": [sys.executable, "-m", "unittest", *matched_script_tests],
                "cwd": ".",
            }
        )

    rust_files = [
        p for p in changed_files if p.startswith(("core/", "runtime/")) and p.endswith(".rs")
    ]
    existing_rs = [p for p in rust_files if (root / p).is_file()]
    if existing_rs:
        commands.append(
            {
                "id": "rust-fmt",
                "cmd": ["rustfmt", "--edition", "2024", "--check", *existing_rs],
                "cwd": ".",
            }
        )
    if rust_files:
        crates = sorted(
            {name for p in rust_files if (name := crate_name_for_path(root, p)) is not None}
        )
        if crates and not dry_run:
            cargo_cmd = [sys.executable, "scripts/local-cargo.py", "check"]
            for crate in crates:
                cargo_cmd.extend(["-p", crate])
            cargo_cmd.append("--tests")
            commands.append({"id": "rust-check", "cmd": cargo_cmd, "cwd": "."})

    return commands


def execute_commands(
    root: Path, planned: list[dict[str, object]], *, dry_run: bool = False
) -> list[dict[str, object]]:
    results: list[dict[str, object]] = []
    for item in planned:
        cmd = [str(part) for part in item["cmd"]]  # type: ignore[union-attr]
        cwd_rel = str(item.get("cwd", "."))
        env_overrides = item.get("env")
        if dry_run:
            results.append(
                {
                    "id": item["id"],
                    "cmd": cmd,
                    "cwd": cwd_rel,
                    "exit_code": None,
                    "duration_ms": 0,
                    "stdout_tail": [],
                    "stderr_tail": [],
                }
            )
            continue
        run_cwd = (root / cwd_rel).resolve()
        started = time.monotonic()
        try:
            proc = subprocess.run(
                cmd,
                cwd=run_cwd,
                env=_verification_env(env_overrides if isinstance(env_overrides, dict) else None),
                text=True,
                encoding="utf-8",
                errors="replace",
                capture_output=True,
                check=False,
            )
            exit_code = proc.returncode
            stdout_tail = _tail_lines(proc.stdout)
            stderr_tail = _tail_lines(proc.stderr)
        except OSError as exc:
            exit_code = 127
            stdout_tail = []
            stderr_tail = [str(exc)]
        duration_ms = int(round((time.monotonic() - started) * 1000))
        results.append(
            {
                "id": item["id"],
                "cmd": cmd,
                "cwd": cwd_rel,
                "exit_code": exit_code,
                "duration_ms": duration_ms,
                "stdout_tail": stdout_tail,
                "stderr_tail": stderr_tail,
            }
        )
    return results


def run_base_fail_head_pass(
    root: Path,
    base_sha: str,
    command: str | None,
    *,
    head_sha: str | None = None,
    dry_run: bool = False,
) -> dict[str, object]:
    if not command:
        return {
            "enabled": False,
            "command": None,
            "base_exit_code": None,
            "head_exit_code": None,
            "reproduced_base_failure": None,
            "passed": None,
            "base_stdout_tail": [],
            "base_stderr_tail": [],
            "head_stdout_tail": [],
            "head_stderr_tail": [],
        }
    if dry_run:
        return {
            "enabled": True,
            "command": command,
            "base_exit_code": None,
            "head_exit_code": None,
            "reproduced_base_failure": None,
            "passed": None,
            "base_stdout_tail": [],
            "base_stderr_tail": [],
            "head_stdout_tail": [],
            "head_stderr_tail": [],
        }

    resolved_head_sha = (
        head_sha if head_sha is not None else _git_run(root, "rev-parse", "HEAD").stdout.strip()
    )
    tracked_patch = _git_run_bytes(
        root,
        "diff",
        "--no-ext-diff",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--binary",
        "HEAD",
    ).stdout

    if base_sha == resolved_head_sha and not tracked_patch:
        return {
            "enabled": True,
            "command": command,
            "base_exit_code": None,
            "head_exit_code": None,
            "reproduced_base_failure": False,
            "passed": False,
            "base_stdout_tail": [],
            "base_stderr_tail": [
                "base_sha equals head_sha with no tracked working-tree diff; cannot certify fix"
            ],
            "head_stdout_tail": [],
            "head_stderr_tail": [],
        }

    tmp_parent = Path(tempfile.mkdtemp(prefix="verify-turn-bfhp-"))
    wt_base = tmp_parent / "base"
    wt_head = tmp_parent / "head"
    base_added = False
    head_added = False
    try:
        _git_run(root, "worktree", "add", "--detach", str(wt_base), base_sha)
        base_added = True
        _git_run(root, "worktree", "add", "--detach", str(wt_head), resolved_head_sha)
        head_added = True
        if tracked_patch:
            apply_proc = subprocess.run(
                ["git", "apply", "--binary", "--whitespace=nowarn", "-"],
                cwd=wt_head,
                env=_verification_env(),
                input=tracked_patch,
                capture_output=True,
                check=False,
            )
            if apply_proc.returncode != 0:
                detail = apply_proc.stderr.decode("utf-8", errors="replace").strip()
                return {
                    "enabled": True,
                    "command": command,
                    "base_exit_code": None,
                    "head_exit_code": apply_proc.returncode,
                    "reproduced_base_failure": False,
                    "passed": False,
                    "base_stdout_tail": [],
                    "base_stderr_tail": [],
                    "head_stdout_tail": [],
                    "head_stderr_tail": _tail_lines(
                        f"failed to apply tracked diff to isolated HEAD worktree: {detail}"
                    ),
                }
        base_proc = subprocess.run(
            command,
            cwd=wt_base,
            env=_verification_env(),
            shell=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            capture_output=True,
            check=False,
        )
        head_proc = subprocess.run(
            command,
            cwd=wt_head,
            env=_verification_env(),
            shell=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            capture_output=True,
            check=False,
        )
    finally:
        if base_added:
            _git_run(root, "worktree", "remove", "--force", str(wt_base), check=False)
        if head_added:
            _git_run(root, "worktree", "remove", "--force", str(wt_head), check=False)
        shutil.rmtree(tmp_parent, ignore_errors=True)
        _git_run(root, "worktree", "prune", check=False)

    reproduced = base_proc.returncode != 0
    passed = reproduced and head_proc.returncode == 0
    return {
        "enabled": True,
        "command": command,
        "base_exit_code": base_proc.returncode,
        "head_exit_code": head_proc.returncode,
        "reproduced_base_failure": reproduced,
        "passed": passed,
        "base_stdout_tail": _tail_lines(base_proc.stdout),
        "base_stderr_tail": _tail_lines(base_proc.stderr),
        "head_stdout_tail": _tail_lines(head_proc.stdout),
        "head_stderr_tail": _tail_lines(head_proc.stderr),
    }


def write_json_atomic(dest: Path, payload: dict[str, object]) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    tmp_path = dest.parent / f".{dest.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp"
    try:
        with tmp_path.open("w", encoding="utf-8") as handle:
            handle.write(serialized)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, dest)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Deterministic diff-scoped per-turn verifier with atomic JSON receipts."
    )
    parser.add_argument("--base", help="Base git ref used to compute diff and guard baseline.")
    parser.add_argument(
        "--files",
        nargs="+",
        help="Explicit repo-relative paths instead of auto-detecting changed files from git.",
    )
    parser.add_argument(
        "--json",
        dest="json_target",
        help="Receipt output path (atomic write), or '-' to print receipt JSON to stdout.",
    )
    parser.add_argument(
        "--allow-test-pruning",
        action="store_true",
        help="Allow test file deletions, skip annotations, or net assertion reductions.",
    )
    parser.add_argument(
        "--base-fail-head-pass",
        dest="base_fail_head_pass",
        help="Command expected to fail on --base worktree and pass on current HEAD.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Plan checks and evaluate guard without executing routed check commands.",
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=ROOT,
        help="Repository root directory (defaults to this repository).",
    )
    return parser.parse_args(argv)


def run_verify_turn(args: argparse.Namespace) -> tuple[int, dict[str, object]]:
    started = time.monotonic()
    root = args.root.resolve()
    git_state = resolve_git_state(root, args.base)
    base_ref = str(git_state["base_ref"])
    base_sha = str(git_state["base_sha"])
    merge_base_sha = str(git_state["merge_base_sha"])
    head_sha = str(git_state["head_sha"])
    dirty = bool(git_state["dirty"])

    if args.files is not None:
        changed_files = normalize_explicit_files(
            root,
            args.files,
            existing_revs=(merge_base_sha, base_sha, head_sha),
        )
        guard_scope = set(changed_files)
    else:
        changed_files = collect_changed_files(root, base_ref)
        guard_scope = None

    planned = plan_commands(
        root,
        changed_files,
        base_ref=base_ref,
        base_sha=base_sha,
        dry_run=args.dry_run,
    )
    commands_run = execute_commands(root, planned, dry_run=args.dry_run)
    guard_result = run_assertion_deletion_guard(
        root,
        merge_base_sha,
        scoped_files=guard_scope,
        allow_test_pruning=args.allow_test_pruning,
    )
    bfhp_result = run_base_fail_head_pass(
        root,
        base_sha,
        args.base_fail_head_pass,
        head_sha=head_sha,
        dry_run=args.dry_run,
    )

    failed = False
    if not args.dry_run:
        if any(entry["exit_code"] not in (0, None) for entry in commands_run):
            failed = True
        if bfhp_result["enabled"] and not bfhp_result["passed"]:
            failed = True
    if not guard_result["passed"]:
        failed = True

    exit_code = 1 if failed else 0
    elapsed_ms = int(round((time.monotonic() - started) * 1000))
    receipt: dict[str, object] = {
        "schemaVersion": 1,
        "base_sha": base_sha,
        "head_sha": head_sha,
        "dirty": dirty,
        "changed_files": changed_files,
        "exit_code": exit_code,
        "elapsed_ms": elapsed_ms,
        "commands_run": commands_run,
        "assertion_deletion_guard": guard_result,
        "base_fail_head_pass": bfhp_result,
    }
    return exit_code, receipt


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        exit_code, receipt = run_verify_turn(args)
    except RuntimeError as exc:
        print(f"[verify-turn] ERROR: {exc}", file=sys.stderr)
        return 2

    if args.json_target == "-":
        print(json.dumps(receipt, ensure_ascii=False, indent=2))
    else:
        dest = (
            Path(args.json_target)
            if args.json_target
            else args.root.resolve() / DEFAULT_RECEIPT_REL
        )
        write_json_atomic(dest, receipt)
        status = "PASS" if exit_code == 0 else "FAIL"
        print(
            f"[verify-turn] {status} ({len(receipt['commands_run'])} checks, "
            f"{len(receipt['changed_files'])} files, {receipt['elapsed_ms']}ms) -> {dest}",
            file=sys.stderr,
        )
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
