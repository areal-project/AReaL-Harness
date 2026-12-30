#!/usr/bin/env python3
"""Evaluate a complete merge diff against trusted base-branch policy for Fast-Lane eligibility."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import posixpath
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
FEATURE_ID_RE = re.compile(r"^[a-z][a-z0-9_-]*$")
HEX40_RE = re.compile(r"^[0-9a-f]{40}$")
DOMAIN_OP_REF_RE = re.compile(r"^domain\.([a-z_][a-z0-9_-]*)\.([a-zA-Z][a-zA-Z0-9_]*)$")
GENERATED_METHOD_RE = re.compile(r"""["'](domain\.[a-z_][a-z0-9_-]*\.[a-zA-Z][a-zA-Z0-9_]*)["']""")

GIT_REPO_LOCAL_ENV_VARS = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
)

JS_EXTENSIONS = frozenset({".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"})
STYLE_EXTENSIONS = frozenset({".ts", ".tsx", ".jsx"})
FORBIDDEN_PROTO_KEYS = frozenset({"__proto__", "constructor", "prototype"})
ALLOWED_REGISTRY_TOP_KEYS = frozenset({"schemaVersion", "features"})
ALLOWED_FEATURE_KEYS = frozenset(
    {"id", "enabled", "domains", "slots", "title", "description", "order"}
)
ALLOWED_SLOTS_KEYS = frozenset({"rightPaneTabs", "settingsSections", "commandActions"})
STYLE_METRICS = ("styles", "layoutNumbers", "overlaps")
LAYOUT_STYLE_PROP_RE = re.compile(
    r"^(?:gap|rowGap|columnGap|(?:min|max)(?:Width|Height)|width|height|top|right|bottom|left|"
    r"inset\w*|(?:padding|margin)\w*|border\w*(?:Width|Radius)|flexBasis)$"
)

RUST_POLICY_IDENTIFIERS = frozenset(
    {
        "DomainMethodSpec",
        "DomainMethodKind",
        "DomainScope",
        "DomainTargetScope",
        "DomainGrant",
        "DomainSurface",
        "kind",
        "scope",
        "target_scope",
        "grants",
        "required_grant",
        "surfaces",
        "Mutation",
        "Query",
        "Watch",
        "Subscribe",
        "HostScope",
        "ProjectScope",
        "NativeDesktopLoopback",
        "WebLoopback",
        "RemoteDirect",
        "RemoteRelay",
        "Observe",
        "Submit",
        "Interrupt",
        "Answer",
        "PauseTask",
        "Review",
        "Manage",
        "NativeOwnerOnly",
    }
)
RUST_HANDLER_TOKENS = frozenset({"fn", "async", "impl", "unsafe", "extern", "trait", "macro_rules"})
COMPOSITION_POLICY_KEYS = frozenset(
    {
        "kind",
        "scope",
        "targetScope",
        "target_scope",
        "grants",
        "requiredGrant",
        "required_grant",
        "surfaces",
    }
)


@dataclass(frozen=True)
class DiffRecord:
    source: str
    old_mode: str
    new_mode: str
    old_oid: str
    new_oid: str
    status: str
    old_path: str
    new_path: str


@dataclass(frozen=True)
class RustToken:
    kind: str
    text: str
    line: int


def _sanitized_git_env() -> dict[str, str]:
    env = dict(os.environ)
    for key in GIT_REPO_LOCAL_ENV_VARS:
        env.pop(key, None)
    env["GIT_TRACE2_EVENT"] = "0"
    return env


def _resolve_git_executable() -> str:
    direct_clt = Path("/Library/Developer/CommandLineTools/usr/bin/git")
    if direct_clt.is_file() and os.access(direct_clt, os.X_OK):
        return str(direct_clt)
    return "git"


GIT_BIN = _resolve_git_executable()


def _git(
    repo: Path,
    *args: str,
    check: bool = True,
    binary: bool = False,
) -> subprocess.CompletedProcess:
    return subprocess.run(
        [GIT_BIN, "--no-optional-locks", "-c", "core.quotePath=false", "-c", "gc.auto=0", *args],
        cwd=repo,
        env=_sanitized_git_env(),
        capture_output=True,
        text=not binary,
        check=check,
    )


def detect_default_base(repo: Path) -> str:
    configured = _git(repo, "config", "--get", "areal.ciBase", check=False)
    ci_base = (configured.stdout or "").strip() if configured.returncode == 0 else ""
    for candidate in (ci_base, "origin/main", "upstream-readonly/main", "main"):
        if not candidate:
            continue
        probe = _git(
            repo, "rev-parse", "--verify", "--quiet", f"{candidate}^{{commit}}", check=False
        )
        if probe.returncode == 0:
            return candidate
    raise ValueError("unable to detect default base ref; pass --base explicitly")


def resolve_commit(repo: Path, ref: str) -> str:
    proc = _git(repo, "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}", check=False)
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip() or f"exit {proc.returncode}"
        raise ValueError(f"unable to resolve commit {ref!r}: {detail}")
    sha = proc.stdout.strip()
    if not HEX40_RE.fullmatch(sha):
        raise ValueError(f"unexpected commit oid for {ref!r}: {sha!r}")
    return sha


def resolve_tree(repo: Path, ref: str) -> str:
    proc = _git(repo, "rev-parse", "--verify", "--end-of-options", f"{ref}^{{tree}}", check=False)
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip() or f"exit {proc.returncode}"
        raise ValueError(f"unable to resolve tree {ref!r}: {detail}")
    sha = proc.stdout.strip()
    if not HEX40_RE.fullmatch(sha):
        raise ValueError(f"unexpected tree oid for {ref!r}: {sha!r}")
    return sha


def worktree_is_dirty(repo: Path) -> bool:
    status = _git(
        repo, "status", "--porcelain=v1", "-z", "--untracked-files=normal", check=True, binary=True
    )
    return bool(status.stdout)


def parse_raw_diff_z(raw_bytes: bytes, source_label: str) -> list[DiffRecord]:
    if not raw_bytes:
        return []
    parts = raw_bytes.split(b"\0")
    if parts and parts[-1] == b"":
        parts.pop()
    records: list[DiffRecord] = []
    idx = 0
    while idx < len(parts):
        header = parts[idx].decode("utf-8", errors="surrogateescape")
        idx += 1
        if not header.startswith(":"):
            raise ValueError(f"malformed git raw diff header: {header!r}")
        fields = header[1:].split(" ")
        if len(fields) != 5:
            raise ValueError(f"unexpected git raw diff field count: {header!r}")
        old_mode, new_mode, old_oid, new_oid, status = fields
        if idx >= len(parts):
            raise ValueError(f"missing path in git raw diff entry: {header!r}")
        first_path = parts[idx].decode("utf-8", errors="surrogateescape")
        idx += 1
        if status.startswith(("R", "C")):
            if idx >= len(parts):
                raise ValueError(f"missing destination path for rename/copy: {header!r}")
            second_path = parts[idx].decode("utf-8", errors="surrogateescape")
            idx += 1
            old_path, new_path = first_path, second_path
        else:
            old_path = first_path
            new_path = first_path
        records.append(
            DiffRecord(
                source=source_label,
                old_mode=old_mode,
                new_mode=new_mode,
                old_oid=old_oid,
                new_oid=new_oid,
                status=status,
                old_path=old_path,
                new_path=new_path,
            )
        )
    return records


def _tree_blob_bytes(repo: Path, tree_or_commit: str, rel_path: str) -> bytes | None:
    proc = _git(repo, "cat-file", "-t", f"{tree_or_commit}:{rel_path}", check=False)
    if proc.returncode != 0 or proc.stdout.strip() != "blob":
        return None
    blob = _git(repo, "cat-file", "blob", f"{tree_or_commit}:{rel_path}", check=True, binary=True)
    return blob.stdout


def _tree_blob_text(repo: Path, tree_or_commit: str, rel_path: str) -> str | None:
    raw = _tree_blob_bytes(repo, tree_or_commit, rel_path)
    if raw is None:
        return None
    return raw.decode("utf-8")


def _list_tree_files(repo: Path, tree_or_commit: str, prefix: str) -> list[tuple[str, str]]:
    proc = _git(repo, "ls-tree", "-r", "-z", tree_or_commit, "--", prefix, check=False, binary=True)
    if proc.returncode != 0 or not proc.stdout:
        return []
    entries: list[tuple[str, str]] = []
    for raw_item in proc.stdout.split(b"\0"):
        if not raw_item:
            continue
        meta, _, path_bytes = raw_item.partition(b"\t")
        mode = meta.decode("ascii", errors="replace").split(" ", 1)[0]
        rel_path = path_bytes.decode("utf-8", errors="surrogateescape")
        entries.append((mode, rel_path))
    return entries


def tokenize_rust(source: str) -> list[RustToken]:
    """Tokenize Rust source while stripping nested block comments, line comments, and literals."""
    tokens: list[RustToken] = []
    n = len(source)
    i = 0
    line = 1

    def advance_raw_string(start: int, prefix_len: int) -> int:
        nonlocal line
        j = start + prefix_len
        hashes = 0
        while j < n and source[j] == "#":
            hashes += 1
            j += 1
        if j >= n or source[j] != '"':
            return -1
        j += 1
        closing = '"' + ("#" * hashes)
        end = source.find(closing, j)
        if end == -1:
            line += source.count("\n", j, n)
            return n
        line += source.count("\n", j, end + len(closing))
        return end + len(closing)

    while i < n:
        ch = source[i]
        if ch == "\n":
            line += 1
            i += 1
            continue
        if ch.isspace():
            i += 1
            continue
        if source.startswith("//", i):
            nl = source.find("\n", i + 2)
            if nl == -1:
                break
            i = nl
            continue
        if source.startswith("/*", i):
            depth = 1
            i += 2
            while i < n and depth > 0:
                if source.startswith("/*", i):
                    depth += 1
                    i += 2
                elif source.startswith("*/", i):
                    depth -= 1
                    i += 2
                else:
                    if source[i] == "\n":
                        line += 1
                    i += 1
            continue

        for raw_prefix in ("br", "cr", "r"):
            if source.startswith(raw_prefix, i):
                nxt = i + len(raw_prefix)
                if nxt < n and source[nxt] in ('"', "#"):
                    after = advance_raw_string(i, len(raw_prefix))
                    if after != -1:
                        tokens.append(RustToken("str", '""', line))
                        i = after
                        break
        else:
            if (ch in ("b", "c") and i + 1 < n and source[i + 1] == '"') or ch == '"':
                token_line = line
                i += 2 if ch in ("b", "c") else 1
                while i < n:
                    if source[i] == "\\":
                        if i + 1 < n and source[i + 1] == "\n":
                            line += 1
                        i += 2
                        continue
                    if source[i] == "\n":
                        line += 1
                    if source[i] == '"':
                        i += 1
                        break
                    i += 1
                tokens.append(RustToken("str", '""', token_line))
                continue

            if ch == "b" and i + 1 < n and source[i + 1] == "'":
                token_line = line
                i += 2
                while i < n and source[i] != "'":
                    if source[i] == "\\":
                        i += 2
                    else:
                        i += 1
                if i < n:
                    i += 1
                tokens.append(RustToken("char", "''", token_line))
                continue

            if ch == "'":
                # Distinguish char literal ('a', '\n', '\u{123}') from lifetime ('a, 'static).
                if i + 2 < n and source[i + 1] != "\\" and source[i + 2] == "'":
                    tokens.append(RustToken("char", "''", line))
                    i += 3
                    continue
                if i + 1 < n and source[i + 1] == "\\":
                    j = i + 2
                    while j < n and source[j] not in ("'", "\n"):
                        j += 1
                    if j < n and source[j] == "'":
                        tokens.append(RustToken("char", "''", line))
                        i = j + 1
                        continue
                j = i + 1
                while j < n and (source[j].isalnum() or source[j] == "_"):
                    j += 1
                tokens.append(RustToken("lifetime", source[i:j], line))
                i = j
                continue

            if (
                source.startswith("r#", i)
                and i + 2 < n
                and (source[i + 2].isalpha() or source[i + 2] == "_")
            ):
                j = i + 2
                while j < n and (source[j].isalnum() or source[j] == "_"):
                    j += 1
                tokens.append(RustToken("ident", source[i + 2 : j], line))
                i = j
                continue

            if ch.isalpha() or ch == "_":
                j = i + 1
                while j < n and (source[j].isalnum() or source[j] == "_"):
                    j += 1
                tokens.append(RustToken("ident", source[i:j], line))
                i = j
                continue

            if ch.isdigit():
                j = i + 1
                while j < n and (source[j].isalnum() or source[j] in ("_", ".")):
                    j += 1
                tokens.append(RustToken("num", source[i:j], line))
                i = j
                continue

            if source.startswith("::", i):
                tokens.append(RustToken("punct", "::", line))
                i += 2
                continue
            if source.startswith("->", i) or source.startswith("=>", i):
                tokens.append(RustToken("punct", source[i : i + 2], line))
                i += 2
                continue
            tokens.append(RustToken("punct", ch, line))
            i += 1
    return tokens


def _expand_use_tree(
    tokens: list[RustToken],
    start: int,
    prefix: tuple[str, ...],
) -> tuple[list[tuple[tuple[str, ...], str | None, int]], int]:
    """Parse a Rust use-tree starting at `start`, returning `[(segments, alias, line), ...]` and next index."""
    results: list[tuple[tuple[str, ...], str | None, int]] = []
    idx = start
    cur = list(prefix)
    line = tokens[start].line if start < len(tokens) else 1

    if idx < len(tokens) and tokens[idx].text == "::":
        idx += 1

    while idx < len(tokens):
        tok = tokens[idx]
        if tok.kind == "ident":
            cur.append(tok.text)
            line = tok.line
            idx += 1
            if idx < len(tokens) and tokens[idx].text == "::":
                idx += 1
                continue
            alias = None
            if idx < len(tokens) and tokens[idx].text == "as":
                idx += 1
                if idx < len(tokens) and (tokens[idx].kind == "ident" or tokens[idx].text == "_"):
                    alias = tokens[idx].text if tokens[idx].text != "_" else None
                    idx += 1
            if cur and cur[-1] == "self":
                effective = tuple(cur[:-1])
                default_alias = effective[-1] if effective else None
            else:
                effective = tuple(cur)
                default_alias = effective[-1] if effective else None
            results.append((effective, alias or default_alias, line))
            return results, idx

        if tok.text == "*":
            results.append(((*cur, "*"), None, tok.line))
            return results, idx + 1

        if tok.text == "{":
            idx += 1
            while idx < len(tokens) and tokens[idx].text != "}":
                if tokens[idx].text == ",":
                    idx += 1
                    continue
                sub_items, next_idx = _expand_use_tree(tokens, idx, tuple(cur))
                results.extend(sub_items)
                if next_idx <= idx:
                    idx += 1
                else:
                    idx = next_idx
                if idx < len(tokens) and tokens[idx].text == ",":
                    idx += 1
            if idx < len(tokens) and tokens[idx].text == "}":
                idx += 1
            return results, idx

        break

    if cur:
        results.append((tuple(cur), cur[-1], line))
    return results, idx


def _classify_forbidden_rust_segments(segments: tuple[str, ...]) -> tuple[str, str] | None:
    cleaned = tuple(seg for seg in segments if seg not in ("crate", "super", "self", "*"))
    if not cleaned:
        return None
    if "schedule_store" in segments or "ScheduleStore" in segments:
        return (
            "forbidden-schedule-store",
            f"domain code cannot reference ScheduleStore or schedule_store ({'::'.join(segments)})",
        )
    if segments[0] == "rusqlite" or "rusqlite" in cleaned[:1]:
        return (
            "forbidden-rusqlite",
            f"domain code cannot import or invoke rusqlite directly ({'::'.join(segments)})",
        )
    for pos in range(len(segments) - 1):
        head, nxt = segments[pos], segments[pos + 1]
        if head == "tokio" and nxt in ("fs", "process"):
            return (
                "forbidden-tokio-io",
                f"domain code cannot use tokio::{nxt} ({'::'.join(segments)})",
            )
        if head == "std" and nxt in ("fs", "process"):
            return (
                "forbidden-std-io",
                f"domain code cannot use std::{nxt} ({'::'.join(segments)})",
            )
    for pos in range(len(segments) - 2):
        if segments[pos] == "std" and segments[pos + 1] == "os" and "fs" in segments[pos + 2 :]:
            return (
                "forbidden-std-io",
                f"domain code cannot use std::os filesystem extensions ({'::'.join(segments)})",
            )
    return None


def scan_rust_forbidden_helpers(source: str, path: str = "<memory>") -> list[dict[str, object]]:
    """Statically reject forbidden Host store/IO helpers without executing code."""
    tokens = tokenize_rust(source)
    violations: list[dict[str, object]] = []
    seen: set[tuple[str, int, str]] = set()
    aliases: dict[str, tuple[str, ...]] = {}
    glob_prefixes: list[tuple[str, ...]] = []

    def record(rule: str, line: int, detail: str) -> None:
        key = (rule, line, detail)
        if key not in seen:
            seen.add(key)
            violations.append({"path": path, "line": line, "rule": rule, "message": detail})

    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if tok.kind == "ident" and tok.text == "extern":
            if (
                idx + 2 < len(tokens)
                and tokens[idx + 1].text == "crate"
                and tokens[idx + 2].kind == "ident"
            ):
                crate_name = tokens[idx + 2].text
                alias = crate_name
                end_idx = idx + 3
                if (
                    end_idx + 1 < len(tokens)
                    and tokens[end_idx].text == "as"
                    and tokens[end_idx + 1].kind == "ident"
                ):
                    alias = tokens[end_idx + 1].text
                    end_idx += 2
                aliases[alias] = (crate_name,)
                hit = _classify_forbidden_rust_segments((crate_name,))
                if hit is not None:
                    record(hit[0], tok.line, hit[1])
                idx = end_idx
                continue

        if tok.kind == "ident" and tok.text == "use":
            expanded, next_idx = _expand_use_tree(tokens, idx + 1, ())
            for segs, alias, use_line in expanded:
                resolved = segs
                if segs and segs[0] in aliases:
                    resolved = aliases[segs[0]] + segs[1:]
                if alias:
                    aliases[alias] = resolved
                if len(resolved) >= 2 and resolved[-1] == "*":
                    prefix = resolved[:-1]
                    if prefix not in glob_prefixes:
                        glob_prefixes.append(prefix)
                hit = _classify_forbidden_rust_segments(resolved)
                if hit is not None:
                    record(hit[0], use_line, hit[1])
            idx = max(next_idx, idx + 1)
            continue
        idx += 1

    idx = 0
    while idx < len(tokens):
        if tokens[idx].text == "::" and idx + 1 < len(tokens) and tokens[idx + 1].kind == "ident":
            idx += 1
        if tokens[idx].kind != "ident":
            idx += 1
            continue
        chain = [tokens[idx].text]
        chain_line = tokens[idx].line
        j = idx + 1
        while j + 1 < len(tokens) and tokens[j].text == "::":
            if tokens[j + 1].kind == "ident":
                chain.append(tokens[j + 1].text)
                j += 2
                continue
            if tokens[j + 1].text == "<":
                # Skip turbofish `::<...>` so `ScheduleStore::<T>::open` still resolves as `ScheduleStore::open`.
                depth = 1
                k = j + 2
                while k < len(tokens) and depth > 0:
                    if tokens[k].text == "<":
                        depth += 1
                    elif tokens[k].text == ">":
                        depth -= 1
                    k += 1
                if k + 1 < len(tokens) and tokens[k].text == "::" and tokens[k + 1].kind == "ident":
                    chain.append(tokens[k + 1].text)
                    j = k + 2
                    continue
            break

        segs = tuple(chain)
        resolved = aliases[segs[0]] + segs[1:] if segs[0] in aliases else segs
        candidates = [segs, resolved, *((*gp, *segs) for gp in glob_prefixes)]
        for candidate in candidates:
            hit = _classify_forbidden_rust_segments(candidate)
            if hit is not None:
                record(hit[0], chain_line, hit[1])
        idx = j

    return violations


def inspect_rust_domain_fast_lane_disqualifiers(source: str, path: str) -> list[str]:
    """Identify handwritten Rust handlers, DDL, or domain method-policy tokens."""
    tokens = tokenize_rust(source)
    reasons: set[str] = set()
    for tok in tokens:
        if tok.kind == "ident":
            if tok.text in RUST_HANDLER_TOKENS:
                reasons.add(f"handwritten-rust-handler:{path}:{tok.line}:{tok.text}")
            if tok.text in RUST_POLICY_IDENTIFIERS:
                reasons.add(f"domain-method-policy-change:{path}:{tok.line}:{tok.text}")
    if re.search(r"\b(?:CREATE|ALTER|DROP)\s+TABLE\b", source, flags=re.IGNORECASE):
        reasons.add(f"storage-table-ddl:{path}")
    return sorted(reasons)


JS_TOKEN_RE = re.compile(
    r"""\s+|//[^\n]*|/\*[\s\S]*?(?:\*/|\Z)|"(?:\\[\s\S]|[^"\\\n])*"|"""
    r"""'(?:\\[\s\S]|[^'\\\n])*'|[\w$]+|=>|\?\?|\|\||&&|[!=]==?|[<>]=?|\+\+|--|\.\.\.|."""
)
JS_TEMPLATE_PART_RE = re.compile(r"(?:\\[\s\S]|[^`\\$]|\$(?!\{))*(?:`|\$\{|\Z)")
JS_REGEXP_LITERAL_RE = re.compile(r"/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+/[a-zA-Z]*")
JS_REGEX_PREFIX_TOKENS = frozenset(
    {
        "",
        "=",
        "(",
        ":",
        ",",
        "return",
        "[",
        "!",
        ";",
        "=>",
        "{",
        "}",
        "?",
        "&&",
        "||",
        "??",
        "+",
        "-",
        "*",
        "%",
        "&",
        "|",
        "^",
        "~",
        "<",
        ">",
        "<=",
        ">=",
        "==",
        "!=",
        "===",
        "!==",
        "typeof",
        "void",
        "delete",
        "throw",
        "case",
        "in",
        "of",
        "yield",
        "await",
    }
)
JS_TRIPLE_SLASH_REF_RE = re.compile(
    r"""///\s*<reference\s+(?:types|path)\s*=\s*["']([^"']+)["']""",
    flags=re.IGNORECASE,
)


def _js_tokens_with_lines(source: str) -> list[tuple[str, int]]:
    """Tokenize JS/TS handling regex literals (so quotes inside `/.../` do not swallow code) and `${...}` templates."""
    toks: list[tuple[str, int]] = []
    pos = 0
    line = 1
    prev = ""
    interpolation: list[int] = []
    n = len(source)

    while pos < n:
        start = pos
        m = JS_TOKEN_RE.match(source, start)
        if m is None:
            if source[pos] == "\n":
                line += 1
            pos += 1
            continue
        tok = m.group(0)
        tok_line = line
        pos = m.end()
        if tok.isspace() or tok.startswith(("//", "/*")):
            line += tok.count("\n")
            continue
        if tok == "/" and prev in JS_REGEX_PREFIX_TOKENS:
            rx = JS_REGEXP_LITERAL_RE.match(source, start)
            if rx is not None:
                pos = rx.end()
                line += rx.group(0).count("\n")
                tok = "<regexp>"
                toks.append((tok, tok_line))
                prev = tok
                continue
        if tok == "`" or (tok == "}" and interpolation and interpolation[-1] == 0):
            was_backtick = tok == "`"
            if tok == "}":
                interpolation.pop()
            part = JS_TEMPLATE_PART_RE.match(source, pos)
            part_text = part.group(0) if part is not None else ""
            pos = part.end() if part is not None else pos
            line += part_text.count("\n")
            if part_text.endswith("${"):
                interpolation.append(0)
                tok = "${"
            elif was_backtick:
                tok = source[start:pos]
            else:
                tok = "`"
        else:
            line += tok.count("\n")
            if interpolation:
                interpolation[-1] += (tok == "{") - (tok == "}")
        toks.append((tok, tok_line))
        prev = tok

    return toks


def _unquote_js_string(token: str) -> str | None:
    if len(token) >= 2 and token[0] in ('"', "'", "`") and token[-1] == token[0]:
        body = token[1:-1]
        if token[0] == "`" and "${" in body:
            return None
        return bytes(body, "utf-8").decode("unicode_escape", errors="replace")
    return None


def _eval_js_string_expr(tokens: list[str], bindings: dict[str, str]) -> str | None:
    cleaned = [t for t in tokens if t not in ("(", ")")]
    if not cleaned:
        return None
    parts: list[list[str]] = [[]]
    for tok in cleaned:
        if tok == "+":
            parts.append([])
        else:
            parts[-1].append(tok)
    out: list[str] = []
    for part in parts:
        if len(part) != 1:
            return None
        atom = part[0]
        lit = _unquote_js_string(atom)
        if lit is not None:
            out.append(lit)
        elif atom in bindings:
            out.append(bindings[atom])
        else:
            return None
    return "".join(out)


def extract_js_imports(source: str) -> tuple[list[tuple[str, int]], list[str]]:
    """Extract all static, dynamic, require, and triple-slash module specifiers from JS/TS source."""
    imports: list[tuple[str, int]] = []
    unresolved_dynamic: list[str] = []

    for match in JS_TRIPLE_SLASH_REF_RE.finditer(source):
        line = source.count("\n", 0, match.start()) + 1
        imports.append((match.group(1), line))

    toks = _js_tokens_with_lines(source)

    bindings: dict[str, str] = {}
    i = 0
    while i + 3 < len(toks):
        if toks[i][0] == "const" and re.fullmatch(r"[\w$]+", toks[i + 1][0]):
            name = toks[i + 1][0]
            j = i + 2
            if toks[j][0] == ":":
                while j < len(toks) and toks[j][0] not in ("=", ";"):
                    j += 1
            if j < len(toks) and toks[j][0] == "=":
                k = j + 1
                expr: list[str] = []
                while k < len(toks) and toks[k][0] not in (";", ","):
                    expr.append(toks[k][0])
                    k += 1
                folded = _eval_js_string_expr(expr, bindings)
                if folded is not None and name not in bindings:
                    bindings[name] = folded
                i = k + 1
                continue
        i += 1

    n = len(toks)
    for idx, (word, tok_line) in enumerate(toks):
        if word == "from" and idx + 1 < n:
            spec = _unquote_js_string(toks[idx + 1][0])
            if spec is not None:
                imports.append((spec, tok_line))
        elif word == "import" and idx + 1 < n:
            nxt = toks[idx + 1][0]
            direct = _unquote_js_string(nxt)
            if direct is not None:
                imports.append((direct, tok_line))
            elif nxt == "(":
                depth = 1
                k = idx + 2
                arg_toks: list[str] = []
                while k < n and depth > 0:
                    if toks[k][0] == "(":
                        depth += 1
                    elif toks[k][0] == ")":
                        depth -= 1
                        if depth == 0:
                            break
                    elif depth == 1 and toks[k][0] == ",":
                        break
                    if depth >= 1:
                        arg_toks.append(toks[k][0])
                    k += 1
                folded = _eval_js_string_expr(arg_toks, bindings)
                if folded is not None:
                    imports.append((folded, tok_line))
                else:
                    unresolved_dynamic.append(f"line {tok_line}: non-literal dynamic import()")
        elif word == "require" and idx + 1 < n and toks[idx + 1][0] == "(":
            if idx == 0 or toks[idx - 1][0] != ".":
                k = idx + 2
                arg_toks = []
                depth = 1
                while k < n and depth > 0:
                    if toks[k][0] == "(":
                        depth += 1
                    elif toks[k][0] == ")":
                        depth -= 1
                        if depth == 0:
                            break
                    if depth >= 1:
                        arg_toks.append(toks[k][0])
                    k += 1
                folded = _eval_js_string_expr(arg_toks, bindings)
                if folded is not None:
                    imports.append((folded, tok_line))
                else:
                    unresolved_dynamic.append(f"line {tok_line}: non-literal require()")

    return imports, unresolved_dynamic


def scan_nsh_feature_imports(source: str, rel_path: str) -> tuple[list[dict[str, object]], bool]:
    """Scan a `clients/nsh/features/**` file for forbidden imports and domain-transport usage."""
    imports, unresolved = extract_js_imports(source)
    violations: list[dict[str, object]] = []
    uses_domains = False
    file_dir = posixpath.dirname(rel_path)

    for msg in unresolved:
        violations.append(
            {
                "path": rel_path,
                "line": 1,
                "rule": "forbidden-dynamic-import-in-feature",
                "message": f"feature module cannot use unanalyzable dynamic import ({msg})",
            }
        )

    for spec, line in imports:
        normalized_spec = spec.strip()
        resolved = (
            posixpath.normpath(posixpath.join(file_dir, normalized_spec))
            if normalized_spec.startswith(".")
            else normalized_spec
        )
        if (
            normalized_spec == "areal-nsh-native"
            or normalized_spec.startswith("areal-nsh-native/")
            or "areal-nsh-native" in normalized_spec
            or resolved.startswith("clients/nsh/ext")
            or "/ext/" in f"/{normalized_spec}/"
            or normalized_spec.startswith("ext/")
        ):
            violations.append(
                {
                    "path": rel_path,
                    "line": line,
                    "rule": "forbidden-areal-nsh-native-import",
                    "message": f"feature file cannot import areal-nsh-native or ext ({spec!r})",
                }
            )
        if (
            resolved.startswith("clients/nsh/transports")
            or normalized_spec == "transports"
            or normalized_spec.startswith("transports/")
            or "/transports/" in normalized_spec
            or normalized_spec.endswith("/transports")
        ):
            violations.append(
                {
                    "path": rel_path,
                    "line": line,
                    "rule": "forbidden-feature-transport-import",
                    "message": f"feature file cannot import transports directly ({spec!r})",
                }
            )
        if (
            "domainTransport" in normalized_spec
            or "generated/domains" in normalized_spec
            or resolved.startswith("clients/nsh/generated/domains")
            or resolved == "clients/nsh/shared/domainTransport"
            or resolved == "clients/nsh/shared/domainTransport.ts"
        ):
            uses_domains = True

    if re.search(r"""["']domain\.[a-z_][a-z0-9_-]*\.[a-zA-Z]""", source):
        uses_domains = True

    return violations, uses_domains


def measure_jsx_styles(source: str) -> dict[str, int]:
    """Measure JSX inline `style={{ ... }}` metrics matching `clients/nsh/verification/style.mjs`."""
    counts = {"styles": 0, "layoutNumbers": 0, "overlaps": 0}
    tag_re = re.compile(r"<([A-Za-z][\w.-]*)\b", flags=re.MULTILINE)
    pos = 0
    n = len(source)

    def skip_balanced_braces(start: int) -> tuple[str, int]:
        depth = 1
        j = start + 1
        while j < n and depth > 0:
            c = source[j]
            if c in ('"', "'", "`"):
                quote = c
                j += 1
                while j < n:
                    if source[j] == "\\":
                        j += 2
                        continue
                    if source[j] == quote:
                        j += 1
                        break
                    j += 1
                continue
            if source.startswith("//", j):
                nl = source.find("\n", j + 2)
                j = n if nl == -1 else nl + 1
                continue
            if source.startswith("/*", j):
                end_c = source.find("*/", j + 2)
                j = n if end_c == -1 else end_c + 2
                continue
            if c == "{":
                depth += 1
            elif c == "}":
                depth -= 1
            j += 1
        return source[start + 1 : max(start + 1, j - 1)], j

    def skip_balanced_angles(start: int) -> int:
        depth = 1
        j = start + 1
        while j < n and depth > 0:
            c = source[j]
            if c in ('"', "'", "`"):
                quote = c
                j += 1
                while j < n:
                    if source[j] == "\\":
                        j += 2
                        continue
                    if source[j] == quote:
                        j += 1
                        break
                    j += 1
                continue
            if source.startswith("=>", j):
                j += 2
                continue
            if source.startswith("//", j):
                nl = source.find("\n", j + 2)
                j = n if nl == -1 else nl + 1
                continue
            if source.startswith("/*", j):
                end_c = source.find("*/", j + 2)
                j = n if end_c == -1 else end_c + 2
                continue
            if c == "<":
                depth += 1
            elif c == ">":
                depth -= 1
            j += 1
        return j

    while pos < n:
        m = tag_re.search(source, pos)
        if m is None:
            break
        if m.start() > 0 and source[m.start() - 1] == "/":
            pos = m.end()
            continue
        j = m.end()
        while j < n and source[j].isspace():
            j += 1
        if j < n and source[j] == "<":
            j = skip_balanced_angles(j)
        has_class = False
        style_exprs: list[str] = []
        while j < n:
            if source[j].isspace():
                j += 1
                continue
            if source.startswith("/>", j):
                j += 2
                break
            if source[j] == ">":
                j += 1
                break
            if source[j] == "{":
                _, j = skip_balanced_braces(j)
                continue
            attr_m = re.match(r"([A-Za-z_:][\w:.-]*)", source[j:])
            if not attr_m:
                j += 1
                continue
            attr_name = attr_m.group(1)
            j += len(attr_name)
            while j < n and source[j].isspace():
                j += 1
            if attr_name in ("class", "classList"):
                has_class = True
            if j < n and source[j] == "=":
                j += 1
                while j < n and source[j].isspace():
                    j += 1
                if j < n and source[j] == "{":
                    expr, j = skip_balanced_braces(j)
                    if attr_name == "style":
                        style_exprs.append(expr)
                elif j < n and source[j] in ('"', "'"):
                    q = source[j]
                    j += 1
                    while j < n and source[j] != q:
                        j += 2 if source[j] == "\\" else 1
                    j += 1
        for expr in style_exprs:
            counts["styles"] += 1
            if has_class:
                counts["overlaps"] += 1
            for prop_m in re.finditer(
                r"\b([A-Za-z_]\w*)\s*:\s*(-?(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?))\b",
                expr,
            ):
                if LAYOUT_STYLE_PROP_RE.fullmatch(prop_m.group(1)):
                    counts["layoutNumbers"] += 1
        pos = max(j, m.end() + 1)
    return counts


def _validate_json_no_duplicate_or_proto_keys(raw_text: str) -> object:
    def hook(pairs: list[tuple[str, object]]) -> dict[str, object]:
        obj: dict[str, object] = {}
        for k, v in pairs:
            if k in FORBIDDEN_PROTO_KEYS:
                raise ValueError(f"forbidden key {k!r} in JSON manifest")
            if k in obj:
                raise ValueError(f"duplicate key {k!r} in JSON manifest")
            obj[k] = v
        return obj

    return json.loads(raw_text, object_pairs_hook=hook)


def _normalize_registry_features(doc: object) -> tuple[dict[str, object], dict[str, object]]:
    if not isinstance(doc, dict):
        raise ValueError("registry.json root must be a JSON object")
    unknown_top = set(doc) - ALLOWED_REGISTRY_TOP_KEYS
    if unknown_top:
        raise ValueError(f"registry.json contains unexpected top-level keys: {sorted(unknown_top)}")
    if doc.get("schemaVersion") != 1:
        raise ValueError("registry.json must declare schemaVersion: 1")
    raw_features = doc.get("features")
    features_by_id: dict[str, object] = {}
    if isinstance(raw_features, dict):
        for feat_id, entry in raw_features.items():
            if not isinstance(feat_id, str) or not FEATURE_ID_RE.fullmatch(feat_id):
                raise ValueError(f"invalid feature id in registry.json: {feat_id!r}")
            features_by_id[feat_id] = entry
    elif isinstance(raw_features, list):
        for entry in raw_features:
            if not isinstance(entry, dict) or not isinstance(entry.get("id"), str):
                raise ValueError("list-form registry.json entries must be objects with string id")
            feat_id = entry["id"]
            if not FEATURE_ID_RE.fullmatch(feat_id) or feat_id in features_by_id:
                raise ValueError(f"invalid or duplicate feature id in registry.json: {feat_id!r}")
            features_by_id[feat_id] = entry
    else:
        raise ValueError("registry.json features must be an object map or list")
    meta = {k: v for k, v in doc.items() if k != "features"}
    return meta, features_by_id


def _validate_data_only_feature_entry(feat_id: str, entry: object) -> list[str]:
    errors: list[str] = []
    if not isinstance(entry, dict):
        return [f"registry entry for {feat_id!r} must be a JSON object"]
    extra_keys = set(entry) - ALLOWED_FEATURE_KEYS
    if extra_keys:
        errors.append(f"registry entry for {feat_id!r} has disallowed keys: {sorted(extra_keys)}")
    if "id" in entry and entry["id"] != feat_id:
        errors.append(f"registry entry id {entry['id']!r} does not match {feat_id!r}")
    if "enabled" in entry and not isinstance(entry["enabled"], bool):
        errors.append("registry entry enabled must be boolean")
    if "domains" in entry:
        domains = entry["domains"]
        if not isinstance(domains, list) or any(
            not isinstance(d, str) or not re.fullmatch(r"_[a-z0-9_]+|[a-z][a-z0-9_-]*", d)
            for d in domains
        ):
            errors.append("registry entry domains must be a list of valid domain identifiers")
    if "slots" in entry:
        slots = entry["slots"]
        if not isinstance(slots, dict):
            errors.append("registry entry slots must be an object")
        else:
            bad_slot_keys = set(slots) - ALLOWED_SLOTS_KEYS
            if bad_slot_keys:
                errors.append(
                    f"registry entry slots has disallowed slot types: {sorted(bad_slot_keys)}"
                )
            for slot_key, slot_items in slots.items():
                if not isinstance(slot_items, list):
                    errors.append(f"registry slots.{slot_key} must be a list")

    def walk_value(val: object, trail: str) -> None:
        if isinstance(val, dict):
            for k, v in val.items():
                if k in FORBIDDEN_PROTO_KEYS:
                    errors.append(f"{trail}: forbidden key {k!r}")
                walk_value(v, f"{trail}.{k}")
        elif isinstance(val, list):
            for idx, item in enumerate(val):
                walk_value(item, f"{trail}[{idx}]")
        elif isinstance(val, str):
            if ".." in val.replace("\\", "/").split("/"):
                errors.append(f"{trail}: path traversal forbidden in {val!r}")
            if "areal-nsh-native" in val or "transports/" in val or "/transports" in val:
                errors.append(f"{trail}: forbidden native/transport reference in {val!r}")
            if re.search(
                r"(?:=>|\bfunction\s*\(|\beval\s*\(|^(?:https?|file|javascript|data):)", val, re.I
            ):
                errors.append(
                    f"{trail}: executable or external URI expression forbidden in {val!r}"
                )
            if val.startswith(("features/", "./features/", "clients/nsh/features/")):
                norm = posixpath.normpath(val).removeprefix("clients/nsh/")
                if not norm.startswith(f"features/{feat_id}/"):
                    errors.append(f"{trail}: path {val!r} escapes features/{feat_id}/")
        elif val is not None and not isinstance(val, (int, float, bool)):
            errors.append(f"{trail}: unsupported value type {type(val).__name__}")

    walk_value(entry, f"features.{feat_id}")
    return errors


def render_declarative_composition_ts(composition: dict[str, object]) -> str:
    """Render deterministic TypeScript output for a validated declarative composition manifest."""
    feat = composition["feature"]
    steps = composition["steps"]
    if not isinstance(feat, str) or not isinstance(steps, list):
        raise ValueError("invalid declarative composition structure")
    canonical_json = json.dumps(
        {"schemaVersion": 1, "feature": feat, "steps": steps},
        separators=(",", ":"),
        sort_keys=True,
    )
    digest = hashlib.sha256(canonical_json.encode("utf-8")).hexdigest()
    lines = [
        f"// @generated declarative-domain-composition sha256:{digest}",
        f'export const DOMAIN_COMPOSITION_FEATURE = "{feat}" as const;',
        "export const DOMAIN_COMPOSITION_STEPS = [",
    ]
    for step in steps:
        if not isinstance(step, dict):
            raise ValueError("composition step must be an object")
        step_id = step["id"]
        op = step["operation"]
        lines.append(f'  {{ id: "{step_id}", operation: "{op}" }},')
    lines.append("] as const;")
    lines.append("")
    return "\n".join(lines)


def _discover_base_reviewed_operations(repo: Path, base_sha: str) -> set[str]:
    """Collect domain operations `domain.<domain>.<method>` already reviewed on trusted `base_sha`."""
    reviewed: set[str] = set()
    for _, rel_path in _list_tree_files(repo, base_sha, "clients/nsh/generated/domains"):
        if not rel_path.endswith(".ts"):
            continue
        text = _tree_blob_text(repo, base_sha, rel_path) or ""
        for m in GENERATED_METHOD_RE.finditer(text):
            reviewed.add(m.group(1))

    catalog_text = _tree_blob_text(repo, base_sha, "schemas/domains-v1.json")
    if catalog_text:
        try:
            catalog = json.loads(catalog_text)
            if isinstance(catalog, dict) and isinstance(catalog.get("operations"), list):
                for op in catalog["operations"]:
                    if isinstance(op, str) and DOMAIN_OP_REF_RE.fullmatch(op):
                        reviewed.add(op)
                    elif isinstance(op, dict) and isinstance(op.get("method"), str):
                        if DOMAIN_OP_REF_RE.fullmatch(op["method"]):
                            reviewed.add(op["method"])
        except ValueError:
            pass
    return reviewed


def _validate_declarative_composition(
    repo: Path,
    base_sha: str,
    target_tree: str,
    feat_id: str,
    comp_path: str,
    gen_touched: bool,
) -> list[str]:
    errors: list[str] = []
    comp_text = _tree_blob_text(repo, target_tree, comp_path)
    if comp_text is None:
        return [f"deleted-or-missing-composition:{comp_path}"]
    try:
        doc = _validate_json_no_duplicate_or_proto_keys(comp_text)
    except ValueError as exc:
        return [f"invalid-composition-json:{comp_path}:{exc}"]
    if not isinstance(doc, dict):
        return [f"invalid-composition-root:{comp_path}"]
    allowed_keys = {"schemaVersion", "feature", "steps"}
    extra = set(doc) - allowed_keys
    if extra:
        if extra & COMPOSITION_POLICY_KEYS:
            errors.append(
                f"composition-policy-override:{comp_path}:{sorted(extra & COMPOSITION_POLICY_KEYS)}"
            )
        else:
            errors.append(f"composition-unknown-keys:{comp_path}:{sorted(extra)}")
    if doc.get("schemaVersion") != 1 or doc.get("feature") != feat_id:
        errors.append(f"composition-feature-mismatch:{comp_path}")
    steps = doc.get("steps")
    if not isinstance(steps, list) or not steps:
        errors.append(f"composition-empty-steps:{comp_path}")
        return errors

    reviewed_ops = _discover_base_reviewed_operations(repo, base_sha)
    seen_step_ids: set[str] = set()
    for idx, step in enumerate(steps):
        if not isinstance(step, dict):
            errors.append(f"composition-invalid-step:{comp_path}:{idx}")
            continue
        bad_step_keys = set(step) - {"id", "operation"}
        if bad_step_keys:
            if bad_step_keys & COMPOSITION_POLICY_KEYS:
                errors.append(f"composition-policy-override:{comp_path}:step[{idx}]")
            else:
                errors.append(
                    f"composition-step-unknown-keys:{comp_path}:step[{idx}]:{sorted(bad_step_keys)}"
                )
        step_id = step.get("id")
        op = step.get("operation")
        if (
            not isinstance(step_id, str)
            or not re.fullmatch(r"[a-z][a-zA-Z0-9_-]*", step_id)
            or step_id in seen_step_ids
        ):
            errors.append(f"composition-invalid-step-id:{comp_path}:step[{idx}]")
        else:
            seen_step_ids.add(step_id)
        if not isinstance(op, str) or not DOMAIN_OP_REF_RE.fullmatch(op):
            errors.append(f"composition-invalid-operation:{comp_path}:step[{idx}]")
        elif op not in reviewed_ops:
            errors.append(f"unreviewed-operation-in-composition:{op}")

    gen_path = f"clients/nsh/generated/domains/{feat_id}.ts"
    actual_gen = _tree_blob_text(repo, target_tree, gen_path)
    if actual_gen is None:
        errors.append(f"missing-generated-output:{gen_path}")
    elif not errors:
        expected_gen = render_declarative_composition_ts(doc)
        if actual_gen != expected_gen:
            errors.append(f"non-exact-generated-output:{gen_path}")
    elif gen_touched and actual_gen is None:
        errors.append(f"missing-generated-output:{gen_path}")
    return errors


def _check_style_budget_against_base(
    repo: Path,
    base_sha: str,
    target_tree: str,
    feat_id: str | None,
    budget_file_touched: bool,
    touched_nsh_style_files: list[str],
) -> tuple[bool, list[str]]:
    errors: list[str] = []
    base_raw = _tree_blob_text(repo, base_sha, "clients/nsh/verification/style-budget.json")
    head_raw = _tree_blob_text(repo, target_tree, "clients/nsh/verification/style-budget.json")

    base_budget: dict[str, object] | None = None
    if base_raw is not None:
        try:
            parsed = json.loads(base_raw)
            if isinstance(parsed, dict):
                base_budget = parsed
        except ValueError:
            base_budget = None

    if budget_file_touched:
        if base_budget is None or head_raw is None:
            errors.append("style-budget-missing-or-deleted")
        else:
            try:
                head_budget = json.loads(head_raw)
            except ValueError as exc:
                errors.append(f"style-budget-invalid-json:{exc}")
                head_budget = None
            if isinstance(head_budget, dict):
                for metric in STYLE_METRICS:
                    b_val = base_budget.get(metric)
                    h_val = head_budget.get(metric)
                    if not isinstance(b_val, int) or not isinstance(h_val, int):
                        errors.append(f"style-budget-invalid-metric:{metric}")
                    elif h_val > b_val:
                        errors.append(f"style-budget-ceiling-increase:{metric}:{b_val}->{h_val}")
                b_feats = (
                    base_budget.get("features")
                    if isinstance(base_budget.get("features"), dict)
                    else {}
                )
                h_feats = (
                    head_budget.get("features")
                    if isinstance(head_budget.get("features"), dict)
                    else {}
                )
                for f_name, h_entry in h_feats.items():
                    b_entry = b_feats.get(f_name, {"styles": 0, "layoutNumbers": 0, "overlaps": 0})
                    if not isinstance(h_entry, dict) or not isinstance(b_entry, dict):
                        errors.append(f"style-budget-invalid-feature-entry:{f_name}")
                        continue
                    for metric in STYLE_METRICS:
                        b_v = b_entry.get(metric, 0)
                        h_v = h_entry.get(metric, 0)
                        if not isinstance(b_v, int) or not isinstance(h_v, int) or h_v > b_v:
                            errors.append(
                                f"style-budget-ceiling-increase:features.{f_name}.{metric}:{b_v}->{h_v}"
                            )

    if feat_id and touched_nsh_style_files and base_budget is not None:
        b_feats = (
            base_budget.get("features") if isinstance(base_budget.get("features"), dict) else None
        )
        if b_feats is not None:
            feat_ceiling = b_feats.get(feat_id, {"styles": 0, "layoutNumbers": 0, "overlaps": 0})
        else:
            # Measure existing feature files on base_sha (0/0/0 for net-new features).
            feat_ceiling = {"styles": 0, "layoutNumbers": 0, "overlaps": 0}
            for _, rel_path in _list_tree_files(repo, base_sha, f"clients/nsh/features/{feat_id}"):
                if (
                    Path(rel_path).suffix in STYLE_EXTENSIONS
                    and not rel_path.endswith(".d.ts")
                    and ".test." not in rel_path
                ):
                    src = _tree_blob_text(repo, base_sha, rel_path) or ""
                    m_counts = measure_jsx_styles(src)
                    for metric in STYLE_METRICS:
                        feat_ceiling[metric] += m_counts[metric]

        head_feat_counts = {"styles": 0, "layoutNumbers": 0, "overlaps": 0}
        for _, rel_path in _list_tree_files(repo, target_tree, f"clients/nsh/features/{feat_id}"):
            if (
                Path(rel_path).suffix in STYLE_EXTENSIONS
                and not rel_path.endswith(".d.ts")
                and ".test." not in rel_path
                and "/tests/" not in rel_path
            ):
                src = _tree_blob_text(repo, target_tree, rel_path) or ""
                m_counts = measure_jsx_styles(src)
                for metric in STYLE_METRICS:
                    head_feat_counts[metric] += m_counts[metric]

        if isinstance(feat_ceiling, dict):
            for metric in STYLE_METRICS:
                limit = feat_ceiling.get(metric, 0)
                if isinstance(limit, int) and head_feat_counts[metric] > limit:
                    errors.append(
                        f"style-budget-ceiling-increase:measured.{feat_id}.{metric}:{head_feat_counts[metric]}>{limit}"
                    )

    return (len(errors) == 0), errors


def verify_probe_receipts(
    receipt_paths: list[Path],
    *,
    expected_head_sha: str,
    expected_tree_sha: str,
    applicable_surfaces: list[str],
) -> dict[str, object]:
    """Verify SHA-bound non-empty executed probe counts across all applicable surfaces."""
    errors: list[str] = []
    merged_surfaces: dict[str, dict[str, object]] = {}

    if not receipt_paths:
        return {
            "verified": False,
            "requiredSurfaces": applicable_surfaces,
            "surfaces": {},
            "errors": ["missing-probe-receipt"],
        }

    for r_path in receipt_paths:
        if r_path.is_symlink() or not r_path.is_file():
            errors.append(f"invalid-receipt-file:{r_path}")
            continue
        try:
            payload = json.loads(r_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            errors.append(f"malformed-receipt-json:{r_path}:{exc}")
            continue
        if not isinstance(payload, dict) or payload.get("schemaVersion") != 1:
            errors.append(f"invalid-receipt-schema-version:{r_path}")
            continue
        if payload.get("headSha") != expected_head_sha:
            errors.append(
                f"receipt-sha-mismatch:{r_path}:expected={expected_head_sha}:actual={payload.get('headSha')}"
            )
            continue
        if "treeSha" in payload and payload.get("treeSha") != expected_tree_sha:
            errors.append(
                f"receipt-tree-sha-mismatch:{r_path}:expected={expected_tree_sha}:actual={payload.get('treeSha')}"
            )
            continue
        if payload.get("worktreeDirty") is not False:
            errors.append(f"receipt-dirty-worktree:{r_path}")
            continue
        if payload.get("status") != "passed":
            errors.append(f"receipt-status-not-passed:{r_path}:{payload.get('status')}")
            continue
        surfaces = payload.get("surfaces")
        if not isinstance(surfaces, dict):
            errors.append(f"receipt-missing-surfaces:{r_path}")
            continue
        for surf_name, surf_data in surfaces.items():
            if not isinstance(surf_data, dict):
                errors.append(f"receipt-invalid-surface:{surf_name}")
                continue
            merged_surfaces[surf_name] = surf_data

    for req_surface in applicable_surfaces:
        surf = merged_surfaces.get(req_surface)
        if surf is None:
            errors.append(f"missing-surface-probe:{req_surface}")
            continue
        status = surf.get("status")
        executed = surf.get("executed")
        passed = surf.get("passed")
        failed = surf.get("failed", 0)
        skipped = surf.get("skipped", 0)
        probes = surf.get("probes")
        if status != "passed":
            errors.append(f"surface-not-passed:{req_surface}:{status}")
        if not isinstance(executed, int) or isinstance(executed, bool) or executed < 1:
            errors.append(f"empty-probe-count:{req_surface}:{executed}")
        if not isinstance(passed, int) or isinstance(passed, bool) or passed != executed:
            errors.append(f"probe-pass-count-mismatch:{req_surface}:{passed}!={executed}")
        if not isinstance(failed, int) or isinstance(failed, bool) or failed != 0:
            errors.append(f"failed-probes-present:{req_surface}:{failed}")
        if not isinstance(skipped, int) or isinstance(skipped, bool) or skipped != 0:
            errors.append(f"skipped-probes-forbidden:{req_surface}:{skipped}")
        if (
            not isinstance(probes, list)
            or not probes
            or any(not isinstance(p, str) or not p.strip() for p in probes)
            or len(set(probes)) != len(probes)
            or (isinstance(executed, int) and len(probes) != executed)
        ):
            errors.append(f"invalid-probe-list:{req_surface}")

    return {
        "verified": len(errors) == 0,
        "requiredSurfaces": applicable_surfaces,
        "surfaces": merged_surfaces,
        "errors": errors,
    }


def classify_merge_diff(
    repo: Path,
    *,
    base_ref: str | None = None,
    head_ref: str = "HEAD",
    receipt_paths: list[Path] | None = None,
    allow_dirty_worktree: bool = False,
) -> dict[str, object]:
    """Evaluate complete `base..head` merge diff and return structured classification verdict."""
    repo = repo.resolve()
    resolved_base_ref = base_ref if base_ref is not None else detect_default_base(repo)
    base_sha = resolve_commit(repo, resolved_base_ref)
    head_sha = resolve_commit(repo, head_ref)
    head_tree_sha = resolve_tree(repo, head_sha)

    mb_proc = _git(repo, "merge-base", base_sha, head_sha, check=False)
    if mb_proc.returncode != 0:
        raise ValueError(f"no merge-base between {base_sha} and {head_sha}")
    merge_base_sha = mb_proc.stdout.strip()

    reasons: list[str] = []
    hard_violations: list[dict[str, object]] = []

    dirty = False
    if head_ref == "HEAD" and not allow_dirty_worktree:
        dirty = worktree_is_dirty(repo)
        if dirty:
            reasons.append("worktree-dirty")

    merge_proc = _git(repo, "merge-tree", "--write-tree", base_sha, head_sha, check=False)
    if merge_proc.returncode != 0:
        merged_tree_sha = None
        target_tree = head_tree_sha
        reasons.append("merge-conflict-with-base")
    else:
        first_line = (merge_proc.stdout or "").splitlines()[0].strip()
        merged_tree_sha = first_line if HEX40_RE.fullmatch(first_line) else None
        if merged_tree_sha is None:
            target_tree = head_tree_sha
            reasons.append("merge-tree-resolution-failed")
        else:
            target_tree = merged_tree_sha

    records: list[DiffRecord] = []
    records.extend(
        parse_raw_diff_z(
            _git(
                repo,
                "diff-tree",
                "-r",
                "--raw",
                "-z",
                "-M",
                "-C",
                merge_base_sha,
                head_sha,
                binary=True,
            ).stdout,
            "branch-renames",
        )
    )
    records.extend(
        parse_raw_diff_z(
            _git(
                repo,
                "diff-tree",
                "-r",
                "--raw",
                "-z",
                "--no-renames",
                merge_base_sha,
                head_sha,
                binary=True,
            ).stdout,
            "branch-raw",
        )
    )
    if merged_tree_sha is not None:
        records.extend(
            parse_raw_diff_z(
                _git(
                    repo,
                    "diff-tree",
                    "-r",
                    "--raw",
                    "-z",
                    "-M",
                    "-C",
                    base_sha,
                    merged_tree_sha,
                    binary=True,
                ).stdout,
                "merged-renames",
            )
        )
        records.extend(
            parse_raw_diff_z(
                _git(
                    repo,
                    "diff-tree",
                    "-r",
                    "--raw",
                    "-z",
                    "--no-renames",
                    base_sha,
                    merged_tree_sha,
                    binary=True,
                ).stdout,
                "merged-raw",
            )
        )

    all_endpoints: set[str] = set()
    rename_pairs: list[dict[str, str]] = []
    seen_renames: set[tuple[str, str, str]] = set()
    for rec in records:
        all_endpoints.add(rec.old_path)
        all_endpoints.add(rec.new_path)
        if rec.status.startswith(("R", "C")):
            key = (rec.status[0], rec.old_path, rec.new_path)
            if key not in seen_renames:
                seen_renames.add(key)
                rename_pairs.append({"kind": rec.status, "from": rec.old_path, "to": rec.new_path})
        for mode in (rec.old_mode, rec.new_mode):
            if mode == "120000":
                hard_violations.append(
                    {
                        "path": rec.new_path,
                        "line": 1,
                        "rule": "symlink-forbidden",
                        "message": f"symlink mode 120000 is forbidden ({rec.old_path} -> {rec.new_path})",
                    }
                )
                reasons.append(f"symlink-forbidden:{rec.new_path}")
            elif mode == "160000":
                hard_violations.append(
                    {
                        "path": rec.new_path,
                        "line": 1,
                        "rule": "submodule-forbidden",
                        "message": f"gitlink/submodule mode 160000 is forbidden ({rec.new_path})",
                    }
                )
                reasons.append(f"submodule-forbidden:{rec.new_path}")
            elif mode not in ("000000", "100644"):
                reasons.append(f"executable-or-special-file-mode:{rec.new_path}:{mode}")

    changed_files = sorted(all_endpoints)
    if not changed_files:
        reasons.append("empty-diff")

    # Static check 1: scan all Rust files under core/host/src/domains/ for forbidden store/IO helpers.
    rust_forbidden_violations: list[dict[str, object]] = []
    domain_rs_paths = {
        rel_path
        for mode, rel_path in _list_tree_files(repo, target_tree, "core/host/src/domains")
        if rel_path.endswith(".rs") and mode != "120000"
    }
    for ep in changed_files:
        if ep.startswith("core/host/src/domains/") and ep.endswith(".rs"):
            domain_rs_paths.add(ep)
    for rs_path in sorted(domain_rs_paths):
        rs_source = _tree_blob_text(repo, target_tree, rs_path)
        if rs_source is not None:
            rust_forbidden_violations.extend(scan_rust_forbidden_helpers(rs_source, rs_path))
    hard_violations.extend(rust_forbidden_violations)
    for v in rust_forbidden_violations:
        reasons.append(f"{v['rule']}:{v['path']}:{v['line']}")

    # Inspect path confinement and extract touched feature IDs.
    touched_features: set[str] = set()
    registry_touched = False
    budget_touched = False
    composition_paths: list[str] = []
    generated_domain_paths: list[str] = []
    touched_nsh_style_files: list[str] = []

    for path in changed_files:
        if ".." in Path(path).parts or path.startswith("/"):
            reasons.append(f"invalid-path:{path}")
            continue
        if path == "clients/nsh/features/registry.json":
            registry_touched = True
            continue
        if path == "clients/nsh/verification/style-budget.json":
            budget_touched = True
            reasons.append("outside-fast-lane-scope:clients/nsh/verification/style-budget.json")
            continue
        if path.startswith("clients/nsh/features/"):
            rest = path.removeprefix("clients/nsh/features/")
            parts = rest.split("/")
            if len(parts) < 2 or not FEATURE_ID_RE.fullmatch(parts[0]):
                reasons.append(f"invalid-feature-layout:{path}")
            else:
                touched_features.add(parts[0])
                if Path(path).suffix in STYLE_EXTENSIONS:
                    touched_nsh_style_files.append(path)
            continue
        if (
            path.startswith("core/host/src/domains/compositions/")
            or path.startswith("schemas/domain-compositions/")
        ) and path.endswith(".json"):
            stem = Path(path).stem
            if FEATURE_ID_RE.fullmatch(stem):
                touched_features.add(stem)
                composition_paths.append(path)
            else:
                reasons.append(f"invalid-composition-feature-name:{path}")
            continue
        if path.startswith("clients/nsh/generated/domains/") and path.endswith(".ts"):
            stem = Path(path).stem
            if FEATURE_ID_RE.fullmatch(stem):
                touched_features.add(stem)
                generated_domain_paths.append(path)
            else:
                reasons.append(f"outside-fast-lane-scope:{path}")
            continue
        if path.endswith(".rs"):
            if path.startswith("core/host/src/domains/"):
                rs_text = _tree_blob_text(repo, target_tree, path)
                if rs_text is None:
                    reasons.append(f"deleted-rust-domain-file:{path}")
                else:
                    disq = inspect_rust_domain_fast_lane_disqualifiers(rs_text, path)
                    reasons.extend(disq or [f"rust-domain-source-edit:{path}"])
            else:
                reasons.append(f"rust-edit-outside-domains:{path}")
            continue
        reasons.append(f"outside-fast-lane-scope:{path}")

    # Determine single feature `<feat>` when applicable.
    feature_id: str | None = None
    registry_errors: list[str] = []
    registry_declares_domains = False

    if registry_touched:
        base_reg_text = _tree_blob_text(repo, base_sha, "clients/nsh/features/registry.json")
        head_reg_text = _tree_blob_text(repo, target_tree, "clients/nsh/features/registry.json")
        if base_reg_text is None:
            registry_errors.append("registry-missing-on-base")
        elif head_reg_text is None:
            registry_errors.append("registry-deleted")
        else:
            try:
                base_meta, base_feats = _normalize_registry_features(
                    _validate_json_no_duplicate_or_proto_keys(base_reg_text)
                )
                head_meta, head_feats = _normalize_registry_features(
                    _validate_json_no_duplicate_or_proto_keys(head_reg_text)
                )
                if base_meta != head_meta:
                    registry_errors.append("registry-top-level-metadata-changed")
                diff_feat_ids = {
                    fid
                    for fid in (set(base_feats) | set(head_feats))
                    if base_feats.get(fid) != head_feats.get(fid)
                }
                if not diff_feat_ids:
                    registry_errors.append("registry-formatting-or-noop-edit")
                elif len(diff_feat_ids) > 1:
                    registry_errors.append(
                        f"registry-multiple-features-edited:{sorted(diff_feat_ids)}"
                    )
                else:
                    only_feat = next(iter(diff_feat_ids))
                    touched_features.add(only_feat)
                    if only_feat not in head_feats:
                        registry_errors.append(f"registry-feature-deleted:{only_feat}")
                    else:
                        entry = head_feats[only_feat]
                        registry_errors.extend(_validate_data_only_feature_entry(only_feat, entry))
                        if isinstance(entry, dict) and entry.get("domains"):
                            registry_declares_domains = True
            except ValueError as exc:
                registry_errors.append(f"registry-invalid:{exc}")

    if len(touched_features) == 1:
        feature_id = next(iter(touched_features))
    elif len(touched_features) > 1:
        reasons.append(f"multiple-features-touched:{sorted(touched_features)}")

    reasons.extend(registry_errors)

    # Even if registry.json was not touched, check if `<feat>` already declares domains in base/head registry.
    if feature_id and not registry_declares_domains:
        reg_text = _tree_blob_text(repo, target_tree, "clients/nsh/features/registry.json")
        if reg_text:
            try:
                _, head_feats = _normalize_registry_features(
                    _validate_json_no_duplicate_or_proto_keys(reg_text)
                )
                entry = head_feats.get(feature_id)
                if isinstance(entry, dict) and entry.get("domains"):
                    registry_declares_domains = True
            except ValueError:
                pass

    # Static check 2: scan all JS/TS files in touched `clients/nsh/features/<feat>/**` for native/transport imports.
    nsh_import_violations: list[dict[str, object]] = []
    feature_uses_domain_transport = False
    features_to_scan = sorted(touched_features)
    for fid in features_to_scan:
        for mode, rel_path in _list_tree_files(repo, target_tree, f"clients/nsh/features/{fid}"):
            if mode == "120000" or Path(rel_path).suffix not in JS_EXTENSIONS:
                continue
            src = _tree_blob_text(repo, target_tree, rel_path)
            if src is None:
                continue
            v_list, uses_dom = scan_nsh_feature_imports(src, rel_path)
            nsh_import_violations.extend(v_list)
            if uses_dom:
                feature_uses_domain_transport = True

    hard_violations.extend(nsh_import_violations)
    for v in nsh_import_violations:
        reasons.append(f"{v['rule']}:{v['path']}:{v['line']}")

    # Declarative composition + exact generated output verification.
    domain_policy_errors: list[str] = []
    if generated_domain_paths and not composition_paths:
        for gp in generated_domain_paths:
            domain_policy_errors.append(f"generated-domain-without-declarative-composition:{gp}")
    if composition_paths and feature_id:
        for cp in composition_paths:
            domain_policy_errors.extend(
                _validate_declarative_composition(
                    repo,
                    base_sha,
                    target_tree,
                    feature_id,
                    cp,
                    bool(generated_domain_paths),
                )
            )
    reasons.extend(domain_policy_errors)

    # Style-budget ceiling check against trusted base_sha.
    style_ok, style_errors = _check_style_budget_against_base(
        repo,
        base_sha,
        target_tree,
        feature_id,
        budget_touched,
        touched_nsh_style_files,
    )
    reasons.extend(style_errors)

    # Determine applicable probe surfaces.
    applicable_surfaces: list[str] = []
    has_nsh_surface = bool(
        registry_touched or any(p.startswith("clients/nsh/features/") for p in changed_files)
    )
    has_domain_surface = bool(
        feature_uses_domain_transport
        or registry_declares_domains
        or composition_paths
        or generated_domain_paths
        or any(
            p.startswith(
                (
                    "core/host/src/domains/",
                    "services/remote-relay/",
                    "clients/nsh/generated/domains/",
                )
            )
            for p in changed_files
        )
    )
    if has_domain_surface:
        applicable_surfaces.extend(["host", "relay"])
    if has_nsh_surface or has_domain_surface:
        applicable_surfaces.append("nsh_slot")
    if not applicable_surfaces:
        applicable_surfaces.append("nsh_slot")

    probe_report = verify_probe_receipts(
        receipt_paths or [],
        expected_head_sha=head_sha,
        expected_tree_sha=head_tree_sha,
        applicable_surfaces=applicable_surfaces,
    )
    if not probe_report["verified"]:
        reasons.extend(probe_report["errors"])

    # Deduplicate reasons while preserving deterministic order.
    deduped_reasons = list(dict.fromkeys(reasons))
    fast_lane_eligible = len(hard_violations) == 0 and len(deduped_reasons) == 0
    lane = "0-cr-fast-lane" if fast_lane_eligible else "1-round-guarded-cr"
    status = "rejected" if hard_violations else "ok"

    return {
        "schemaVersion": 1,
        "status": status,
        "lane": lane,
        "fastLaneEligible": fast_lane_eligible,
        "feature": feature_id,
        "baseRef": resolved_base_ref,
        "baseSha": base_sha,
        "mergeBaseSha": merge_base_sha,
        "headSha": head_sha,
        "headTreeSha": head_tree_sha,
        "mergedTreeSha": merged_tree_sha,
        "worktreeDirty": dirty,
        "changedFiles": changed_files,
        "renames": rename_pairs,
        "applicableSurfaces": applicable_surfaces,
        "hardViolations": hard_violations,
        "reasons": deduped_reasons,
        "staticChecks": {
            "rustForbiddenHelpers": {
                "passed": len(rust_forbidden_violations) == 0,
                "violations": rust_forbidden_violations,
            },
            "nshFeatureImports": {
                "passed": len(nsh_import_violations) == 0,
                "violations": nsh_import_violations,
            },
            "registryDataOnly": {
                "passed": len(registry_errors) == 0,
                "errors": registry_errors,
            },
            "domainPolicyUnchanged": {
                "passed": len(domain_policy_errors) == 0
                and not any(
                    r.startswith(
                        ("handwritten-rust-handler:", "domain-method-policy-change:", "rust-")
                    )
                    for r in deduped_reasons
                ),
                "errors": domain_policy_errors,
            },
            "styleBudgetUnchanged": {
                "passed": style_ok,
                "errors": style_errors,
            },
        },
        "probeReceipts": probe_report,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=ROOT, help="Git repository or worktree root")
    parser.add_argument(
        "--base", default=None, help="Trusted base git ref (defaults to origin/main)"
    )
    parser.add_argument("--head", default="HEAD", help="Candidate head git ref (defaults to HEAD)")
    parser.add_argument(
        "--receipt",
        dest="receipts",
        action="append",
        type=Path,
        default=[],
        help="Path to SHA-bound JSON probe receipt (repeatable)",
    )
    parser.add_argument(
        "--allow-dirty-worktree",
        action="store_true",
        help="Allow classifying HEAD commit even when worktree has uncommitted changes",
    )
    parser.add_argument(
        "--require-fast-lane",
        action="store_true",
        help="Exit non-zero unless candidate qualifies for 0-cr-fast-lane",
    )
    parser.add_argument(
        "--scan-rust-file",
        type=Path,
        default=None,
        help="Standalone mode: statically scan a Rust file for forbidden Host store/IO helpers",
    )
    args = parser.parse_args(argv)

    if args.scan_rust_file is not None:
        source = args.scan_rust_file.read_text(encoding="utf-8")
        violations = scan_rust_forbidden_helpers(source, str(args.scan_rust_file))
        payload = {
            "schemaVersion": 1,
            "path": str(args.scan_rust_file),
            "passed": len(violations) == 0,
            "violations": violations,
        }
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return 0 if not violations else 1

    try:
        verdict = classify_merge_diff(
            args.repo,
            base_ref=args.base,
            head_ref=args.head,
            receipt_paths=args.receipts,
            allow_dirty_worktree=args.allow_dirty_worktree,
        )
    except ValueError as exc:
        error_payload = {
            "schemaVersion": 1,
            "status": "error",
            "lane": "1-round-guarded-cr",
            "fastLaneEligible": False,
            "error": str(exc),
        }
        print(json.dumps(error_payload, indent=2, ensure_ascii=False))
        return 2

    print(json.dumps(verdict, indent=2, ensure_ascii=False))
    if verdict["hardViolations"]:
        return 1
    if args.require_fast_lane and not verdict["fastLaneEligible"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
