#!/usr/bin/env python3
"""Targeted static lint gates for minimum-blast-radius invariants (Slices 1-3).

Checks:
1. Rust: no raw `std::fs::read_dir` in subscription or recovery/operation modules (0-tolerance).
2. Rust: no unbounded `reqwest::Response` `.bytes()` / `.text()` in `core/host/src/bots/` (0-tolerance).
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


def strip_rust_tests(source: str) -> str:
    return source.split("#[cfg(test)]", 1)[0]


def strip_line_comments(source: str) -> list[tuple[int, str]]:
    out: list[tuple[int, str]] = []
    for idx, line in enumerate(source.splitlines(), start=1):
        stripped = line.lstrip()
        if stripped.startswith("//") or stripped.startswith("*"):
            continue
        out.append((idx, line))
    return out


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
        code = strip_rust_tests(path.read_text(encoding="utf-8"))
        for line_no, line in strip_line_comments(code):
            if re.search(r"\b(?:std::fs::)?read_dir\s*\(", line):
                rel_path = path.relative_to(root).as_posix()
                violations.append(
                    f"[rust-raw-read-dir] {rel_path}:{line_no}: use storage::json_records instead of raw read_dir"
                )

    # 2. No unbounded reqwest response .bytes()/.text() in core/host/src/bots/.
    bots_dir = root / "core/host/src/bots"
    bots_files: list[Path] = []
    if bots_dir.is_dir():
        bots_files.extend(sorted(bots_dir.rglob("*.rs")))
    bots_root = root / "core/host/src/bots.rs"
    if bots_root.is_file():
        bots_files.append(bots_root)
    for path in bots_files:
        if path.name.endswith("_tests.rs") or path.name == "tests.rs":
            continue
        code = strip_rust_tests(path.read_text(encoding="utf-8"))
        for line_no, line in strip_line_comments(code):
            if re.search(r"\.(?:bytes|text)\s*\(\s*\)\s*\.await", line):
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
        code = strip_rust_tests(path.read_text(encoding="utf-8"))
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
            'fn f() { let _ = std::fs::read_dir("."); }\n', encoding="utf-8"
        )
        (root / "core/host/src/bots").mkdir(parents=True)
        (root / "core/host/src/bots/bad.rs").write_text(
            "async fn f(r: R) { let _ = r.bytes().await; }\n", encoding="utf-8"
        )
        (root / "core/host/src/server.rs").write_text(
            "fn f() { credential_io::execute(); vault.idle(); }\n", encoding="utf-8"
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
    print("fault-isolation-gates self-test passed (6/6 rules triggered)")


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
