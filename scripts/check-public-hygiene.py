#!/usr/bin/env python3
"""全仓公开内容防回归检查：拦截内部域名/专有词汇、本机绝对路径与高置信密钥。"""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]

SKIP_FILENAMES = frozenset(
    {
        "package-lock.json",
        "Cargo.lock",
        "uv.lock",
        "pnpm-lock.yaml",
        "yarn.lock",
        "skills-lock.json",
    }
)

SKIP_SUFFIXES = frozenset(
    {
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".ico",
        ".icns",
        ".woff",
        ".woff2",
        ".ttf",
        ".otf",
        ".pdf",
        ".zip",
        ".tar",
        ".gz",
        ".mp4",
        ".webm",
        ".mov",
        ".mp3",
        ".wav",
        ".sqlite",
        ".db",
        ".bin",
        ".svg",
        ".drawio",
    }
)

SKIP_DIRS = frozenset(
    {
        ".git",
        ".local",
        ".scratch",
        ".artideck",
        ".venv",
        "node_modules",
        "target",
        "dist",
        ".stage",
        "out",
    }
)

# 仅豁免自身、既有守卫脚本及已知受控的自签/单测密钥固件。
ALLOWED_GUARD_FILES = frozenset(
    {
        "scripts/check-public-hygiene.py",
        "scripts/tests/test_public_hygiene.py",
        "scripts/check-integration-boundaries.py",
        "clients/gui/scripts/verify-public.mjs",
        "tests/perf/tests/test_evidence.py",
        "tests/perf/tests/test_perf.py",
        "website/scripts/check.mjs",
    }
)

ALLOWED_TEST_PRIVATE_KEYS = frozenset(
    {
        "tests/fixtures/proxy/key.pem",
        "core/mcp/tests/fixtures/oauth-test-private.pem",
    }
)

RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "internal-term",
        re.compile(
            r"(?i)(?:"
            r"alipay\.com|"
            r"antgroup|antfin|antchat|antcode|jiuzhou|"
            r"playforge|arenaonline|pa-sandboxd|"
            r"registry\.npmmirror|registry\.npm\.alibaba|"
            r"AReaLGameAgent|"
            r"\bBUC\b|\bHTNN\b|\bArtideck\b|"
            r"蚂蚁集团|蚂蚁钉|蚂蚁代码|九州发布"
            r")"
        ),
    ),
    (
        "machine-path",
        re.compile(r"/Users/(?!example\b)[A-Za-z0-9._-]+|/private/var/folders/"),
    ),
    (
        "private-key",
        re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"),
    ),
    (
        "secret-token",
        re.compile(
            r"\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b|"
            r"\bLTAI[0-9A-Za-z]{12,}\b|"
            r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|"
            r"\bgithub_pat_[A-Za-z0-9_]{20,}\b|"
            r"(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|live-|test-)[A-Za-z0-9_-]{20,}\b|"
            r"\bAIza[0-9A-Za-z_-]{35}\b|"
            r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b|"
            r"\bglpat-[0-9A-Za-z_-]{20,}\b|"
            r"\bhf_[A-Za-z0-9]{20,}\b"
        ),
    ),
)


def list_files(root: Path, explicit: list[str] | None = None) -> list[str]:
    if explicit:
        return sorted(explicit)
    if (root / ".git").exists():
        raw = subprocess.check_output(["git", "ls-files", "-z"], cwd=root).decode("utf-8", "ignore")
        return [item for item in raw.split("\0") if item]
    found: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for filename in filenames:
            rel = Path(dirpath, filename).relative_to(root).as_posix()
            found.append(rel)
    return sorted(found)


def should_skip(rel: str) -> bool:
    path = Path(rel)
    if path.name in SKIP_FILENAMES or path.suffix.lower() in SKIP_SUFFIXES:
        return True
    if any(part in SKIP_DIRS for part in path.parts):
        return True
    return rel in ALLOWED_GUARD_FILES


def check_root(root: Path, explicit: list[str] | None = None) -> list[str]:
    errors: list[str] = []
    for rel in list_files(root, explicit):
        if should_skip(rel):
            continue
        target = root / rel
        if not target.is_file() or target.is_symlink():
            continue
        try:
            text = target.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for lineno, line in enumerate(text.splitlines(), 1):
            for rule_name, pattern in RULES:
                if rule_name == "private-key" and rel in ALLOWED_TEST_PRIVATE_KEYS:
                    continue
                match = pattern.search(line)
                if match:
                    errors.append(f"{rel}:{lineno}: [{rule_name}] forbidden token matched")
                    break
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Check repository for internal terms, machine paths, and secrets."
    )
    parser.add_argument(
        "--root", type=Path, default=ROOT, help="Repository or staged snapshot root to scan."
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="Scan all tracked repository files (default when no positional files are passed).",
    )
    parser.add_argument("files", nargs="*", help="Optional relative file paths to scan.")
    args = parser.parse_args(argv)
    errors = check_root(
        args.root.resolve(), None if args.all and not args.files else (args.files or None)
    )
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print("public hygiene: repository passed internal-term, path, and secret checks")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
