#!/usr/bin/env python3
"""检测受保护验证/契约预言机文件变更，发出零阻塞软升级信号并校验清单完整性。"""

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
    return _norm(p[2:]) if p.startswith("./") else p


def _write_safe(text: str, stream=None) -> None:
    out = sys.stdout if stream is None else stream
    enc = getattr(out, "encoding", None) or "utf-8"
    out.write(text.encode(enc, errors="backslashreplace").decode(enc, errors="replace"))


def _git(root: Path, *args: str) -> bytes:
    return subprocess.check_output(["git", "--no-optional-locks", *args], cwd=root)


def _git_show(root: Path, rev: str, rel: str):
    cmd = ["git", "--no-optional-locks", "show", f"{rev}:{rel}"]
    return subprocess.run(cmd, cwd=root, capture_output=True, check=False)


def _matches(path: str, pattern: str) -> bool:
    if fnmatch.fnmatchcase(path, pattern):
        return True
    return "**/" in pattern and fnmatch.fnmatchcase(path, pattern.replace("**/", ""))


def parse_manifest(data) -> list[dict[str, str]]:
    ver = data.get("schemaVersion") if isinstance(data, dict) else None
    entries = data.get("oracles") if isinstance(data, dict) else None
    if type(ver) is not int or ver != 1 or not isinstance(entries, list) or not entries:
        raise ValueError("oracle manifest requires schemaVersion 1 and non-empty oracles list")
    parsed, seen = [], set()
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError("oracle entry must be an object")
        pat, reason = entry.get("pattern"), entry.get("reason")
        norm = _norm(pat.strip()) if isinstance(pat, str) and pat.strip() else ""
        if not norm or norm.startswith("/") or ".." in Path(norm).parts or norm in seen:
            raise ValueError(f"invalid or duplicate oracle pattern: {pat}")
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError(f"oracle entry missing reason: {norm}")
        seen.add(norm)
        parsed.append({"pattern": norm, "reason": reason.strip()})
    return parsed


def load_effective_oracles(root: Path, manifest=MANIFEST_REL, base=None, head=None, **kw):
    def from_rev(rev):
        p = _git_show(root, rev, rel)
        return parse_manifest(json.loads(p.stdout)) if p.returncode == 0 and p.stdout else []

    is_abs, rel = Path(manifest).is_absolute(), _norm(manifest)
    path, current, base_entries = (Path(manifest) if is_abs else root / manifest), [], []
    try:
        if head and not is_abs:
            current = from_rev(head)
        elif path.is_file():
            current = parse_manifest(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError, UnicodeDecodeError):
        if not kw.get("fallback_to_base", False):
            raise
    # 合并基准提交清单防 PR 删改规避；损坏的旧基线仅告警，不阻断当前分支修复。
    if base and not is_abs:
        try:
            base_entries = from_rev(base)
        except (OSError, ValueError, UnicodeDecodeError) as exc:
            _write_safe(f"oracle-escalation: warning: invalid base manifest: {exc}\n", sys.stderr)
    if not current and not base_entries:
        if kw.get("allow_missing", False):
            return []
        raise FileNotFoundError(f"oracle manifest not found: {manifest}")
    seen = {item["pattern"] for item in current}
    return [*current, *(item for item in base_entries if item["pattern"] not in seen)]


def validate_manifest(root: Path, manifest=MANIFEST_REL, *, head=None):
    is_abs, rel = Path(manifest).is_absolute(), _norm(manifest)
    try:
        if head and not is_abs:
            proc = _git_show(root, head, rel)
            if proc.returncode != 0:
                err = proc.stderr.decode("utf-8", errors="replace").strip()
                return [f"{manifest}: {err or f'missing in {head}'}"]
            raw_json = proc.stdout.decode("utf-8")
            raw = _git(root, "ls-tree", "-r", "--name-only", "-z", head).split(b"\0")
            tracked = [_norm(os.fsdecode(p)) for p in raw if p]
        else:
            raw_json = (Path(manifest) if is_abs else root / manifest).read_text(encoding="utf-8")
            raw = _git(root, "ls-files", "-z").split(b"\0")
            tracked = [_norm(os.fsdecode(p)) for p in raw if p and (root / os.fsdecode(p)).exists()]
        oracles = parse_manifest(json.loads(raw_json))
    except (OSError, ValueError, UnicodeDecodeError, subprocess.CalledProcessError) as exc:
        return [f"{manifest}: {exc}"]
    return [
        f"{manifest}: pattern matches no tracked file: {item['pattern']}"
        for item in oracles
        if not any(_matches(p, item["pattern"]) for p in tracked)
    ]


def changed_paths(root: Path, base: str, head=None) -> list[str]:
    def rev(ref: str) -> str:
        cmd = ("rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")
        return _git(root, *cmd).decode().strip()

    base_sha, diff = rev(base), ("diff", "--name-only", "--no-renames", "-z")
    if head is not None:
        raw = _git(root, *diff, f"{base_sha}...{rev(head)}", "--")
    else:
        raw = (
            _git(root, *diff, base_sha, "--")
            + _git(root, *diff, "--cached", base_sha, "--")
            + _git(root, "ls-files", "--others", "--exclude-standard", "-z")
        )
    return sorted({_norm(os.fsdecode(p)) for p in raw.split(b"\0") if p})


def evaluate_paths(paths, oracles) -> dict[str, object]:
    matched = [
        {"path": path, "pattern": hit["pattern"], "reason": hit["reason"]}
        for path in sorted({_norm(p) for p in paths if p})
        if (hit := next((e for e in oracles if _matches(path, e["pattern"])), None))
    ]
    return {
        "oracle_escalation": bool(matched),
        "recommended_review_tier": RECOMMENDED_REVIEW_TIER if matched else None,
        "matched": matched,
    }


def emit_notice(report: dict[str, object], *, as_json: bool = False) -> None:
    def utf8(v):
        return v.encode("utf-8", errors="backslashreplace").decode("utf-8")

    safe = {**report, "matched": [{k: utf8(v) for k, v in m.items()} for m in report["matched"]]}
    tier = safe["recommended_review_tier"]
    try:
        if as_json:
            _write_safe(json.dumps(safe, ensure_ascii=True, indent=2) + "\n")
        elif safe["oracle_escalation"]:
            rows = [f"  - {m['path']} [{m['pattern']}]: {m['reason']}" for m in safe["matched"]]
            hdr = f"oracle_escalation: true (recommended_review_tier: {tier}, non-blocking)"
            _write_safe("\n".join([hdr, *rows]) + "\n")
    except (OSError, UnicodeError) as exc:
        _write_safe(f"oracle-escalation: warning: output skipped: {exc}\n", sys.stderr)
    if safe["oracle_escalation"] and (summary := os.environ.get("GITHUB_STEP_SUMMARY", "")):
        esc = str.maketrans({"|": r"\|", "`": r"\`"})
        rows = [
            f"| `{m['path'].translate(esc)}` | `{m['pattern'].translate(esc)}` | {m['reason'].translate(esc)} |"
            for m in safe["matched"]
        ]
        md = (
            "### Oracle Escalation Notice (Non-Blocking)\n\n"
            f"- **oracle_escalation**: `true`\n- **recommended_review_tier**: `{tier}`\n\n"
            "| Path | Pattern | Reason |\n| --- | --- | --- |\n" + "\n".join(rows) + "\n"
        )
        try:
            with Path(summary).open("a", encoding="utf-8", errors="backslashreplace") as handle:
                handle.write(md)
        except (OSError, UnicodeError) as exc:
            _write_safe(f"oracle-escalation: warning: step summary skipped: {exc}\n", sys.stderr)


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    for opt in ("--base", "--head", "--manifest"):
        p.add_argument(opt, default=MANIFEST_REL if opt == "--manifest" else None)
    p.add_argument("--files", nargs="*")
    for flag, dest in (("--json", "as_json"), ("--validate-manifest", "validate")):
        p.add_argument(flag, action="store_true", dest=dest)
    args = p.parse_args(argv)
    root, check_only = Path.cwd(), args.base is None and args.files is None
    errs = validate_manifest(root, args.manifest, head=args.head) if args.validate else []
    if args.validate and check_only:
        payload = {"valid": not errs, **({"errors": errs} if errs else {"manifest": args.manifest})}
        plain = "\n".join(errs) or f"oracle manifest ok: {args.manifest}"
        out = json.dumps(payload, indent=2) if args.as_json else plain
        _write_safe(out + "\n", sys.stderr if errs and not args.as_json else sys.stdout)
        return int(bool(errs))
    if check_only:
        p.error("provide --validate-manifest, --base <ref>, or --files <paths>")
    try:
        paths = args.files if args.files is not None else changed_paths(root, args.base, args.head)
        opts = {"allow_missing": bool(errs), "fallback_to_base": bool(errs)}
        oracles = load_effective_oracles(root, args.manifest, args.base, args.head, **opts)
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        _write_safe(("\n".join(errs) if errs else f"oracle-escalation: {exc}") + "\n", sys.stderr)
        return 1 if errs else 2
    emit_notice(evaluate_paths(paths, oracles), as_json=args.as_json)
    if errs:
        _write_safe("\n".join(errs) + "\n", sys.stderr)
    return int(bool(errs))


if __name__ == "__main__":
    raise SystemExit(main())
