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


@dataclass
class _RustScope:
    scope_id: int
    parent_id: int | None
    is_module: bool
    module_parent_id: int | None
    raw_aliases: dict[str, list[tuple[tuple[str, ...], int]]]
    raw_globs: list[tuple[tuple[str, ...], int]]
    raw_uses: list[tuple[tuple[str, ...], int]]
    child_modules: dict[str, int]


def _extract_type_alias_target(
    tokens: list[RustToken], start: int
) -> tuple[tuple[str, ...] | None, int]:
    """Parse `type Name[<...>][where ...] = TargetPath[<...>];` returning target path segments and next index."""
    idx = start
    n = len(tokens)
    angle_depth = 0
    while idx < n:
        txt = tokens[idx].text
        if txt == ";":
            return None, idx + 1
        if txt == "<":
            angle_depth += 1
        elif txt == ">":
            angle_depth = max(0, angle_depth - 1)
        elif txt == "=" and angle_depth == 0:
            idx += 1
            break
        idx += 1
    if idx >= n:
        return None, idx

    if tokens[idx].text == "::":
        idx += 1
    segs: list[str] = []
    while idx < n:
        tok = tokens[idx]
        if tok.kind == "ident":
            segs.append(tok.text)
            idx += 1
            if idx < n and tokens[idx].text == "::":
                idx += 1
                continue
        break
    while idx < n and tokens[idx].text != ";":
        idx += 1
    return (tuple(segs) if segs else None), (idx + 1 if idx < n else idx)


def scan_rust_forbidden_helpers(source: str, path: str = "<memory>") -> list[dict[str, object]]:
    """Statically reject forbidden Host store/IO helpers using multi-pass scoped fixed-point alias resolution."""
    tokens = tokenize_rust(source)
    violations: list[dict[str, object]] = []
    seen: set[tuple[str, int, str]] = set()

    def record(rule: str, line: int, detail: str) -> None:
        key = (rule, line, detail)
        if key not in seen:
            seen.add(key)
            violations.append({"path": path, "line": line, "rule": rule, "message": detail})

    scopes: list[_RustScope] = [
        _RustScope(
            scope_id=0,
            parent_id=None,
            is_module=True,
            module_parent_id=None,
            raw_aliases={},
            raw_globs=[],
            raw_uses=[],
            child_modules={},
        )
    ]
    token_scopes: list[int] = [0] * len(tokens)
    scope_stack: list[int] = [0]

    def current_module_scope(sid: int) -> int:
        cur = sid
        while not scopes[cur].is_module and scopes[cur].parent_id is not None:
            cur = scopes[cur].parent_id
        return cur

    def add_raw_alias(sid: int, name: str, target: tuple[str, ...], line: int) -> None:
        entries = scopes[sid].raw_aliases.setdefault(name, [])
        if not any(existing_segs == target for existing_segs, _ in entries):
            entries.append((target, line))

    # Pass 1: Build lexical scopes and collect all `extern crate`, `use`, `mod`, and `type` declarations
    # before resolving any alias chains so declaration order (`use t as v; use std as t;`) never matters.
    idx = 0
    n = len(tokens)
    pending_mod_name: str | None = None
    while idx < n:
        cur_sid = scope_stack[-1]
        token_scopes[idx] = cur_sid
        tok = tokens[idx]

        if tok.kind == "ident" and tok.text == "mod":
            if idx + 1 < n and tokens[idx + 1].kind == "ident":
                if idx + 2 < n and tokens[idx + 2].text == "{":
                    pending_mod_name = tokens[idx + 1].text
            idx += 1
            continue

        if tok.text == "{":
            is_mod = pending_mod_name is not None
            mod_name = pending_mod_name
            pending_mod_name = None
            enclosing_mod = current_module_scope(cur_sid)
            new_sid = len(scopes)
            scopes.append(
                _RustScope(
                    scope_id=new_sid,
                    parent_id=cur_sid,
                    is_module=is_mod,
                    module_parent_id=enclosing_mod if is_mod else None,
                    raw_aliases={},
                    raw_globs=[],
                    raw_uses=[],
                    child_modules={},
                )
            )
            if is_mod and mod_name is not None:
                if mod_name in scopes[cur_sid].child_modules:
                    record(
                        "forbidden-ambiguous-rust-alias",
                        tok.line,
                        f"ambiguous duplicate inline module {mod_name!r} in same scope",
                    )
                scopes[cur_sid].child_modules[mod_name] = new_sid
            scope_stack.append(new_sid)
            token_scopes[idx] = new_sid
            idx += 1
            continue

        if tok.text == "}":
            pending_mod_name = None
            if len(scope_stack) > 1:
                scope_stack.pop()
            idx += 1
            continue

        if tok.text == ";":
            pending_mod_name = None

        if tok.kind == "ident" and tok.text == "extern":
            if idx + 2 < n and tokens[idx + 1].text == "crate" and tokens[idx + 2].kind == "ident":
                crate_name = tokens[idx + 2].text
                alias: str | None = crate_name
                end_idx = idx + 3
                if end_idx + 1 < n and tokens[end_idx].text == "as":
                    if tokens[end_idx + 1].kind == "ident":
                        alias = tokens[end_idx + 1].text
                        end_idx += 2
                    elif tokens[end_idx + 1].text == "_":
                        alias = None
                        end_idx += 2
                for k in range(idx, min(end_idx, n)):
                    token_scopes[k] = cur_sid
                if alias is not None:
                    add_raw_alias(cur_sid, alias, (crate_name,), tok.line)
                scopes[cur_sid].raw_uses.append(((crate_name,), tok.line))
                idx = end_idx
                continue

        if tok.kind == "ident" and tok.text == "use":
            expanded, next_idx = _expand_use_tree(tokens, idx + 1, ())
            end_idx = max(next_idx, idx + 1)
            for k in range(idx, min(end_idx, n)):
                token_scopes[k] = cur_sid
            for segs, alias, use_line in expanded:
                if not segs:
                    continue
                if len(segs) >= 2 and segs[-1] == "*":
                    scopes[cur_sid].raw_globs.append((segs[:-1], use_line))
                elif alias and segs != ("self", alias):
                    add_raw_alias(cur_sid, alias, segs, use_line)
                scopes[cur_sid].raw_uses.append((segs, use_line))
            idx = end_idx
            continue

        if tok.kind == "ident" and tok.text == "type":
            if idx + 1 < n and tokens[idx + 1].kind == "ident":
                alias_name = tokens[idx + 1].text
                target_segs, next_idx = _extract_type_alias_target(tokens, idx + 2)
                for k in range(idx, min(next_idx, n)):
                    token_scopes[k] = cur_sid
                if target_segs:
                    add_raw_alias(cur_sid, alias_name, target_segs, tok.line)
                    scopes[cur_sid].raw_uses.append((target_segs, tok.line))
                idx = max(next_idx, idx + 1)
                continue

        idx += 1

    # Pass 2: Fail closed on same-scope alias ambiguities and define multi-hop fixed-point resolver
    # with cycle detection across scopes and inline modules.
    for sc in scopes:
        for alias_name, targets in sc.raw_aliases.items():
            if len(targets) > 1:
                record(
                    "forbidden-ambiguous-rust-alias",
                    targets[1][1],
                    f"ambiguous alias {alias_name!r} has multiple bindings in the same scope",
                )

    def lookup_alias_in_scope_chain(
        sid: int, ident: str
    ) -> tuple[int, tuple[str, ...], int] | None:
        cur: int | None = sid
        while cur is not None:
            sc = scopes[cur]
            if ident in sc.raw_aliases:
                target_segs, decl_line = sc.raw_aliases[ident][0]
                return cur, target_segs, decl_line
            cur = sc.parent_id
        return None

    def lookup_child_module_in_scope_chain(sid: int, mod_name: str) -> int | None:
        cur: int | None = sid
        while cur is not None:
            sc = scopes[cur]
            if mod_name in sc.child_modules:
                return sc.child_modules[mod_name]
            cur = sc.parent_id
        return None

    def resolve_path_fixed_point(
        sid: int, segs: tuple[str, ...], ref_line: int
    ) -> list[tuple[str, ...]]:
        """Resolve multi-hop `use`/`mod`/`type` aliases to fixed point, failing closed on cycles."""
        results: list[tuple[str, ...]] = [segs]
        cur_sid = sid
        cur_segs = segs
        visited: set[tuple[int, str]] = set()

        for _ in range(64):
            if not cur_segs:
                break
            navigated = False
            if cur_segs[0] == "self" and len(cur_segs) > 1:
                cur_sid = current_module_scope(cur_sid)
                cur_segs = cur_segs[1:]
                results.append(cur_segs)
                navigated = True
            elif cur_segs[0] == "super" and len(cur_segs) > 1:
                mod_sid = current_module_scope(cur_sid)
                parent_mod = scopes[mod_sid].module_parent_id
                if parent_mod is not None:
                    cur_sid = parent_mod
                    cur_segs = cur_segs[1:]
                    results.append(cur_segs)
                    navigated = True
            elif cur_segs[0] == "crate" and len(cur_segs) > 1:
                root_target = scopes[0].raw_aliases.get(cur_segs[1])
                is_external_crate_import = (
                    root_target is not None
                    and len(root_target) == 1
                    and root_target[0][0] == ("crate", cur_segs[1])
                )
                if cur_segs[1] in scopes[0].child_modules or (
                    root_target is not None and not is_external_crate_import
                ):
                    cur_sid = 0
                    cur_segs = cur_segs[1:]
                    results.append(cur_segs)
                    navigated = True
            if navigated:
                continue

            head = cur_segs[0]
            child_mod_sid = (
                lookup_child_module_in_scope_chain(cur_sid, head) if len(cur_segs) > 1 else None
            )
            if child_mod_sid is not None:
                step_key = (child_mod_sid, f"mod:{head}")
                if step_key in visited:
                    record(
                        "forbidden-cyclic-rust-alias",
                        ref_line,
                        f"cyclic Rust module/alias chain involving {head!r}",
                    )
                    break
                visited.add(step_key)
                cur_sid = child_mod_sid
                cur_segs = cur_segs[1:]
                results.append(cur_segs)
                continue

            found = lookup_alias_in_scope_chain(cur_sid, head)
            if found is None:
                break
            decl_sid, target_segs, decl_line = found
            step_key = (decl_sid, head)
            if step_key in visited:
                record(
                    "forbidden-cyclic-rust-alias",
                    min(ref_line, decl_line),
                    f"cyclic Rust alias chain involving {head!r}",
                )
                break
            if target_segs == (head,) and decl_sid == cur_sid:
                break
            visited.add(step_key)
            cur_sid = decl_sid
            cur_segs = target_segs + cur_segs[1:]
            results.append(cur_segs)
        else:
            record(
                "forbidden-cyclic-rust-alias",
                ref_line,
                f"Rust alias expansion exceeded fixed-point hop bound for {'::'.join(segs)!r}",
            )

        return results

    # Validate every alias declaration itself so unused cyclic aliases (`use b as a; use a as b;`) also fail closed.
    for sc in scopes:
        for alias_name, targets in sc.raw_aliases.items():
            for target_segs, decl_line in targets:
                for candidate in resolve_path_fixed_point(sc.scope_id, (alias_name,), decl_line):
                    hit = _classify_forbidden_rust_segments(candidate)
                    if hit is not None:
                        record(hit[0], decl_line, hit[1])
                for candidate in resolve_path_fixed_point(sc.scope_id, target_segs, decl_line):
                    hit = _classify_forbidden_rust_segments(candidate)
                    if hit is not None:
                        record(hit[0], decl_line, hit[1])
        for raw_use_segs, use_line in sc.raw_uses:
            for candidate in resolve_path_fixed_point(sc.scope_id, raw_use_segs, use_line):
                hit = _classify_forbidden_rust_segments(candidate)
                if hit is not None:
                    record(hit[0], use_line, hit[1])

    # Resolve glob prefixes (`use v::*;` where `v` aliases `std` or `tokio`) per scope to fixed point.
    resolved_globs_by_scope: dict[int, list[tuple[str, ...]]] = {}
    for sc in scopes:
        globs: list[tuple[str, ...]] = []
        cur: int | None = sc.scope_id
        while cur is not None:
            for raw_gp, gp_line in scopes[cur].raw_globs:
                for expanded_gp in resolve_path_fixed_point(cur, raw_gp, gp_line):
                    cleaned_gp = tuple(s for s in expanded_gp if s != "*")
                    if cleaned_gp and cleaned_gp not in globs:
                        globs.append(cleaned_gp)
            cur = scopes[cur].parent_id
        resolved_globs_by_scope[sc.scope_id] = globs

    # Pass 3: Check every path reference across the token stream using resolved multi-hop aliases & globs.
    idx = 0
    while idx < n:
        if tokens[idx].text == "::" and idx + 1 < n and tokens[idx + 1].kind == "ident":
            idx += 1
        if tokens[idx].kind != "ident":
            idx += 1
            continue
        ref_sid = token_scopes[idx]
        chain = [tokens[idx].text]
        chain_line = tokens[idx].line
        j = idx + 1
        while j + 1 < n and tokens[j].text == "::":
            if tokens[j + 1].kind == "ident":
                chain.append(tokens[j + 1].text)
                j += 2
                continue
            if tokens[j + 1].text == "<":
                # Skip turbofish `::<...>` so `ScheduleStore::<T>::open` still resolves as `ScheduleStore::open`.
                depth = 1
                k = j + 2
                while k < n and depth > 0:
                    if tokens[k].text == "<":
                        depth += 1
                    elif tokens[k].text == ">":
                        depth -= 1
                    k += 1
                if k + 1 < n and tokens[k].text == "::" and tokens[k + 1].kind == "ident":
                    chain.append(tokens[k + 1].text)
                    j = k + 2
                    continue
            break

        segs = tuple(chain)
        candidates: list[tuple[str, ...]] = []
        candidates.extend(resolve_path_fixed_point(ref_sid, segs, chain_line))
        for gp in resolved_globs_by_scope.get(ref_sid, ()):
            prefixed = (*gp, *segs)
            candidates.append(prefixed)
            candidates.extend(resolve_path_fixed_point(ref_sid, prefixed, chain_line))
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


_TS_AST_ANALYZER_MJS = r"""
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const payload = JSON.parse(readFileSync(0, "utf8"));
const repoRoot = payload.repoRoot;
function loadRepoTypeScript(root) {
  const candidates = [
    join(root, "clients/nsh/package.json"),
    join(root, "core/sdk-typescript/package.json"),
    join(root, "runtime/sdk-typescript/package.json"),
    join(root, "clients/gui/package.json"),
    join(root, "package.json"),
  ];
  for (const pkgPath of candidates) {
    try {
      const req = createRequire(pkgPath);
      return req("typescript");
    } catch {
      // Try next repo-local package anchor.
    }
  }
  return createRequire(import.meta.url)("typescript");
}

const ts = loadRepoTypeScript(repoRoot);
const layoutPropRe =
  /^(?:gap|rowGap|columnGap|(?:min|max)(?:Width|Height)|width|height|top|right|bottom|left|inset\w*|(?:padding|margin)\w*|border\w*(?:Width|Radius)|flexBasis)$/;

function scriptKindForFile(fileName) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

// Exact AST style walk matching `clients/nsh/verification/style.mjs:98-126`.
function measureStyles(sf) {
  const counts = { styles: 0, layoutNumbers: 0, overlaps: 0 };
  function visit(node) {
    if (ts.isJsxAttributes(node)) {
      const attrs = node.properties.filter(ts.isJsxAttribute);
      const style = attrs.find((a) => a.name.text === "style")?.initializer;
      if (style && ts.isJsxExpression(style)) {
        counts.styles++;
        if (attrs.some((a) => a.name.text === "class" || a.name.text === "classList")) {
          counts.overlaps++;
        }
        const count = (child) => {
          if (ts.isPropertyAssignment(child) && child.name && layoutPropRe.test(child.name.text ?? "")) {
            const value = child.initializer;
            if (
              value &&
              (ts.isNumericLiteral(value) ||
                (ts.isPrefixUnaryExpression(value) && ts.isNumericLiteral(value.operand)))
            ) {
              counts.layoutNumbers++;
            }
          }
          ts.forEachChild(child, count);
        };
        ts.forEachChild(style, count);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return counts;
}

const NON_CONST_SENTINEL = Symbol("non-const");

function collectBindingIdentifiers(nameNode, out) {
  if (ts.isIdentifier(nameNode)) {
    out.push(nameNode.text);
  } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (!ts.isOmittedExpression(el)) collectBindingIdentifiers(el.name, out);
    }
  }
}

function isScopeBoundary(node) {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isFunctionLike(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node)
  );
}

function evalConstStringExpr(expr, lookupBinding, depth = 0) {
  if (!expr || depth > 32) return null;
  if (ts.isParenthesizedExpression(expr)) {
    return evalConstStringExpr(expr.expression, lookupBinding, depth + 1);
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  if (ts.isIdentifier(expr)) {
    return lookupBinding(expr.text);
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evalConstStringExpr(expr.left, lookupBinding, depth + 1);
    const right = evalConstStringExpr(expr.right, lookupBinding, depth + 1);
    return left !== null && right !== null ? left + right : null;
  }
  if (ts.isTemplateExpression(expr)) {
    let acc = expr.head.text;
    for (const span of expr.templateSpans) {
      const part = evalConstStringExpr(span.expression, lookupBinding, depth + 1);
      if (part === null) return null;
      acc += part + span.literal.text;
    }
    return acc;
  }
  return null;
}

function analyzeImports(sf) {
  const imports = [];
  const nonLiteralDynamic = [];
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  for (const ref of sf.referencedFiles ?? []) {
    imports.push([ref.fileName, lineOf(ref.pos)]);
  }
  for (const ref of sf.typeReferenceDirectives ?? []) {
    imports.push([ref.fileName, lineOf(ref.pos)]);
  }

  const scopeStack = [new Map()];
  const lookupBinding = (name) => {
    for (let i = scopeStack.length - 1; i >= 0; i--) {
      if (scopeStack[i].has(name)) {
        const val = scopeStack[i].get(name);
        return typeof val === "string" ? val : null;
      }
    }
    return null;
  };

  function populateScopeDeclarations(container, scopeMap) {
    if (ts.isFunctionLike(container)) {
      if (container.name && ts.isIdentifier(container.name)) {
        scopeMap.set(container.name.text, NON_CONST_SENTINEL);
      }
      for (const param of container.parameters ?? []) {
        const names = [];
        collectBindingIdentifiers(param.name, names);
        for (const n of names) scopeMap.set(n, NON_CONST_SENTINEL);
      }
    }

    const statements =
      "statements" in container && Array.isArray(container.statements)
        ? container.statements
        : ts.isCaseBlock(container)
          ? container.clauses.flatMap((c) => c.statements)
          : [];

    for (const stmt of statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        scopeMap.set(stmt.name.text, NON_CONST_SENTINEL);
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        scopeMap.set(stmt.name.text, NON_CONST_SENTINEL);
      } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
        const ic = stmt.importClause;
        if (ic.name) scopeMap.set(ic.name.text, NON_CONST_SENTINEL);
        if (ic.namedBindings) {
          if (ts.isNamespaceImport(ic.namedBindings)) {
            scopeMap.set(ic.namedBindings.name.text, NON_CONST_SENTINEL);
          } else if (ts.isNamedImports(ic.namedBindings)) {
            for (const el of ic.namedBindings.elements) {
              scopeMap.set(el.name.text, NON_CONST_SENTINEL);
            }
          }
        }
      } else if (ts.isVariableStatement(stmt)) {
        const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const decl of stmt.declarationList.declarations) {
          if (isConst && ts.isIdentifier(decl.name) && decl.initializer && !scopeMap.has(decl.name.text)) {
            scopeMap.set(decl.name.text, NON_CONST_SENTINEL);
            const folded = evalConstStringExpr(decl.initializer, lookupBinding);
            scopeMap.set(decl.name.text, folded !== null ? folded : NON_CONST_SENTINEL);
          } else {
            const names = [];
            collectBindingIdentifiers(decl.name, names);
            for (const n of names) scopeMap.set(n, NON_CONST_SENTINEL);
          }
        }
      }
    }

    if (
      (ts.isForStatement(container) ||
        ts.isForInStatement(container) ||
        ts.isForOfStatement(container)) &&
      container.initializer &&
      ts.isVariableDeclarationList(container.initializer)
    ) {
      for (const decl of container.initializer.declarations) {
        const names = [];
        collectBindingIdentifiers(decl.name, names);
        for (const n of names) scopeMap.set(n, NON_CONST_SENTINEL);
      }
    }
  }

  function visit(node, isRoot = false) {
    let pushed = false;
    if (!isRoot && isScopeBoundary(node)) {
      const nextScope = new Map();
      scopeStack.push(nextScope);
      populateScopeDeclarations(node, nextScope);
      pushed = true;
    } else if (isRoot) {
      populateScopeDeclarations(node, scopeStack[0]);
    }

    if (ts.isImportDeclaration(node) && node.moduleSpecifier) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        imports.push([node.moduleSpecifier.text, lineOf(node.moduleSpecifier.getStart(sf))]);
      } else {
        nonLiteralDynamic.push(`line ${lineOf(node.getStart(sf))}: non-literal import specifier`);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        imports.push([node.moduleSpecifier.text, lineOf(node.moduleSpecifier.getStart(sf))]);
      } else {
        nonLiteralDynamic.push(`line ${lineOf(node.getStart(sf))}: non-literal export specifier`);
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const expr = node.moduleReference.expression;
      if (expr && ts.isStringLiteral(expr)) {
        imports.push([expr.text, lineOf(expr.getStart(sf))]);
      } else {
        nonLiteralDynamic.push(`line ${lineOf(node.getStart(sf))}: non-literal import=require()`);
      }
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg) && ts.isStringLiteral(arg.literal)) {
        imports.push([arg.literal.text, lineOf(arg.literal.getStart(sf))]);
      } else {
        nonLiteralDynamic.push(`line ${lineOf(node.getStart(sf))}: non-literal import() type`);
      }
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall =
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        lookupBinding("require") === null;
      if (isDynamicImport || isRequireCall) {
        const callLine = lineOf(node.getStart(sf));
        const kindLabel = isDynamicImport ? "dynamic import()" : "require()";
        if (node.arguments.length === 1 && !ts.isSpreadElement(node.arguments[0])) {
          const arg0 = node.arguments[0];
          if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) {
            imports.push([arg0.text, lineOf(arg0.getStart(sf))]);
          } else {
            // Any non-string-literal dynamic import(expr) / require(expr) routes to Guarded Lane,
            // AND lexical-scope constant folding still detects shadowed forbidden targets!
            nonLiteralDynamic.push(`line ${callLine}: non-literal ${kindLabel}`);
            const folded = evalConstStringExpr(arg0, lookupBinding);
            if (folded !== null) {
              imports.push([folded, lineOf(arg0.getStart(sf))]);
            }
          }
        } else {
          nonLiteralDynamic.push(`line ${callLine}: non-literal ${kindLabel}`);
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, false));
    if (pushed) scopeStack.pop();
  }

  visit(sf, true);
  return { imports, nonLiteralDynamic };
}

const results = {};
for (const item of payload.files) {
  const sf = ts.createSourceFile(
    item.fileName,
    item.source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(item.fileName),
  );
  const entry = {};
  if (item.wantImports) {
    entry.imports = analyzeImports(sf);
  }
  if (item.wantStyles) {
    entry.styles = measureStyles(sf);
  }
  results[item.key] = entry;
}
process.stdout.write(JSON.stringify(results));
"""

_TS_AST_CACHE: dict[tuple[str, str], dict[str, object]] = {}


def _analyze_ts_sources_batch(
    items: list[tuple[str, str, str, bool, bool]],
) -> dict[str, dict[str, object]]:
    """Parse JS/TS/JSX/TSX sources with the real TypeScript compiler AST in a single batched Node call."""
    out: dict[str, dict[str, object]] = {}
    to_query: list[dict[str, object]] = []
    pending_meta: list[tuple[str, tuple[str, str], bool, bool]] = []

    for key, file_name, source, want_imports, want_styles in items:
        ext = Path(file_name).suffix.lower() or ".tsx"
        cache_key = (ext, source)
        cached = _TS_AST_CACHE.get(cache_key)
        if (
            cached is not None
            and (not want_imports or "imports" in cached)
            and (not want_styles or "styles" in cached)
        ):
            out[key] = cached
            continue
        to_query.append(
            {
                "key": key,
                "fileName": file_name,
                "source": source,
                "wantImports": True,
                "wantStyles": True,
            }
        )
        pending_meta.append((key, cache_key, want_imports, want_styles))

    if to_query:
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", _TS_AST_ANALYZER_MJS],
            input=json.dumps({"repoRoot": str(ROOT), "files": to_query}),
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip() or f"exit {proc.returncode}"
            raise ValueError(f"TypeScript AST analyzer failed: {detail}")
        parsed = json.loads(proc.stdout)
        for key, cache_key, _, _ in pending_meta:
            res = parsed[key]
            _TS_AST_CACHE[cache_key] = res
            out[key] = res

    return out


def extract_js_imports(
    source: str, file_name: str = "module.tsx"
) -> tuple[list[tuple[str, int]], list[str]]:
    """Extract decoded module specifiers and non-string-literal dynamic imports via TypeScript AST."""
    res = _analyze_ts_sources_batch([("single", file_name, source, True, False)])["single"]
    imp_data = res["imports"]
    imports = [(str(spec), int(line)) for spec, line in imp_data["imports"]]
    non_literal = [str(msg) for msg in imp_data["nonLiteralDynamic"]]
    return imports, non_literal


def scan_nsh_feature_imports(
    source: str, rel_path: str
) -> tuple[list[dict[str, object]], list[str], bool]:
    """Scan a `clients/nsh/features/**` file for forbidden imports, dynamic imports, and domain usage."""
    imports, non_literal_dynamic = extract_js_imports(source, rel_path)
    violations: list[dict[str, object]] = []
    guarded_reasons: list[str] = []
    uses_domains = False
    file_dir = posixpath.dirname(rel_path)

    for msg in non_literal_dynamic:
        m_line = re.search(r"line (\d+):", msg)
        line_no = int(m_line.group(1)) if m_line else 1
        guarded_reasons.append(f"non-literal-dynamic-import:{rel_path}:{line_no}")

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

    return violations, guarded_reasons, uses_domains


def measure_jsx_styles(source: str, file_name: str = "component.tsx") -> dict[str, int]:
    """Measure JSX inline `style={{ ... }}` metrics via TypeScript AST matching `clients/nsh/verification/style.mjs`."""
    res = _analyze_ts_sources_batch([("single", file_name, source, False, True)])["single"]
    styles = res["styles"]
    return {
        "styles": int(styles["styles"]),
        "layoutNumbers": int(styles["layoutNumbers"]),
        "overlaps": int(styles["overlaps"]),
    }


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
            base_style_batch: list[tuple[str, str, str, bool, bool]] = []
            for _, rel_path in _list_tree_files(repo, base_sha, f"clients/nsh/features/{feat_id}"):
                if (
                    Path(rel_path).suffix in STYLE_EXTENSIONS
                    and not rel_path.endswith(".d.ts")
                    and ".test." not in rel_path
                ):
                    src = _tree_blob_text(repo, base_sha, rel_path) or ""
                    base_style_batch.append((f"base:{rel_path}", rel_path, src, False, True))
            if base_style_batch:
                _analyze_ts_sources_batch(base_style_batch)
            for _, rel_path, src, _, _ in base_style_batch:
                m_counts = measure_jsx_styles(src, rel_path)
                for metric in STYLE_METRICS:
                    feat_ceiling[metric] += m_counts[metric]

        head_feat_counts = {"styles": 0, "layoutNumbers": 0, "overlaps": 0}
        head_style_batch: list[tuple[str, str, str, bool, bool]] = []
        for _, rel_path in _list_tree_files(repo, target_tree, f"clients/nsh/features/{feat_id}"):
            if (
                Path(rel_path).suffix in STYLE_EXTENSIONS
                and not rel_path.endswith(".d.ts")
                and ".test." not in rel_path
                and "/tests/" not in rel_path
            ):
                src = _tree_blob_text(repo, target_tree, rel_path) or ""
                head_style_batch.append((f"head:{rel_path}", rel_path, src, False, True))
        if head_style_batch:
            _analyze_ts_sources_batch(head_style_batch)
        for _, rel_path, src, _, _ in head_style_batch:
            m_counts = measure_jsx_styles(src, rel_path)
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
        if payload.get("backendMode") != "product":
            errors.append(f"non-product-receipt:{r_path}:{payload.get('backendMode')}")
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
        backend_mode = surf.get("backendMode")
        status = surf.get("status")
        executed = surf.get("executed")
        passed = surf.get("passed")
        failed = surf.get("failed", 0)
        skipped = surf.get("skipped", 0)
        probes = surf.get("probes")
        if backend_mode != "product":
            errors.append(f"non-product-surface-receipt:{req_surface}:{backend_mode}")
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
        if posixpath.dirname(path) in (
            "core/host/src/domains/compositions",
            "schemas/domain-compositions",
        ) and path.endswith(".json"):
            stem = Path(path).stem
            if FEATURE_ID_RE.fullmatch(stem):
                touched_features.add(stem)
                composition_paths.append(path)
            else:
                reasons.append(f"invalid-composition-feature-name:{path}")
            continue
        if path.startswith("clients/nsh/generated/"):
            stem = Path(path).stem
            if (
                posixpath.dirname(path) == "clients/nsh/generated/domains"
                and path == f"clients/nsh/generated/domains/{stem}.ts"
                and FEATURE_ID_RE.fullmatch(stem)
            ):
                touched_features.add(stem)
                generated_domain_paths.append(path)
            else:
                reasons.append(f"outside-fast-lane-scope:{path}")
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
    nsh_dynamic_import_reasons: list[str] = []
    feature_uses_domain_transport = False
    features_to_scan = sorted(touched_features)
    feature_js_batch: list[tuple[str, str, str, bool, bool]] = []
    for fid in features_to_scan:
        for mode, rel_path in _list_tree_files(repo, target_tree, f"clients/nsh/features/{fid}"):
            if mode == "120000" or Path(rel_path).suffix not in JS_EXTENSIONS:
                continue
            src = _tree_blob_text(repo, target_tree, rel_path)
            if src is None:
                continue
            feature_js_batch.append(
                (
                    f"imp:{rel_path}",
                    rel_path,
                    src,
                    True,
                    Path(rel_path).suffix in STYLE_EXTENSIONS,
                )
            )
    if feature_js_batch:
        _analyze_ts_sources_batch(feature_js_batch)
    for _, rel_path, src, _, _ in feature_js_batch:
        v_list, dyn_reasons, uses_dom = scan_nsh_feature_imports(src, rel_path)
        nsh_import_violations.extend(v_list)
        nsh_dynamic_import_reasons.extend(dyn_reasons)
        if uses_dom:
            feature_uses_domain_transport = True

    hard_violations.extend(nsh_import_violations)
    for v in nsh_import_violations:
        reasons.append(f"{v['rule']}:{v['path']}:{v['line']}")
    reasons.extend(nsh_dynamic_import_reasons)

    # Declarative composition + exact canonical generated output verification.
    domain_policy_errors: list[str] = []
    if generated_domain_paths and not composition_paths:
        for gp in generated_domain_paths:
            domain_policy_errors.append(f"generated-domain-without-declarative-composition:{gp}")
    if len(composition_paths) > 1:
        domain_policy_errors.append(f"multiple-composition-manifests:{sorted(composition_paths)}")
    if composition_paths and feature_id:
        expected_canonical_gen = f"clients/nsh/generated/domains/{feature_id}.ts"
        for gp in generated_domain_paths:
            if gp != expected_canonical_gen:
                domain_policy_errors.append(f"unexpected-generated-domain-output:{gp}")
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
