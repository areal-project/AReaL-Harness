#!/usr/bin/env python3
"""Merge Queue risk classifier & O(log N) batch-failure culprit bisect helper.

Subcommands:
- `classify`: classifies a PR diff (`--base`/`--head` or `--files`) into `solo-core`
  (recommended batch = 1 isolation) vs `batch-fast` (safe for batch <= 3), outputting
  structured JSON rationale. Follows git/JSON conventions from `scripts/classify-fast-lane.py`.
- `bisect`: given an ordered batch of commits (`--commits`, `--range`, and/or `--prs`)
  and `--verify-cmd`, runs O(log N) binary search inside a disposable detached git
  worktree (automatically removed on exit) to isolate the first failing commit/PR.
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
HEX40_RE = re.compile(r"^[0-9a-f]{40}$")
PR_NUMBER_RE = re.compile(r"^[1-9][0-9]*$")
MAX_LOG_EXCERPT_CHARS = 4000

GIT_REPO_LOCAL_ENV_VARS = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
)

# High-blast-radius rules checked first (fail-closed ordering).
SOLO_CORE_PREFIX_RULES: tuple[tuple[str, str], ...] = (
    ("core/", "touches-core"),
    ("runtime/", "touches-runtime"),
    ("schemas/", "touches-schemas"),
    (".github/workflows/", "touches-github-workflows"),
    (".githooks/", "touches-githooks"),
    ("services/", "touches-shared-service"),
    ("upstream/", "touches-upstream"),
    ("clients/client-core/", "touches-shared-native-client"),
    ("clients/client-transport/", "touches-shared-native-client"),
    ("clients/cli/", "touches-shared-native-client"),
    ("clients/tui/", "touches-shared-native-client"),
)

SOLO_CORE_EXACT_FILES: dict[str, str] = {
    "Cargo.toml": "touches-shared-toolchain",
    "Cargo.lock": "touches-shared-toolchain",
    "rust-toolchain.toml": "touches-shared-toolchain",
    "Makefile": "touches-shared-toolchain",
    "pyproject.toml": "touches-shared-toolchain",
    "uv.lock": "touches-shared-toolchain",
    "package.json": "touches-shared-toolchain",
    "package-lock.json": "touches-shared-toolchain",
    ".node-version": "touches-shared-toolchain",
    "clients/nsh/package.json": "touches-shared-toolchain",
    "clients/nsh/package-lock.json": "touches-shared-toolchain",
    "clients/gui/package.json": "touches-shared-toolchain",
    "clients/gui/package-lock.json": "touches-shared-toolchain",
    "scripts/git-hooks.py": "touches-ci-or-gate-script",
    "scripts/classify-fast-lane.py": "touches-ci-or-gate-script",
    "scripts/check-workflows.py": "touches-ci-or-gate-script",
    "scripts/set-version.py": "touches-packaging-or-signing",
}

SOLO_CORE_GLOB_RULES: tuple[tuple[str, str], ...] = (
    ("*.plist", "touches-packaging-or-signing"),
    ("*.entitlements", "touches-packaging-or-signing"),
    ("*.cer", "touches-packaging-or-signing"),
    ("*.p12", "touches-packaging-or-signing"),
    ("*.mobileprovision", "touches-packaging-or-signing"),
    ("scripts/*sign*", "touches-packaging-or-signing"),
    ("scripts/*package*", "touches-packaging-or-signing"),
    ("scripts/*pack*", "touches-packaging-or-signing"),
    ("scripts/*release*", "touches-packaging-or-signing"),
    ("scripts/*install*", "touches-packaging-or-signing"),
    ("scripts/*upgrade*", "touches-packaging-or-signing"),
    ("scripts/*homebrew*", "touches-packaging-or-signing"),
    ("scripts/ci-*", "touches-ci-or-gate-script"),
    ("scripts/generate-*", "touches-ci-or-gate-script"),
    ("scripts/sync-*", "touches-packaging-or-signing"),
    ("clients/*/scripts/*sign*", "touches-packaging-or-signing"),
    ("clients/*/scripts/*package*", "touches-packaging-or-signing"),
    ("clients/*/scripts/*pack*", "touches-packaging-or-signing"),
    ("clients/*/scripts/*release*", "touches-packaging-or-signing"),
)

# Explicit safe-to-batch allowlist (checked only after solo-core rules).
BATCH_FAST_PREFIX_RULES: tuple[tuple[str, str], ...] = (
    ("clients/nsh/features/", "isolated-nsh-feature"),
    ("clients/nsh/src/", "nsh-ui"),
    ("clients/nsh/components/", "nsh-ui"),
    ("clients/nsh/styles/", "nsh-ui"),
    ("clients/nsh/verification/", "nsh-verification-or-test"),
    ("clients/nsh/generated/", "nsh-ui"),
    ("clients/nsh/tests/", "tests"),
    ("clients/nsh/__tests__/", "tests"),
    ("clients/gui/packages/", "gui-ui"),
    ("clients/gui/apps/", "gui-ui"),
    ("clients/gui/src/", "gui-ui"),
    ("clients/gui/tests/", "tests"),
    ("packages/ui-tokens/", "ui-tokens"),
    ("design/", "ui-design"),
    ("tests/", "tests"),
    ("scripts/tests/", "tests"),
    ("docs/", "docs"),
)

BATCH_FAST_GLOB_RULES: tuple[tuple[str, str], ...] = (
    ("*.md", "docs"),
    ("*/*.md", "docs"),
    ("**/__tests__/*", "tests"),
    ("*.test.*", "tests"),
    ("*.spec.*", "tests"),
)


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


def _normalize_repo_path(raw: str) -> str:
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def _classify_single_path(path: str) -> tuple[str, str]:
    """Return `('solo-core' | 'batch-fast', reason)` for a normalized repository path."""
    parts = path.split("/")
    if not path or path.startswith("/") or ".." in parts:
        return ("solo-core", "unsafe-or-traversal-path-fail-closed")

    if path in SOLO_CORE_EXACT_FILES:
        return ("solo-core", SOLO_CORE_EXACT_FILES[path])

    for prefix, reason in SOLO_CORE_PREFIX_RULES:
        if path.startswith(prefix):
            return ("solo-core", reason)

    for pattern, reason in SOLO_CORE_GLOB_RULES:
        if fnmatch.fnmatch(path, pattern) or fnmatch.fnmatch(Path(path).name, pattern):
            return ("solo-core", reason)

    for prefix, reason in BATCH_FAST_PREFIX_RULES:
        if path.startswith(prefix):
            return ("batch-fast", reason)

    for pattern, reason in BATCH_FAST_GLOB_RULES:
        if fnmatch.fnmatch(path, pattern) or fnmatch.fnmatch(Path(path).name, pattern):
            return ("batch-fast", reason)

    return ("solo-core", "unclassified-path-fail-closed")


def classify_paths(
    paths: list[str],
    *,
    base_ref: str | None = None,
    base_sha: str | None = None,
    head_ref: str | None = None,
    head_sha: str | None = None,
) -> dict[str, object]:
    """Classify changed file paths into Merge Queue `solo-core` (batch=1) vs `batch-fast` (<=3)."""
    normalized = list(dict.fromkeys(_normalize_repo_path(p) for p in paths if p and p.strip()))
    solo_matches: list[dict[str, str]] = []
    fast_matches: list[dict[str, str]] = []

    for path in normalized:
        bucket, reason = _classify_single_path(path)
        entry = {"path": path, "reason": reason}
        if bucket == "solo-core":
            solo_matches.append(entry)
        else:
            fast_matches.append(entry)

    if solo_matches:
        policy = "solo-core"
        recommended_batch_size = 1
        max_batch_size = 1
        reason_counts: dict[str, list[str]] = {}
        for item in solo_matches:
            reason_counts.setdefault(item["reason"], []).append(item["path"])
        rationale = [
            f"{reason}: {', '.join(matched_paths[:5])}"
            + (f" (+{len(matched_paths) - 5} more)" if len(matched_paths) > 5 else "")
            for reason, matched_paths in reason_counts.items()
        ]
    else:
        policy = "batch-fast"
        recommended_batch_size = 3
        max_batch_size = 3
        if not normalized:
            rationale = ["no changed files detected; safe for batched merge queue"]
        else:
            reason_counts = {}
            for item in fast_matches:
                reason_counts.setdefault(item["reason"], []).append(item["path"])
            rationale = [
                f"{reason}: {len(matched_paths)} file(s)"
                for reason, matched_paths in reason_counts.items()
            ]

    return {
        "schemaVersion": 1,
        "policy": policy,
        "recommendedBatchSize": recommended_batch_size,
        "maxBatchSize": max_batch_size,
        "changedFiles": normalized,
        "soloCoreMatches": solo_matches,
        "batchFastMatches": fast_matches,
        "rationale": rationale,
        "baseRef": base_ref,
        "baseSha": base_sha,
        "headRef": head_ref,
        "headSha": head_sha,
    }


def list_changed_files_from_git(
    repo: Path,
    base_ref: str | None,
    head_ref: str,
) -> tuple[str, str, str, str, list[str]]:
    """Collect changed file paths (including both ends of renames) between base and head."""
    resolved_base_ref = base_ref or detect_default_base(repo)
    base_sha = resolve_commit(repo, resolved_base_ref)
    head_sha = resolve_commit(repo, head_ref)

    mb_proc = _git(repo, "merge-base", base_sha, head_sha, check=False)
    diff_start = mb_proc.stdout.strip() if mb_proc.returncode == 0 else base_sha

    diff_proc = _git(
        repo,
        "diff",
        "--raw",
        "-z",
        "--find-renames",
        diff_start,
        head_sha,
        check=True,
        binary=True,
    )
    paths: list[str] = []
    if diff_proc.stdout:
        parts = diff_proc.stdout.split(b"\0")
        if parts and parts[-1] == b"":
            parts.pop()
        idx = 0
        while idx < len(parts):
            header = parts[idx].decode("utf-8", errors="surrogateescape")
            idx += 1
            fields = header[1:].split(" ")
            if not header.startswith(":") or len(fields) != 5:
                raise ValueError(f"malformed git raw diff header: {header!r}")
            status = fields[4]
            if idx >= len(parts):
                raise ValueError(f"missing path in git raw diff entry: {header!r}")
            first_path = parts[idx].decode("utf-8", errors="surrogateescape")
            idx += 1
            paths.append(first_path)
            if status.startswith(("R", "C")):
                if idx >= len(parts):
                    raise ValueError(f"missing rename/copy destination path: {header!r}")
                second_path = parts[idx].decode("utf-8", errors="surrogateescape")
                idx += 1
                paths.append(second_path)

    return resolved_base_ref, base_sha, head_ref, head_sha, list(dict.fromkeys(paths))


def _split_csv_args(values: list[str] | None) -> list[str]:
    if not values:
        return []
    out: list[str] = []
    for raw in values:
        for part in raw.split(","):
            item = part.strip()
            if item:
                out.append(item)
    return out


def _parse_pr_numbers(values: list[str] | None) -> list[int]:
    items = _split_csv_args(values)
    prs: list[int] = []
    for item in items:
        cleaned = item.lstrip("#")
        if not PR_NUMBER_RE.fullmatch(cleaned):
            raise ValueError(f"invalid PR number {item!r}")
        prs.append(int(cleaned))
    return prs


def _resolve_pr_to_commit(repo: Path, pr_num: int, search_ref: str = "HEAD") -> str:
    """Resolve a standalone PR number via local git refs or commit log subject."""
    for ref_candidate in (
        f"refs/pull/{pr_num}/merge",
        f"refs/pull/{pr_num}/head",
        f"pr-{pr_num}",
    ):
        probe = _git(
            repo, "rev-parse", "--verify", "--quiet", f"{ref_candidate}^{{commit}}", check=False
        )
        if probe.returncode == 0:
            sha = probe.stdout.strip()
            if HEX40_RE.fullmatch(sha):
                return sha

    log_proc = _git(
        repo,
        "log",
        "--max-count=200",
        "--format=%H%x00%s",
        search_ref,
        check=False,
    )
    if log_proc.returncode == 0:
        pr_patterns = (
            re.compile(rf"\(#{pr_num}\)\s*$"),
            re.compile(rf"\bMerge pull request #{pr_num}\b"),
            re.compile(rf"\bPR\s*#{pr_num}\b", re.IGNORECASE),
        )
        for line in log_proc.stdout.splitlines():
            sha, sep, subject = line.partition("\0")
            if not sep or not HEX40_RE.fullmatch(sha):
                continue
            if any(pat.search(subject) for pat in pr_patterns):
                return sha

    raise ValueError(
        f"unable to resolve PR #{pr_num} to a commit SHA; pass --commits or --range alongside --prs"
    )


def resolve_bisect_targets(
    repo: Path,
    *,
    commits: list[str] | None = None,
    commit_range: str | None = None,
    prs: list[str] | None = None,
    first_parent: bool = True,
) -> list[tuple[str, int | None]]:
    """Resolve ordered `[(sha, pr_or_none), ...]` candidates for Merge Queue bisect."""
    raw_commits = _split_csv_args(commits)
    pr_numbers = _parse_pr_numbers(prs)

    if raw_commits and commit_range:
        raise ValueError("specify either --commits or --range, not both")

    resolved_shas: list[str] = []
    if raw_commits:
        resolved_shas = [resolve_commit(repo, ref) for ref in raw_commits]
    elif commit_range:
        if ".." not in commit_range:
            raise ValueError(f"--range must be in 'base..head' form, got {commit_range!r}")
        rev_args = ["rev-list", "--reverse"]
        if first_parent:
            rev_args.append("--first-parent")
        rev_args.append(commit_range)
        proc = _git(repo, *rev_args, check=False)
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip() or f"exit {proc.returncode}"
            raise ValueError(f"failed to resolve range {commit_range!r}: {detail}")
        resolved_shas = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    elif pr_numbers:
        resolved_shas = [_resolve_pr_to_commit(repo, pr_num) for pr_num in pr_numbers]
    else:
        raise ValueError("must specify one of --commits, --range, or --prs")

    if not resolved_shas:
        raise ValueError("no commits found in bisect range")

    if pr_numbers:
        if len(pr_numbers) != len(resolved_shas):
            raise ValueError(
                f"--prs count ({len(pr_numbers)}) must match resolved commit count ({len(resolved_shas)})"
            )
        return list(zip(resolved_shas, pr_numbers))

    return [(sha, None) for sha in resolved_shas]


class BisectCancelledError(BaseException):
    """Raised when bisect is interrupted by SIGTERM/SIGINT so cleanup completes before exit."""

    def __init__(self, signum: int) -> None:
        self.signum = signum
        super().__init__(f"bisect interrupted by signal {signum}")


def _kill_process_group(pid: int, sig: int = signal.SIGKILL) -> None:
    try:
        os.killpg(pid, sig)
    except OSError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass


def _terminate_process_group(
    proc: subprocess.Popen[Any],
    *,
    force_immediate: bool = False,
    grace_sec: float = 0.5,
) -> None:
    """Idempotently terminate a child subprocess and its entire process group."""
    pgid = proc.pid
    if not force_immediate and proc.poll() is None:
        _kill_process_group(pgid, signal.SIGTERM)
        try:
            proc.wait(timeout=grace_sec)
        except subprocess.TimeoutExpired:
            pass

    if proc.poll() is None:
        _kill_process_group(pgid, signal.SIGKILL)
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            pass
    else:
        try:
            os.killpg(pgid, signal.SIGKILL)
        except OSError:
            pass

    deadline = time.monotonic() + 1.0
    while time.monotonic() < deadline:
        try:
            os.killpg(pgid, 0)
        except (ProcessLookupError, PermissionError):
            break
        time.sleep(0.01)


def _cleanup_disposable_worktree(repo: Path, worktree_path: Path, tmp_root: Path) -> None:
    """Idempotently remove a disposable detached worktree, its temp dir, and prune git metadata."""
    _git(repo, "worktree", "remove", "--force", str(worktree_path), check=False)
    shutil.rmtree(tmp_root, ignore_errors=True)
    _git(repo, "worktree", "prune", check=False)


def _run_verify_in_worktree(
    worktree: Path,
    verify_cmd: str,
    *,
    timeout_sec: float | None = 300.0,
    max_log_chars: int = MAX_LOG_EXCERPT_CHARS,
) -> tuple[bool, int, float, bool, str]:
    """Run verification command inside the isolated worktree with sanitized git env."""
    timed_out = False
    with tempfile.TemporaryFile() as combined_tmp:
        start_ns = time.perf_counter_ns()
        proc = subprocess.Popen(
            ["/bin/sh", "-c", verify_cmd],
            cwd=worktree,
            env=_sanitized_git_env(),
            stdout=combined_tmp,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            exit_code = proc.wait(timeout=timeout_sec)
        except subprocess.TimeoutExpired:
            timed_out = True
            _terminate_process_group(proc, force_immediate=True)
            exit_code = proc.returncode if proc.returncode is not None else -signal.SIGKILL
        except BaseException:
            _terminate_process_group(proc)
            raise
        duration_ms = (time.perf_counter_ns() - start_ns) / 1_000_000.0

        combined_tmp.flush()
        combined_tmp.seek(0)
        raw_log = combined_tmp.read().decode("utf-8", errors="replace").strip()

    if timed_out:
        suffix = f"\n[timeout after {timeout_sec}s]"
        raw_log = (raw_log + suffix).strip()
        if exit_code == 0:
            exit_code = -signal.SIGKILL

    if len(raw_log) > max_log_chars:
        excerpt = f"...(truncated)\n{raw_log[-max_log_chars:]}"
    else:
        excerpt = raw_log

    passed = (exit_code == 0) and (not timed_out)
    return passed, exit_code, round(duration_ms, 3), timed_out, excerpt


def bisect_batch(
    repo: Path,
    targets: list[tuple[str, int | None]],
    verify_cmd: str,
    *,
    verify_base: str | None = None,
    timeout_sec: float | None = 300.0,
    max_log_chars: int = MAX_LOG_EXCERPT_CHARS,
) -> dict[str, object]:
    """Run O(log N) binary search in a disposable detached git worktree to isolate first failing commit."""
    if not targets:
        raise ValueError("targets cannot be empty")
    if not verify_cmd or not verify_cmd.strip():
        raise ValueError("--verify-cmd cannot be empty")

    base_sha = resolve_commit(repo, verify_base) if verify_base else None
    initial_sha = base_sha or targets[0][0]
    steps: list[dict[str, object]] = []

    cancelled = False
    cleaning_up = False
    received_signum: int | None = None
    prev_handlers: dict[int, Any] = {}

    def _handle_signal(signum: int, _frame: object) -> None:
        nonlocal cancelled, received_signum
        if received_signum is None:
            received_signum = signum
        if not cancelled and not cleaning_up:
            cancelled = True
            raise BisectCancelledError(signum)

    if threading.current_thread() is threading.main_thread():
        for sig in (signal.SIGTERM, signal.SIGINT):
            prev_handlers[sig] = signal.getsignal(sig)
            signal.signal(sig, _handle_signal)

    tmp_root: Path | None = None
    worktree_path: Path | None = None
    base_failed_excerpt: str | None = None
    culprit_idx: int | None = None
    culprit_excerpt = ""

    try:
        tmp_root = Path(tempfile.mkdtemp(prefix="areal-mq-bisect-"))
        worktree_path = tmp_root / "wt"
        add_proc = _git(
            repo,
            "worktree",
            "add",
            "--detach",
            "--force",
            str(worktree_path),
            initial_sha,
            check=False,
        )
        if add_proc.returncode != 0:
            detail = (add_proc.stderr or add_proc.stdout or "").strip()
            raise RuntimeError(f"failed to create disposable git worktree: {detail}")

        def _checkout_and_verify(
            sha: str, index: int | None, pr_num: int | None
        ) -> tuple[bool, str]:
            assert worktree_path is not None
            co_proc = _git(
                worktree_path,
                "checkout",
                "--detach",
                "--force",
                sha,
                check=False,
            )
            if co_proc.returncode != 0:
                detail = (co_proc.stderr or co_proc.stdout or "").strip()
                raise RuntimeError(f"failed to checkout {sha} in disposable worktree: {detail}")
            _git(worktree_path, "clean", "-fdx", check=False)

            passed, exit_code, duration_ms, timed_out, excerpt = _run_verify_in_worktree(
                worktree_path,
                verify_cmd,
                timeout_sec=timeout_sec,
                max_log_chars=max_log_chars,
            )
            steps.append(
                {
                    "step": len(steps) + 1,
                    "index": index,
                    "sha": sha,
                    "pr": pr_num,
                    "passed": passed,
                    "exitCode": exit_code,
                    "durationMs": duration_ms,
                    "timedOut": timed_out,
                }
            )
            return passed, excerpt

        if base_sha is not None:
            base_ok, base_excerpt = _checkout_and_verify(base_sha, -1, None)
            if not base_ok:
                base_failed_excerpt = base_excerpt

        if base_failed_excerpt is None:
            lo = 0
            hi = len(targets) - 1

            while lo <= hi:
                mid = (lo + hi) // 2
                sha, pr_num = targets[mid]
                passed, excerpt = _checkout_and_verify(sha, mid, pr_num)
                if passed:
                    lo = mid + 1
                else:
                    culprit_idx = mid
                    culprit_excerpt = excerpt
                    hi = mid - 1
    finally:
        cleaning_up = True
        try:
            if tmp_root is not None and worktree_path is not None:
                _cleanup_disposable_worktree(repo, worktree_path, tmp_root)
            elif tmp_root is not None:
                shutil.rmtree(tmp_root, ignore_errors=True)
        finally:
            for sig, prev in prev_handlers.items():
                signal.signal(sig, prev)

    if received_signum is not None:
        raise BisectCancelledError(received_signum)

    if base_failed_excerpt is not None:
        return {
            "schemaVersion": 1,
            "status": "base_already_failed",
            "culprit_sha": None,
            "culprit_index": None,
            "culprit_pr": None,
            "healthy_commits": [],
            "healthy_prs": [],
            "subsequent_commits": [sha for sha, _ in targets],
            "subsequent_prs": [pr for _, pr in targets if pr is not None],
            "steps_run": len(steps),
            "total_commits": len(targets),
            "steps": steps,
            "logs_excerpt": base_failed_excerpt,
            "verify_cmd": verify_cmd,
        }

    if culprit_idx is None:
        return {
            "schemaVersion": 1,
            "status": "no_failure_reproduced",
            "culprit_sha": None,
            "culprit_index": None,
            "culprit_pr": None,
            "healthy_commits": [sha for sha, _ in targets],
            "healthy_prs": [pr for _, pr in targets if pr is not None],
            "subsequent_commits": [],
            "subsequent_prs": [],
            "steps_run": len(steps),
            "total_commits": len(targets),
            "steps": steps,
            "logs_excerpt": "",
            "verify_cmd": verify_cmd,
        }

    culprit_sha, culprit_pr = targets[culprit_idx]
    healthy_slice = targets[:culprit_idx]
    subsequent_slice = targets[culprit_idx + 1 :]
    return {
        "schemaVersion": 1,
        "status": "culprit_found",
        "culprit_sha": culprit_sha,
        "culprit_index": culprit_idx,
        "culprit_pr": culprit_pr,
        "healthy_commits": [sha for sha, _ in healthy_slice],
        "healthy_prs": [pr for _, pr in healthy_slice if pr is not None],
        "subsequent_commits": [sha for sha, _ in subsequent_slice],
        "subsequent_prs": [pr for _, pr in subsequent_slice if pr is not None],
        "steps_run": len(steps),
        "total_commits": len(targets),
        "steps": steps,
        "logs_excerpt": culprit_excerpt,
        "verify_cmd": verify_cmd,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Merge Queue risk classifier (solo-core vs batch-fast) and O(log N) bisect helper."
    )
    subparsers = parser.add_subparsers(dest="subcommand", required=True)

    classify_p = subparsers.add_parser(
        "classify",
        help="Classify a PR diff into solo-core (batch=1) vs batch-fast (batch<=3)",
    )
    classify_p.add_argument(
        "--repo", type=Path, default=ROOT, help="Git repository or worktree root"
    )
    classify_p.add_argument(
        "--base", default=None, help="Base git ref (defaults to areal.ciBase / origin/main / main)"
    )
    classify_p.add_argument("--head", default="HEAD", help="Head git ref (default: HEAD)")
    classify_p.add_argument(
        "--files",
        nargs="+",
        default=None,
        help="Explicit changed file paths (space- or comma-separated) instead of git diff",
    )
    classify_p.add_argument("--json-out", type=Path, default=None, help="Optional JSON output path")

    bisect_p = subparsers.add_parser(
        "bisect",
        help="Run O(log N) binary search in a disposable detached git worktree to isolate first failing commit",
    )
    bisect_p.add_argument("--repo", type=Path, default=ROOT, help="Git repository or worktree root")
    bisect_p.add_argument(
        "--commits",
        action="append",
        default=None,
        help="Ordered commit SHAs/refs (comma-separated or repeatable)",
    )
    bisect_p.add_argument(
        "--range",
        dest="commit_range",
        default=None,
        help="Git commit range `base..merge_group_head`",
    )
    bisect_p.add_argument(
        "--prs",
        action="append",
        default=None,
        help="Ordered PR numbers (comma-separated or repeatable), paired with commits/range or standalone",
    )
    bisect_p.add_argument(
        "--no-first-parent",
        action="store_true",
        help="Do not pass --first-parent when expanding --range",
    )
    bisect_p.add_argument(
        "--verify-cmd",
        required=True,
        help="Shell command to run at each bisect step (exit 0 = healthy, non-zero = failed)",
    )
    bisect_p.add_argument(
        "--verify-base",
        default=None,
        help="Optional base ref to verify before bisecting the batch",
    )
    bisect_p.add_argument(
        "--timeout-sec",
        type=float,
        default=300.0,
        help="Per-step verification command timeout in seconds (default: 300)",
    )
    bisect_p.add_argument(
        "--max-log-chars",
        type=int,
        default=MAX_LOG_EXCERPT_CHARS,
        help=f"Maximum characters in logs_excerpt (default: {MAX_LOG_EXCERPT_CHARS})",
    )
    bisect_p.add_argument("--json-out", type=Path, default=None, help="Optional JSON output path")
    return parser


def _emit_json(payload: dict[str, object], json_out: Path | None) -> None:
    encoded = json.dumps(payload, indent=2, ensure_ascii=False)
    if json_out is not None:
        json_out.parent.mkdir(parents=True, exist_ok=True)
        json_out.write_text(encoded + "\n", encoding="utf-8")
    print(encoded)


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.subcommand == "classify":
        try:
            if args.files is not None:
                files = _split_csv_args(args.files)
                result = classify_paths(files)
            else:
                base_ref, base_sha, head_ref, head_sha, files = list_changed_files_from_git(
                    args.repo, args.base, args.head
                )
                result = classify_paths(
                    files,
                    base_ref=base_ref,
                    base_sha=base_sha,
                    head_ref=head_ref,
                    head_sha=head_sha,
                )
        except (ValueError, subprocess.CalledProcessError) as exc:
            _emit_json({"schemaVersion": 1, "status": "error", "error": str(exc)}, args.json_out)
            return 2

        _emit_json(result, args.json_out)
        return 0

    if args.subcommand == "bisect":
        try:
            targets = resolve_bisect_targets(
                args.repo,
                commits=args.commits,
                commit_range=args.commit_range,
                prs=args.prs,
                first_parent=not args.no_first_parent,
            )
            result = bisect_batch(
                args.repo,
                targets,
                args.verify_cmd,
                verify_base=args.verify_base,
                timeout_sec=args.timeout_sec,
                max_log_chars=args.max_log_chars,
            )
        except BisectCancelledError as exc:
            return 128 + exc.signum
        except (ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
            _emit_json({"schemaVersion": 1, "status": "error", "error": str(exc)}, args.json_out)
            return 2

        _emit_json(result, args.json_out)
        return 1 if result["status"] == "base_already_failed" else 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
