#!/usr/bin/env python3
"""Targeted static lint gates for minimum-blast-radius invariants (Slices 1-3).

Checks:
1. Rust: no raw `std::fs::read_dir` in subscription or recovery/operation modules (0-tolerance).
2. Rust: no unbounded `reqwest::Response` `.bytes()` / `.text()` (including multi-line `.await`) in `core/host/src/bots/` (0-tolerance).
3. Rust: no synchronous `credential_io::execute(` or non-shutdown `vault.idle()` in Host main loops (0-tolerance).
4. Renderer: no NEW raw `localStorage.setItem` / `JSON.parse(localStorage...)` outside `safeStorage.ts` (ratchet baseline).
5. Renderer: no functional/non-class `*ErrorBoundary` shells that do not delegate to class `<ErrorBoundary` (0-tolerance).
"""

from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
BASELINE_PATH = ROOT / "scripts/fault-isolation-gates-baseline.json"


def _advance_rust_non_code(source: str, idx: int) -> int | None:
    """If `source[idx:]` starts a Rust comment, string, raw string, or char literal, return end index."""
    n = len(source)
    ch = source[idx]
    # Line comment
    if ch == "/" and idx + 1 < n and source[idx + 1] == "/":
        end = source.find("\n", idx + 2)
        return n if end == -1 else end
    # Nested block comment
    if ch == "/" and idx + 1 < n and source[idx + 1] == "*":
        depth = 1
        j = idx + 2
        while j < n and depth > 0:
            if source[j] == "/" and j + 1 < n and source[j + 1] == "*":
                depth += 1
                j += 2
            elif source[j] == "*" and j + 1 < n and source[j + 1] == "/":
                depth -= 1
                j += 2
            else:
                j += 1
        return j
    # Raw string literal: r"...", r#"..."#, br#"..."#, cr#"..."#
    if ch in ("r", "b", "c"):
        j = idx
        if ch in ("b", "c") and j + 1 < n and source[j + 1] == "r":
            j += 1
        if source[j] == "r":
            k = j + 1
            while k < n and source[k] == "#":
                k += 1
            if k < n and source[k] == '"':
                hashes = "#" * (k - (j + 1))
                closing = '"' + hashes
                end = source.find(closing, k + 1)
                return n if end == -1 else end + len(closing)
        # Byte / C-string literal: b"...", c"..."
        if ch in ("b", "c") and idx + 1 < n and source[idx + 1] == '"':
            j = idx + 2
            while j < n:
                if source[j] == "\\":
                    j += 2
                elif source[j] == '"':
                    return j + 1
                else:
                    j += 1
            return n
        # Byte char literal: b'x', b'\''
        if ch == "b" and idx + 1 < n and source[idx + 1] == "'":
            j = idx + 2
            if j < n and source[j] == "\\":
                j += 2
                while j < n and source[j] != "'":
                    j += 1
                return min(j + 1, n)
            if j + 1 < n and source[j + 1] == "'":
                return j + 2
    # Normal string literal
    if ch == '"':
        j = idx + 1
        while j < n:
            if source[j] == "\\":
                j += 2
            elif source[j] == '"':
                return j + 1
            else:
                j += 1
        return n
    # Char literal (distinguished from lifetimes `'a` / `'static`)
    if ch == "'":
        if idx + 1 < n and source[idx + 1] == "\\":
            j = idx + 2
            while j < n and source[j] != "'" and source[j] != "\n":
                if source[j] == "\\":
                    j += 2
                else:
                    j += 1
            if j < n and source[j] == "'":
                return j + 1
        elif idx + 2 < n and source[idx + 1] != "\n" and source[idx + 2] == "'":
            return idx + 3
    return None


_RUST_ITEM_KEYWORDS = {
    "fn",
    "async",
    "const",
    "static",
    "mod",
    "struct",
    "enum",
    "trait",
    "impl",
    "type",
    "use",
    "extern",
    "unsafe",
    "if",
    "for",
    "while",
    "loop",
    "match",
    "let",
    "macro_rules",
}


def _starts_with_rust_item_or_stmt(source: str, idx: int) -> bool:
    """Return True if `source[idx:]` begins a Rust item/statement (ended by `;` or `{...}`),
    and False for struct field declarations/initializers, enum variants, or comma-delimited entries."""
    n = len(source)
    j = idx

    def skip_ws_and_comments(pos: int) -> int:
        while pos < n:
            if source[pos].isspace():
                pos += 1
                continue
            nc = _advance_rust_non_code(source, pos)
            if nc is not None and source[pos] == "/":
                pos = nc
                continue
            break
        return pos

    def read_ident(pos: int) -> tuple[str, int]:
        start = pos
        while pos < n and (source[pos].isalnum() or source[pos] == "_"):
            pos += 1
        return source[start:pos], pos

    j = skip_ws_and_comments(j)
    ident, next_j = read_ident(j)
    if ident == "pub":
        j = skip_ws_and_comments(next_j)
        if j < n and source[j] == "(":
            depth = 1
            j += 1
            while j < n and depth > 0:
                nc = _advance_rust_non_code(source, j)
                if nc is not None:
                    j = nc
                    continue
                if source[j] == "(":
                    depth += 1
                elif source[j] == ")":
                    depth -= 1
                j += 1
            j = skip_ws_and_comments(j)
        ident, next_j = read_ident(j)
    return ident in _RUST_ITEM_KEYWORDS


def _match_rust_generic_angles(source: str, lt_pos: int) -> int | None:
    """If `source[lt_pos]` opens a balanced generic `<...>` (e.g. `Option<A, B>`, `foo::<T, U>`),
    return the index immediately after its closing `>`. Returns None for comparison operators like `a<b`."""
    n = len(source)
    if lt_pos <= 0 or not (source[lt_pos - 1].isalnum() or source[lt_pos - 1] in "_:"):
        return None
    is_turbofish = lt_pos >= 2 and source[lt_pos - 2 : lt_pos] == "::"
    depth = 1
    paren_depth = 0
    bracket_depth = 0
    j = lt_pos + 1
    while j < n and depth > 0:
        nc = _advance_rust_non_code(source, j)
        if nc is not None:
            j = nc
            continue
        ch = source[j]
        if ch == "<":
            depth += 1
        elif ch == ">":
            depth -= 1
            if depth == 0:
                after = j + 1
                while after < n and source[after].isspace():
                    after += 1
                # A real generic closing `>` in a type or turbofish is followed by a delimiter, `(`, `::`,
                # or (for explicit turbofish struct literals `Pair::<A, B> { ... }`) `{` — never an RHS operand like `0`.
                allowed_after = (",", "}", ")", "]", ">", ";", "(") + (
                    ("{",) if is_turbofish else ()
                )
                if after < n and not (
                    source[after] in allowed_after or source.startswith("::", after)
                ):
                    return None
                return j + 1
        elif ch == "(":
            paren_depth += 1
        elif ch == ")":
            if paren_depth == 0:
                return None
            paren_depth -= 1
        elif ch == "[":
            bracket_depth += 1
        elif ch == "]":
            if bracket_depth == 0:
                return None
            bracket_depth -= 1
        elif ch == ":":
            # Allow path separator `::`, reject single `:` (e.g. next struct field `prod: expr`)
            if source.startswith("::", j):
                j += 2
                continue
            return None
        elif ch in ("{", "}", ";", ".", "!"):
            return None
        j += 1
    return None


def strip_rust_test_items(source: str) -> str:
    """Remove only items/fields directly annotated with `#[cfg(test)]`, keeping all production code after them.

    Uses a Rust-aware scanner for comments, strings, raw strings, and char literals so `{`/`}` inside
    string fixtures (e.g. `const BAD_JSON: &str = "{";`) never corrupt brace matching, and handles
    comma-delimited struct fields / field initializers (including block values `{ 1 }` and `<` comparisons).
    Preserves line numbers by keeping newlines intact.
    """
    n = len(source)
    out: list[str] = []
    i = 0
    while i < n:
        non_code_end = _advance_rust_non_code(source, i)
        if non_code_end is not None:
            out.append(source[i:non_code_end])
            i = non_code_end
            continue
        if source.startswith("#[cfg(test)]", i):
            start = i
            j = i + len("#[cfg(test)]")
            # Skip whitespace, comments, and chained outer attributes `#[...]`
            while j < n:
                if source[j].isspace():
                    j += 1
                    continue
                nc = _advance_rust_non_code(source, j)
                if nc is not None and source[j] == "/":
                    j = nc
                    continue
                if source.startswith("#[", j):
                    attr_depth = 1
                    j += 2
                    while j < n and attr_depth > 0:
                        nc2 = _advance_rust_non_code(source, j)
                        if nc2 is not None:
                            j = nc2
                            continue
                        if source[j] == "[":
                            attr_depth += 1
                        elif source[j] == "]":
                            attr_depth -= 1
                        j += 1
                    continue
                break
            is_item_or_stmt = _starts_with_rust_item_or_stmt(source, j)
            # Scan attached item up to top-level `;`, balanced `{ ... }`, or (for fields/entries) `,` / closing delimiter
            brace_depth = 0
            paren_depth = 0
            bracket_depth = 0
            seen_brace = False
            while j < n:
                nc = _advance_rust_non_code(source, j)
                if nc is not None:
                    j = nc
                    continue
                ch = source[j]
                if ch == "{":
                    brace_depth += 1
                    seen_brace = True
                elif ch == "}":
                    if brace_depth == 0 and not is_item_or_stmt:
                        # Reached enclosing struct/block `}` (even if field value itself contained `{ ... }`): stop BEFORE `}`
                        break
                    brace_depth -= 1
                    if seen_brace and brace_depth <= 0 and is_item_or_stmt:
                        j += 1
                        break
                elif ch == "(":
                    paren_depth += 1
                elif ch == ")":
                    if paren_depth == 0 and not is_item_or_stmt:
                        break
                    paren_depth = max(0, paren_depth - 1)
                elif ch == "[":
                    bracket_depth += 1
                elif ch == "]":
                    if bracket_depth == 0 and not is_item_or_stmt:
                        break
                    bracket_depth = max(0, bracket_depth - 1)
                elif (
                    not is_item_or_stmt
                    and ch == "<"
                    and brace_depth == 0
                    and paren_depth == 0
                    and bracket_depth == 0
                ):
                    generic_end = _match_rust_generic_angles(source, j)
                    if generic_end is not None:
                        j = generic_end
                        continue
                elif (
                    not is_item_or_stmt
                    and ch == ","
                    and brace_depth == 0
                    and paren_depth == 0
                    and bracket_depth == 0
                ):
                    j += 1
                    break
                elif (
                    ch == ";"
                    and not seen_brace
                    and brace_depth == 0
                    and paren_depth == 0
                    and bracket_depth == 0
                ):
                    j += 1
                    break
                j += 1
            out.append("\n" * source[start:j].count("\n"))
            i = j
            continue
        out.append(source[i])
        i += 1
    return "".join(out)


def strip_line_comments(source: str) -> list[tuple[int, str]]:
    out: list[tuple[int, str]] = []
    for idx, line in enumerate(source.splitlines(), start=1):
        stripped = line.lstrip()
        if stripped.startswith("//") or stripped.startswith("*"):
            continue
        out.append((idx, line))
    return out


def strip_rust_comments_preserving_lines(source: str) -> str:
    cleaned_lines: list[str] = []
    for line in source.splitlines():
        stripped = line.lstrip()
        if stripped.startswith("//"):
            cleaned_lines.append("")
        else:
            cleaned_lines.append(line.split("//", 1)[0])
    return "\n".join(cleaned_lines)


def check_rust_sources(root: Path) -> list[str]:
    violations: list[str] = []

    # 1. No raw std::fs::read_dir in subscription or recovery/operation modules.
    read_dir_targets: list[Path] = []
    sub_dir = root / "core/host/src/subscription"
    if sub_dir.is_dir():
        read_dir_targets.extend(sorted(sub_dir.rglob("*.rs")))
    for rel in (
        "core/host/src/vault.rs",
        "core/host/src/journal.rs",
        "core/host/src/remote_state.rs",
    ):
        candidate = root / rel
        if candidate.is_file():
            read_dir_targets.append(candidate)

    for path in read_dir_targets:
        if path.name.endswith("_tests.rs") or path.name == "tests.rs":
            continue
        code = strip_rust_test_items(path.read_text(encoding="utf-8"))
        for line_no, line in strip_line_comments(code):
            if re.search(r"\b(?:std::fs::)?read_dir\s*\(", line):
                rel_path = path.relative_to(root).as_posix()
                violations.append(
                    f"[rust-raw-read-dir] {rel_path}:{line_no}: use storage::json_records instead of raw read_dir"
                )

    # 2. No unbounded reqwest response .bytes()/.text() (single-line or multi-line) in core/host/src/bots/.
    bots_dir = root / "core/host/src/bots"
    bots_files: list[Path] = []
    if bots_dir.is_dir():
        bots_files.extend(sorted(bots_dir.rglob("*.rs")))
    bots_root = root / "core/host/src/bots.rs"
    if bots_root.is_file():
        bots_files.append(bots_root)
    multiline_http_re = re.compile(r"\.(?:bytes|text)\s*\(\s*\)\s*\.await", re.S)
    for path in bots_files:
        if path.name.endswith("_tests.rs") or path.name == "tests.rs":
            continue
        code = strip_rust_comments_preserving_lines(
            strip_rust_test_items(path.read_text(encoding="utf-8"))
        )
        for match in multiline_http_re.finditer(code):
            line_no = code[: match.start()].count("\n") + 1
            rel_path = path.relative_to(root).as_posix()
            violations.append(
                f"[rust-unbounded-http-body] {rel_path}:{line_no}: use bounded streaming reader instead of .bytes()/.text().await"
            )

    # 3. No synchronous credential_io::execute or non-shutdown vault.idle() in Host main loops.
    for rel in (
        "core/host/src/server.rs",
        "core/host/src/loopback.rs",
        "core/host/src/gateway/session.rs",
    ):
        path = root / rel
        if not path.is_file():
            continue
        code = strip_rust_test_items(path.read_text(encoding="utf-8"))
        for line_no, line in strip_line_comments(code):
            if re.search(r"\bcredential_io::execute\s*\(", line):
                violations.append(
                    f"[rust-sync-credential-io] {rel}:{line_no}: synchronous credential_io::execute forbidden in Host main loop"
                )
            if re.search(r"\bvault\.idle\s*\(", line):
                violations.append(
                    f"[rust-host-loop-vault-idle] {rel}:{line_no}: vault.idle() forbidden in Host main loop"
                )

    return violations


def collect_renderer_raw_localstorage(root: Path) -> Counter[str]:
    counts: Counter[str] = Counter()
    renderer_src = root / "clients/gui/renderer/src"
    if not renderer_src.is_dir():
        return counts
    for path in sorted(renderer_src.rglob("*")):
        if not path.is_file() or path.suffix not in {".ts", ".tsx", ".js", ".jsx"}:
            continue
        rel = path.relative_to(root).as_posix()
        if ".test." in path.name or "/design-system/" in rel:
            continue
        if rel.endswith("renderer/src/resilience/safeStorage.ts"):
            continue
        source = path.read_text(encoding="utf-8")
        for _line_no, line in strip_line_comments(source):
            if re.search(r"\blocalStorage\.setItem\s*\(", line) or re.search(
                r"\bJSON\.parse\s*\(\s*(?:window\.)?localStorage\.", line
            ):
                counts[rel] += 1
    return counts


def check_renderer_error_boundaries(root: Path) -> list[str]:
    violations: list[str] = []
    renderer_src = root / "clients/gui/renderer/src"
    if not renderer_src.is_dir():
        return violations
    for path in sorted(renderer_src.rglob("*")):
        if not path.is_file() or path.suffix not in {".ts", ".tsx", ".js", ".jsx"}:
            continue
        rel = path.relative_to(root).as_posix()
        if ".test." in path.name or "/design-system/" in rel:
            continue
        source = path.read_text(encoding="utf-8")
        lines = source.splitlines()
        for idx, line in enumerate(lines, start=1):
            stripped = line.lstrip()
            if stripped.startswith("//") or stripped.startswith("*"):
                continue
            if re.search(
                r"\b(?:export\s+)?function\s+[A-Za-z0-9_]*ErrorBoundary\s*\(",
                line,
            ) or re.search(
                r"\b(?:export\s+)?const\s+[A-Za-z0-9_]*ErrorBoundary\s*(?::[^=]+)?=\s*(?:\(|[A-Za-z0-9_]+\s*=>)",
                line,
            ):
                # Allow thin adapters that delegate directly to our class <ErrorBoundary ...>.
                window = "\n".join(lines[idx - 1 : min(len(lines), idx + 18)])
                if "<ErrorBoundary" in window:
                    continue
                violations.append(
                    f"[renderer-functional-error-boundary] {rel}:{idx}: ErrorBoundary must be a React class component or wrap <ErrorBoundary>"
                )
    return violations


def run_checks(root: Path, baseline: dict[str, int] | None = None) -> list[str]:
    violations = check_rust_sources(root) + check_renderer_error_boundaries(root)
    raw_counts = collect_renderer_raw_localstorage(root)
    allowed = baseline or {}
    for rel, count in sorted(raw_counts.items()):
        limit = allowed.get(rel, 0)
        if count > limit:
            violations.append(
                f"[renderer-raw-localstorage] {rel}: {count} raw localStorage call(s) exceed ratchet baseline {limit}; use resilience/safeStorage"
            )
    return violations


def self_test() -> None:
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "core/host/src/subscription").mkdir(parents=True)
        (root / "core/host/src/subscription/bad.rs").write_text(
            '#[cfg(test)]\nmod unit_tests { fn ok() { let _ = std::fs::read_dir("."); } }\n'
            'fn prod_after_test() { let _ = std::fs::read_dir("."); }\n',
            encoding="utf-8",
        )
        (root / "core/host/src/bots").mkdir(parents=True)
        (root / "core/host/src/bots/bad.rs").write_text(
            "async fn multiline_body(resp: R) {\n    let _ = resp\n        .bytes()\n        .await;\n}\n",
            encoding="utf-8",
        )
        (root / "core/host/src/gateway").mkdir(parents=True)
        # Production code AFTER early `#[cfg(test)] mod ...;`, `#[cfg(test)]` struct fields, block field values,
        # and comparison `<` inside field initializers must ALL still be checked!
        server_fixture = (
            '#[cfg(test)]\n#[path = "vault_liveness_tests.rs"]\nmod vault_liveness_tests;\n'
            "struct Slot {\n    x: u8,\n    #[cfg(test)]\n    last_prepared_inputs: Option<Result<Vec<u8>, String>>,\n}\n"
            "struct Host { ok: bool }\n"
            "impl Slot {\n    fn new() -> Self {\n        Self {\n            x: 0,\n            #[cfg(test)]\n            last_prepared_inputs: None,\n        }\n    }\n}\n"
            "struct ConnectionGuard;\n"
            "fn turbofish_struct_literal_field_in_test() {\n    let _w = S {\n        #[cfg(test)]\n        fixture: Pair::<A, B> { value: credential_io::execute() },\n        prod: true,\n    };\n}\n"
            "fn block_field_after() {\n    let _x = S { #[cfg(test)] marker: { 1 } };\n    credential_io::execute();\n}\n"
            "fn cmp_field_after(a: i32, b: i32) {\n    let _y = S { #[cfg(test)] flag: a < b, prod: credential_io::execute(), };\n}\n"
            "fn tight_cmp_with_gt_after(a: i32, b: i32) {\n    let _z = S {\n        #[cfg(test)] flag: a<b,\n        prod: credential_io::execute(),\n        positive: a > 0\n    };\n}\n"
        )
        stripped_server = strip_rust_test_items(server_fixture)
        if (
            "struct Host { ok: bool }" not in stripped_server
            or "struct ConnectionGuard;" not in stripped_server
            or "positive: a > 0" not in stripped_server
        ):
            raise AssertionError(
                f"strip_rust_test_items swallowed production code after #[cfg(test)] field: {stripped_server!r}"
            )
        (root / "core/host/src/server.rs").write_text(server_fixture, encoding="utf-8")
        (root / "core/host/src/gateway/session.rs").write_text(
            '#[cfg(test)]\nmod brace_in_string_tests {\n    const BAD_JSON: &str = "{";\n    const RAW: &str = r#"{"unclosed"#;\n    const CH: char = \'{\';\n}\n'
            "fn prod_session_loop() { vault.idle(); }\n",
            encoding="utf-8",
        )
        (root / "clients/gui/renderer/src/bad").mkdir(parents=True)
        (root / "clients/gui/renderer/src/bad/widget.tsx").write_text(
            "export function FakeErrorBoundary({ children }: any) { localStorage.setItem('k', 'v'); JSON.parse(localStorage.getItem('k')!); return children; }\n",
            encoding="utf-8",
        )
        found = run_checks(root, baseline={})
        tags = {item.split("]", 1)[0].lstrip("[") for item in found}
        expected = {
            "rust-raw-read-dir",
            "rust-unbounded-http-body",
            "rust-sync-credential-io",
            "rust-host-loop-vault-idle",
            "renderer-raw-localstorage",
            "renderer-functional-error-boundary",
        }
        missing = expected - tags
        if missing:
            raise AssertionError(f"Self-test missed expected rules: {sorted(missing)}; got {found}")
        # Verify ALL 3 `credential_io::execute()` calls after block-valued, `a < b`, and `a<b ... a > 0` #[cfg(test)] fields were caught!
        sync_cred_hits = [v for v in found if v.startswith("[rust-sync-credential-io]")]
        if len(sync_cred_hits) != 3:
            raise AssertionError(
                f"Expected 3 rust-sync-credential-io violations (block + cmp + tight cmp/gt fields), got: {sync_cred_hits}"
            )
        # Verify test-only code inside `#[cfg(test)] mod unit_tests` was NOT flagged (only 1 read_dir violation).
        read_dir_hits = [v for v in found if v.startswith("[rust-raw-read-dir]")]
        if len(read_dir_hits) != 1:
            raise AssertionError(
                f"Expected exactly 1 read_dir violation after cfg(test), got: {read_dir_hits}"
            )
    print(
        "fault-isolation-gates self-test passed (6/6 rules triggered, incl. post-cfg(test) and multiline)"
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Check minimum-blast-radius static lint gates.")
    parser.add_argument(
        "--self-test", action="store_true", help="Run synthetic violation self-tests"
    )
    parser.add_argument(
        "--write-baseline",
        action="store_true",
        help="Write ratchet baseline for pre-existing renderer raw localStorage calls",
    )
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return 0
    if args.write_baseline:
        counts = dict(sorted(collect_renderer_raw_localstorage(ROOT).items()))
        BASELINE_PATH.write_text(
            json.dumps({"rendererRawLocalStorage": counts}, indent=2) + "\n", encoding="utf-8"
        )
        print(f"Wrote baseline ({sum(counts.values())} legacy entries across {len(counts)} files)")
        return 0
    baseline = {}
    if BASELINE_PATH.is_file():
        baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8")).get(
            "rendererRawLocalStorage", {}
        )
    violations = run_checks(ROOT, baseline=baseline)
    if violations:
        for item in violations:
            print(item, file=sys.stderr)
        print(f"fault-isolation-gates: {len(violations)} violation(s) found", file=sys.stderr)
        return 1
    print("fault-isolation-gates: passed (Rust + Renderer targeted checks)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
