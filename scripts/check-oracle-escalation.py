#!/usr/bin/env python3
"""检测受保护验证/契约预言机文件变更，发出零阻塞软升级信号并校验清单完整性。"""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
from pathlib import Path
import subprocess
import sys

MANIFEST_REL = "schemas/protected-oracles.json"
RECOMMENDED_REVIEW_TIER = 2


def _norm(path: str) -> str:
    p = path.replace("\\", "/")
    while p.startswith("./"):
        p = p[2:]
    return p


def _git(root: Path, *args: str) -> bytes:
    return subprocess.check_output(["git", "--no-optional-locks", *args], cwd=root)


def _matches(path: str, pattern: str) -> bool:
    if fnmatch.fnmatchcase(path, pattern):
        return True
    return "**/" in pattern and fnmatch.fnmatchcase(path, pattern.replace("**/", ""))


def parse_manifest(data: object) -> list[dict[str, str]]:
    ver = data.get("schemaVersion") if isinstance(data, dict) else None
    entries = data.get("oracles") if isinstance(data, dict) else None
    if type(ver) is not int or ver != 1 or not isinstance(entries, list) or not entries:
        raise ValueError("oracle manifest requires schemaVersion 1 and non-empty oracles list")
    parsed, seen = [], set()
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError("oracle entry must be an object")
        pattern, reason = entry.get("pattern"), entry.get("reason")
        if not isinstance(pattern, str) or not pattern.strip():
            raise ValueError("oracle entry missing non-empty pattern")
        norm = _norm(pattern.strip())
        if norm.startswith("/") or ".." in Path(norm).parts or norm in seen:
            raise ValueError(f"invalid or duplicate oracle pattern: {pattern}")
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError(f"oracle entry missing reason: {norm}")
        seen.add(norm)
        parsed.append({"pattern": norm, "reason": reason.strip()})
    return parsed


def _git_show(root: Path, rev: str, rel: str) -> subprocess.CompletedProcess[bytes]:
    cmd = ["git", "--no-optional-locks", "show", f"{rev}:{rel}"]
    return subprocess.run(cmd, cwd=root, capture_output=True, check=False)


def _git_manifest(root: Path, rev: str, rel: str) -> list[dict[str, str]]:
    proc = _git_show(root, rev, rel)
    if proc.returncode != 0 or not proc.stdout:
        return []
    return parse_manifest(json.loads(proc.stdout.decode()))


def load_effective_oracles(
    root: Path,
    manifest: str = MANIFEST_REL,
    base: str | None = None,
    head: str | None = None,
    *,
    allow_missing: bool = False,
    fallback_to_base: bool = False,
) -> list[dict[str, str]]:
    is_abs, rel = Path(manifest).is_absolute(), _norm(manifest)
    path = Path(manifest) if is_abs else root / manifest
    current: list[dict[str, str]] = []
    try:
        if head and not is_abs:
            current = _git_manifest(root, head, rel)
        elif path.is_file():
            current = parse_manifest(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError, UnicodeDecodeError):
        if not fallback_to_base:
            raise
    # 合并基准提交清单防 PR 删改规避；损坏的旧基线仅告警，不阻断当前分支修复。
    base_entries: list[dict[str, str]] = []
    if base and not is_abs:
        try:
            base_entries = _git_manifest(root, base, rel)
        except (OSError, ValueError, UnicodeDecodeError) as exc:
            print(f"oracle-escalation: warning: invalid base manifest: {exc}", file=sys.stderr)
    if not current and not base_entries:
        if allow_missing:
            return []
        raise FileNotFoundError(f"oracle manifest not found: {manifest}")
    seen = {item["pattern"] for item in current}
    return [*current, *(item for item in base_entries if item["pattern"] not in seen)]


def validate_manifest(
    root: Path, manifest: str = MANIFEST_REL, *, head: str | None = None
) -> list[str]:
    is_abs, rel = Path(manifest).is_absolute(), _norm(manifest)
    try:
        if head and not is_abs:
            proc = _git_show(root, head, rel)
            if proc.returncode != 0:
                err = proc.stderr.decode("utf-8", errors="replace").strip()
                return [f"{manifest}: {err or f'missing in {head}'}"]
            oracles = parse_manifest(json.loads(proc.stdout.decode("utf-8")))
            raw = _git(root, "ls-tree", "-r", "--name-only", "-z", head).split(b"\0")
            tracked = [_norm(os.fsdecode(p)) for p in raw if p]
        else:
            path = Path(manifest) if is_abs else root / manifest
            oracles = parse_manifest(json.loads(path.read_text(encoding="utf-8")))
            raw = _git(root, "ls-files", "-z").split(b"\0")
            tracked = [_norm(os.fsdecode(p)) for p in raw if p and (root / os.fsdecode(p)).exists()]
    except (OSError, ValueError, UnicodeDecodeError, subprocess.CalledProcessError) as exc:
        return [f"{manifest}: {exc}"]
    return [
        f"{manifest}: pattern matches no tracked file: {item['pattern']}"
        for item in oracles
        if not any(_matches(p, item["pattern"]) for p in tracked)
    ]


def changed_paths(root: Path, base: str, head: str | None = None) -> list[str]:
    def rev(ref: str) -> str:
        cmd = ("rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")
        return _git(root, *cmd).decode().strip()

    base_sha = rev(base)
    diff = ("diff", "--name-only", "--no-renames", "-z")
    if head is not None:
        raw = _git(root, *diff, f"{base_sha}...{rev(head)}", "--")
    else:
        raw = (
            _git(root, *diff, base_sha, "--")
            + _git(root, *diff, "--cached", base_sha, "--")
            + _git(root, "ls-files", "--others", "--exclude-standard", "-z")
        )
    return sorted({_norm(os.fsdecode(p)) for p in raw.split(b"\0") if p})


def evaluate_paths(paths: list[str], oracles: list[dict[str, str]]) -> dict[str, object]:
    matched = []
    for path in sorted({_norm(p) for p in paths if p}):
        if hit := next((e for e in oracles if _matches(path, e["pattern"])), None):
            matched.append({"path": path, "pattern": hit["pattern"], "reason": hit["reason"]})
    return {
        "oracle_escalation": bool(matched),
        "recommended_review_tier": RECOMMENDED_REVIEW_TIER if matched else None,
        "matched": matched,
    }


def format_step_summary(report: dict[str, object]) -> str:
    esc = str.maketrans({"|": r"\|", "`": r"\`"})
    rows = [
        f"| `{m['path'].translate(esc)}` | `{m['pattern'].translate(esc)}` | {m['reason'].translate(esc)} |"
        for m in report["matched"]
    ]
    tier = report["recommended_review_tier"]
    head = (
        "### Oracle Escalation Notice (Non-Blocking)\n\n"
        f"- **oracle_escalation**: `true`\n- **recommended_review_tier**: `{tier}`\n\n"
        "| Path | Pattern | Reason |\n| --- | --- | --- |"
    )
    return "\n".join([head, *rows, ""])


def emit_notice(report: dict[str, object], *, as_json: bool = False) -> None:
    if as_json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    elif report["oracle_escalation"]:
        tier = report["recommended_review_tier"]
        print(f"oracle_escalation: true (recommended_review_tier: {tier}, non-blocking)")
        for m in report["matched"]:
            print(f"  - {m['path']} [{m['pattern']}]: {m['reason']}")
    if report["oracle_escalation"] and (summary := os.environ.get("GITHUB_STEP_SUMMARY", "")):
        try:
            with Path(summary).open("a", encoding="utf-8") as handle:
                handle.write(format_step_summary(report))
        except OSError as exc:
            print(f"oracle-escalation: warning: step summary skipped: {exc}", file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    for opt in ("--base", "--head"):
        p.add_argument(opt)
    p.add_argument("--files", nargs="*")
    p.add_argument("--manifest", default=MANIFEST_REL)
    p.add_argument("--json", action="store_true", dest="as_json")
    p.add_argument("--validate-manifest", action="store_true")
    args = p.parse_args(argv)
    root, check_only = Path.cwd(), args.base is None and args.files is None
    errs = validate_manifest(root, args.manifest, head=args.head) if args.validate_manifest else []
    if args.validate_manifest and check_only:
        payload = {"valid": not errs, **({"errors": errs} if errs else {"manifest": args.manifest})}
        plain = "\n".join(errs) if errs else f"oracle manifest ok: {args.manifest}"
        print(
            json.dumps(payload, indent=2) if args.as_json else plain,
            file=sys.stderr if errs and not args.as_json else sys.stdout,
        )
        return int(bool(errs))
    if check_only:
        p.error("provide --validate-manifest, --base <ref>, or --files <paths>")
    try:
        paths = args.files if args.files is not None else changed_paths(root, args.base, args.head)
        opts = {"allow_missing": bool(errs), "fallback_to_base": bool(errs)}
        oracles = load_effective_oracles(root, args.manifest, args.base, args.head, **opts)
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        print("\n".join(errs) if errs else f"oracle-escalation: {exc}", file=sys.stderr)
        return 1 if errs else 2
    emit_notice(evaluate_paths(paths, oracles), as_json=args.as_json)
    if errs:
        print("\n".join(errs), file=sys.stderr)
    return int(bool(errs))


if __name__ == "__main__":
    raise SystemExit(main())
