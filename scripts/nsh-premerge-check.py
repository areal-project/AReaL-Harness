#!/usr/bin/env python3
"""本地 NSH 预合并批量/二分验收工具。

在临时 detached git worktree 中按序合入 1–3 个候选提交（或 PR 编号）并执行无头 NSH 回归：
- 整批通过直接退出 0，输出包含 mergedRefs 的 JSON 摘要；
- 2–3 个候选整批失败时自动执行 O(log N) 二分与两两语义碰撞检测（如 #633×#634），
  输出 culprits、collisions 与已验证可合并通过的 cleanRefs；
- 无论通过、失败、冲突或异常中断，finally 始终强制清理临时 worktree。
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from itertools import combinations
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_BASE = "origin/main"
DEFAULT_CMD = ["bash", "clients/nsh/scripts/smoke.sh", "--skip-visual"]
MAX_CANDIDATES = 3


@dataclass(frozen=True)
class Candidate:
    ref: str
    sha: str


@dataclass(frozen=True)
class TrialResult:
    refs: tuple[str, ...]
    passed: bool
    reason: str
    exit_code: int | None
    duration_ms: int
    conflict_ref: str | None = None
    output_tail: str = ""

    def to_dict(self) -> dict[str, object]:
        payload: dict[str, object] = {
            "refs": list(self.refs),
            "passed": self.passed,
            "reason": self.reason,
            "exitCode": self.exit_code,
            "durationMs": self.duration_ms,
        }
        if self.conflict_ref is not None:
            payload["conflictRef"] = self.conflict_ref
        if self.output_tail:
            payload["outputTail"] = self.output_tail
        return payload


def _git(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "GIT_TRACE2_EVENT": "0"}
    return subprocess.run(
        ["git", "--no-optional-locks", *args],
        cwd=repo,
        env=env,
        capture_output=True,
        text=True,
        check=check,
    )


def resolve_commit(repo: Path, ref: str) -> str:
    proc = _git(repo, "rev-parse", "--verify", f"{ref}^{{commit}}", check=False)
    if proc.returncode != 0:
        detail = proc.stderr.strip() or proc.stdout.strip() or f"exit {proc.returncode}"
        raise ValueError(f"unable to resolve git ref {ref!r}: {detail}")
    return proc.stdout.strip()


def resolve_pr_candidate(repo: Path, remote: str, pr_number: int) -> Candidate:
    if pr_number <= 0:
        raise ValueError(f"PR number must be positive: {pr_number}")
    label = f"pr#{pr_number}"
    fetch = _git(repo, "fetch", "--no-tags", remote, f"pull/{pr_number}/head", check=False)
    if fetch.returncode != 0:
        detail = fetch.stderr.strip() or fetch.stdout.strip() or f"exit {fetch.returncode}"
        raise ValueError(f"failed to fetch {label} from {remote}: {detail}")
    sha = resolve_commit(repo, "FETCH_HEAD")
    return Candidate(ref=label, sha=sha)


def resolve_candidates(
    repo: Path,
    *,
    refs: list[str],
    prs: list[int],
    remote: str = "origin",
) -> list[Candidate]:
    candidates: list[Candidate] = []
    seen_labels: set[str] = set()
    for ref in refs:
        if ref in seen_labels:
            raise ValueError(f"duplicate candidate ref: {ref!r}")
        seen_labels.add(ref)
        candidates.append(Candidate(ref=ref, sha=resolve_commit(repo, ref)))
    for pr_number in prs:
        label = f"pr#{pr_number}"
        if label in seen_labels:
            raise ValueError(f"duplicate candidate PR: {label}")
        seen_labels.add(label)
        candidates.append(resolve_pr_candidate(repo, remote, pr_number))
    if not (1 <= len(candidates) <= MAX_CANDIDATES):
        raise ValueError(
            f"expected between 1 and {MAX_CANDIDATES} candidates, got {len(candidates)}"
        )
    return candidates


def _tail_text(stdout: str, stderr: str, max_lines: int = 20) -> str:
    combined = "\n".join(part for part in (stdout.strip(), stderr.strip()) if part)
    if not combined:
        return ""
    lines = combined.splitlines()
    return "\n".join(lines[-max_lines:])


def _reset_worktree(worktree: Path, base_sha: str) -> None:
    _git(worktree, "merge", "--abort", check=False)
    _git(worktree, "checkout", "--force", "--detach", base_sha, check=True)
    _git(worktree, "reset", "--hard", base_sha, check=True)
    _git(worktree, "clean", "-fdx", check=True)


def _evaluate_subset_in_worktree(
    worktree: Path,
    base_sha: str,
    subset: tuple[Candidate, ...],
    command: list[str],
    *,
    timeout_s: float,
) -> TrialResult:
    started = time.monotonic()
    labels = tuple(item.ref for item in subset)
    _reset_worktree(worktree, base_sha)

    for candidate in subset:
        merged = _git(
            worktree,
            "-c",
            "user.name=NSH Premerge",
            "-c",
            "user.email=nsh-premerge@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "merge",
            "--no-edit",
            "--no-ff",
            candidate.sha,
            check=False,
        )
        if merged.returncode != 0:
            _git(worktree, "merge", "--abort", check=False)
            duration_ms = round((time.monotonic() - started) * 1000)
            return TrialResult(
                refs=labels,
                passed=False,
                reason="merge-conflict",
                exit_code=merged.returncode,
                duration_ms=duration_ms,
                conflict_ref=candidate.ref,
                output_tail=_tail_text(merged.stdout, merged.stderr),
            )

    env = {**os.environ, "GIT_TRACE2_EVENT": "0"}
    try:
        proc = subprocess.run(
            command,
            cwd=worktree,
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        duration_ms = round((time.monotonic() - started) * 1000)
        out = (
            exc.stdout.decode(errors="replace")
            if isinstance(exc.stdout, bytes)
            else (exc.stdout or "")
        )
        err = (
            exc.stderr.decode(errors="replace")
            if isinstance(exc.stderr, bytes)
            else (exc.stderr or "")
        )
        return TrialResult(
            refs=labels,
            passed=False,
            reason="timeout",
            exit_code=None,
            duration_ms=duration_ms,
            output_tail=_tail_text(out, err),
        )

    duration_ms = round((time.monotonic() - started) * 1000)
    passed = proc.returncode == 0
    return TrialResult(
        refs=labels,
        passed=passed,
        reason="passed" if passed else "check-failed",
        exit_code=proc.returncode,
        duration_ms=duration_ms,
        output_tail="" if passed else _tail_text(proc.stdout, proc.stderr),
    )


def bisect_candidates(
    candidates: list[Candidate],
    evaluator,
) -> dict[str, object]:
    """执行整批验证；失败时通过二分定位单个坏提交与两两/多路语义碰撞。"""
    cache: dict[tuple[str, ...], TrialResult] = {}
    history: list[TrialResult] = []
    by_ref = {item.ref: item for item in candidates}

    def run_subset(refs: list[str]) -> TrialResult:
        key = tuple(refs)
        cached = cache.get(key)
        if cached is not None:
            return cached
        result = evaluator(tuple(by_ref[ref] for ref in refs))
        cache[key] = result
        history.append(result)
        return result

    all_refs = [item.ref for item in candidates]
    full = run_subset(all_refs)
    if full.passed:
        return {
            "status": "pass",
            "mergedRefs": all_refs,
            "cleanRefs": all_refs,
            "culprits": [],
            "collisions": [],
            "trials": [trial.to_dict() for trial in history],
        }

    if len(all_refs) == 1:
        return {
            "status": "fail",
            "mergedRefs": [],
            "cleanRefs": [],
            "culprits": list(all_refs),
            "collisions": [],
            "trials": [trial.to_dict() for trial in history],
        }

    def find_individual_failures(subset: list[str]) -> list[str]:
        if len(subset) == 1:
            return [] if run_subset(subset).passed else list(subset)
        mid = len(subset) // 2
        left = subset[:mid]
        right = subset[mid:]
        bad: list[str] = []
        if not run_subset(left).passed:
            bad.extend(find_individual_failures(left))
        if not run_subset(right).passed:
            bad.extend(find_individual_failures(right))
        return bad

    individual_bad = find_individual_failures(all_refs)
    bad_set = set(individual_bad)
    surviving = [ref for ref in all_refs if ref not in bad_set]

    if not surviving:
        return {
            "status": "fail",
            "mergedRefs": [],
            "cleanRefs": [],
            "culprits": individual_bad,
            "collisions": [],
            "trials": [trial.to_dict() for trial in history],
        }

    if run_subset(surviving).passed:
        return {
            "status": "fail",
            "mergedRefs": [],
            "cleanRefs": surviving,
            "culprits": individual_bad,
            "collisions": [],
            "trials": [trial.to_dict() for trial in history],
        }

    # 仅在 surviving 集合中存在交互/语义碰撞时进一步识别最小碰撞组。
    # 先确认未单独验证过的成员本身单独可通过，防止某个单坏提交被漏在通过的半区（理论上不会，但显式兜底）。
    confirmed_clean_singles: list[str] = []
    for ref in surviving:
        if run_subset([ref]).passed:
            confirmed_clean_singles.append(ref)
        else:
            individual_bad.append(ref)

    if not confirmed_clean_singles:
        return {
            "status": "fail",
            "mergedRefs": [],
            "cleanRefs": [],
            "culprits": individual_bad,
            "collisions": [],
            "trials": [trial.to_dict() for trial in history],
        }

    if len(confirmed_clean_singles) >= 2 and run_subset(confirmed_clean_singles).passed:
        return {
            "status": "fail",
            "mergedRefs": [],
            "cleanRefs": confirmed_clean_singles,
            "culprits": individual_bad,
            "collisions": [],
            "trials": [trial.to_dict() for trial in history],
        }

    collisions: list[list[str]] = []
    for pair in combinations(confirmed_clean_singles, 2):
        if not run_subset(list(pair)).passed:
            collisions.append(list(pair))
    if not collisions and len(confirmed_clean_singles) >= 3:
        collisions.append(list(confirmed_clean_singles))

    # 按批次顺序贪心保留最大无碰撞可合集，仅剔除引入碰撞的较晚候选。
    clean_refs: list[str] = []
    ejected: list[str] = []
    for ref in confirmed_clean_singles:
        candidate_group = [*clean_refs, ref]
        if run_subset(candidate_group).passed:
            clean_refs.append(ref)
        else:
            ejected.append(ref)

    culprits = [ref for ref in all_refs if ref in set(individual_bad) | set(ejected)]
    return {
        "status": "fail",
        "mergedRefs": [],
        "cleanRefs": clean_refs,
        "culprits": culprits,
        "collisions": collisions,
        "trials": [trial.to_dict() for trial in history],
    }


def run_premerge_check(
    repo: Path,
    *,
    base_ref: str,
    candidates: list[Candidate],
    command: list[str],
    timeout_s: float = 300.0,
) -> dict[str, object]:
    repo = repo.resolve()
    base_sha = resolve_commit(repo, base_ref)
    temp_root = Path(tempfile.mkdtemp(prefix="areal-nsh-premerge-"))
    worktree = temp_root / "wt"
    worktree_created = False
    try:
        added = _git(repo, "worktree", "add", "--detach", str(worktree), base_sha, check=False)
        if added.returncode != 0:
            detail = added.stderr.strip() or added.stdout.strip() or f"exit {added.returncode}"
            raise RuntimeError(f"failed to create detached worktree: {detail}")
        worktree_created = True
        summary = bisect_candidates(
            candidates,
            lambda subset: _evaluate_subset_in_worktree(
                worktree, base_sha, subset, command, timeout_s=timeout_s
            ),
        )
        return {
            "baseRef": base_ref,
            "baseSha": base_sha,
            "command": command,
            "candidates": [{"ref": item.ref, "sha": item.sha} for item in candidates],
            **summary,
        }
    finally:
        if worktree_created or worktree.exists():
            _git(repo, "worktree", "remove", "--force", str(worktree), check=False)
            _git(repo, "worktree", "prune", check=False)
        if temp_root.exists():
            # 兜底清理，防止 git worktree remove 残留空父目录。
            import shutil

            shutil.rmtree(temp_root, ignore_errors=True)


def parse_command(raw_cmd: str | None) -> list[str]:
    if not raw_cmd:
        return list(DEFAULT_CMD)
    parsed = shlex.split(raw_cmd)
    if not parsed:
        raise ValueError("--cmd must not be empty")
    return parsed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=ROOT, help="Git 仓库根目录")
    parser.add_argument("--base", default=DEFAULT_BASE, help="基准引用（默认 origin/main）")
    parser.add_argument(
        "--refs",
        nargs="+",
        default=[],
        help="1 到 3 个候选 git 引用或提交 SHA",
    )
    parser.add_argument(
        "--pr",
        nargs="+",
        type=int,
        default=[],
        help="1 到 3 个候选 PR 编号（通过 remote pull/<n>/head 获取）",
    )
    parser.add_argument("--remote", default="origin", help="拉取 --pr 使用的 Git remote")
    parser.add_argument(
        "--cmd",
        default=None,
        help="在临时 worktree 中执行的校验命令（默认 bash clients/nsh/scripts/smoke.sh --skip-visual）",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=300.0,
        help="单次试跑超时秒数（默认 300）",
    )
    args = parser.parse_args(argv)
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    try:
        command = parse_command(args.cmd)
        candidates = resolve_candidates(
            args.repo, refs=list(args.refs), prs=list(args.pr), remote=args.remote
        )
        result = run_premerge_check(
            args.repo,
            base_ref=args.base,
            candidates=candidates,
            command=command,
            timeout_s=args.timeout,
        )
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(json.dumps({"status": "error", "error": str(error)}, ensure_ascii=False))
        return 2

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["status"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
