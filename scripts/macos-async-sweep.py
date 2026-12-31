#!/usr/bin/env python3
"""Async periodic macOS batch sweep & O(log N) auto-bisect runner.

Designed for background/scheduled macOS verification that never blocks Linux PR or
Merge Queue checks:
- `--precheck`: fast (<0.5s) gate comparing target ref SHA against `last_green_sha`
  and checking 1-minute system load (`os.getloadavg()[0] <= --max-load`).
  Exits 0 only when new commits exist and load is within budget; exits non-zero
  with clear status (`UP_TO_DATE` or `DEFERRED_HIGH_LOAD`) so schedulers skip
  no-op invocations at zero agent token cost.
- `--run`: checks out target SHA into a disposable detached git worktree (always
  cleaned in `finally`), executes fast Darwin health probes (or `--probe-cmd`
  overrides), atomically advances `last_green_sha` on PASS, or runs bounded
  O(log N) binary search across `(last_green_sha .. target_sha]` on FAIL to
  pinpoint the exact culprit commit.
"""

from __future__ import annotations

import argparse
from collections.abc import Sequence
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import threading
import time

DEFAULT_TARGET_REF = "origin/main"
DEFAULT_STATE_FILE = Path.home() / ".cache/areal-harness/macos-async-sweep/state.json"
DEFAULT_MAX_LOAD = 18.0
DEFAULT_MAX_BISECT_STEPS = 7
DEFAULT_PROBE_TIMEOUT_SECS = 300.0
PROBE_TERMINATE_GRACE_SECS = 0.75
MAX_STDERR_SNIPPET_CHARS = 2000

EXIT_READY = 0
EXIT_FAIL = 1
EXIT_USAGE = 2
EXIT_UP_TO_DATE = 10
EXIT_DEFERRED_HIGH_LOAD = 11


class ProbeSpec:
    __slots__ = ("name", "command")

    def __init__(self, name: str, command: str) -> None:
        self.name = name
        self.command = command


class ProbeOutcome:
    __slots__ = (
        "name",
        "command",
        "passed",
        "returncode",
        "duration_s",
        "stderr_snippet",
        "timed_out",
    )

    def __init__(
        self,
        *,
        name: str,
        command: str,
        passed: bool,
        returncode: int,
        duration_s: float,
        stderr_snippet: str,
        timed_out: bool = False,
    ) -> None:
        self.name = name
        self.command = command
        self.passed = passed
        self.returncode = returncode
        self.duration_s = duration_s
        self.stderr_snippet = stderr_snippet
        self.timed_out = timed_out

    def to_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "command": self.command,
            "passed": self.passed,
            "returncode": self.returncode,
            "duration_s": round(self.duration_s, 3),
            "timed_out": self.timed_out,
            "stderr_snippet": self.stderr_snippet,
        }


DEFAULT_DARWIN_PROBES: tuple[ProbeSpec, ...] = (
    ProbeSpec(
        name="gui-build",
        command=(
            "pnpm --dir clients/gui install --frozen-lockfile --prefer-offline "
            "&& pnpm --dir clients/gui build"
        ),
    ),
    ProbeSpec(
        name="darwin-packaging-unit",
        command=(
            "node --test "
            "clients/gui/scripts/packaging-dependencies.test.cjs "
            "clients/gui/scripts/macos-signing-paths.test.mjs "
            "clients/gui/scripts/test-manifest.test.mjs"
        ),
    ),
    ProbeSpec(
        name="local-cargo-unit",
        command="python3 -m unittest scripts/tests/test_local_cargo.py",
    ),
)


def _utc_now_iso() -> str:
    return datetime.now(tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _tail_snippet(text: str, limit: int = MAX_STDERR_SNIPPET_CHARS) -> str:
    cleaned = text.strip()
    if len(cleaned) <= limit:
        return cleaned
    return "...(truncated)...\n" + cleaned[-limit:]


def _git(repo_root: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=check,
    )


def resolve_commit(repo_root: Path, ref: str) -> str:
    res = _git(repo_root, "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")
    return res.stdout.strip()


def is_ancestor(repo_root: Path, ancestor_sha: str, descendant_sha: str) -> bool:
    res = _git(
        repo_root,
        "merge-base",
        "--is-ancestor",
        ancestor_sha,
        descendant_sha,
        check=False,
    )
    return res.returncode == 0


def list_bisect_commits(repo_root: Path, last_green_sha: str, target_sha: str) -> list[str]:
    """Return chronological commits in `(last_green_sha .. target_sha]` ending at `target_sha`."""
    first_parent = _git(
        repo_root,
        "rev-list",
        "--first-parent",
        "--reverse",
        f"{last_green_sha}..{target_sha}",
        check=False,
    )
    if first_parent.returncode == 0:
        fp_commits = [line.strip() for line in first_parent.stdout.splitlines() if line.strip()]
        if fp_commits and fp_commits[-1] == target_sha:
            # Verify first_parent chain actually connects directly to last_green_sha.
            parents_res = _git(
                repo_root,
                "rev-list",
                "--parents",
                "-n",
                "1",
                fp_commits[0],
                check=False,
            )
            if parents_res.returncode == 0:
                parent_tokens = parents_res.stdout.strip().split()[1:]
                if last_green_sha in parent_tokens:
                    return fp_commits

    all_commits = _git(
        repo_root,
        "rev-list",
        "--reverse",
        f"{last_green_sha}..{target_sha}",
    )
    return [line.strip() for line in all_commits.stdout.splitlines() if line.strip()]


def read_commit_info(repo_root: Path, sha: str) -> dict[str, str]:
    res = _git(
        repo_root,
        "show",
        "-s",
        "--format=%H%x00%s%x00%an <%ae>%x00%cI",
        sha,
    )
    parts = res.stdout.rstrip("\n").split("\x00")
    if len(parts) != 4:
        return {
            "sha": sha,
            "subject": "",
            "author": "",
            "committed_at": "",
        }
    return {
        "sha": parts[0],
        "subject": parts[1],
        "author": parts[2],
        "committed_at": parts[3],
    }


def load_state(state_path: Path) -> dict[str, object]:
    try:
        raw = state_path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    except OSError:
        return {}
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return data if isinstance(data, dict) else {}


def save_state_atomic(state_path: Path, state: dict[str, object]) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = state_path.parent / f".{state_path.name}.{os.getpid()}.{time.time_ns()}.tmp"
    payload = json.dumps(state, indent=2, ensure_ascii=True, sort_keys=True) + "\n"
    try:
        with tmp_path.open("w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, state_path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def current_load_1m() -> float:
    return float(os.getloadavg()[0])


def run_precheck(
    *,
    repo_root: Path,
    target_ref: str,
    state_path: Path,
    max_load: float,
    load_1m: float | None = None,
) -> tuple[int, dict[str, object]]:
    target_sha = resolve_commit(repo_root, target_ref)
    state = load_state(state_path)
    raw_green = state.get("last_green_sha")
    last_green_sha = raw_green if isinstance(raw_green, str) and raw_green else None
    observed_load = current_load_1m() if load_1m is None else float(load_1m)

    base_report: dict[str, object] = {
        "target_ref": target_ref,
        "target_sha": target_sha,
        "last_green_sha": last_green_sha,
        "load_1m": round(observed_load, 3),
        "max_load": max_load,
        "state_file": str(state_path),
    }
    if last_green_sha == target_sha:
        return EXIT_UP_TO_DATE, {"status": "UP_TO_DATE", **base_report}
    if observed_load > max_load:
        return EXIT_DEFERRED_HIGH_LOAD, {"status": "DEFERRED_HIGH_LOAD", **base_report}
    return EXIT_READY, {"status": "READY", **base_report}


class _SignalTermination(SystemExit):
    """Raised on SIGTERM/SIGINT so cleanup finally blocks run before exiting 128 + signum."""

    def __init__(self, signum: int) -> None:
        self.signum = signum
        super().__init__(128 + signum)


@contextmanager
def _terminate_on_signal():
    if threading.current_thread() is not threading.main_thread():
        yield
        return
    previous = []

    def _handle(signum: int, _frame: object) -> None:
        raise _SignalTermination(signum)

    for sig in (signal.SIGTERM, signal.SIGINT):
        previous.append((sig, signal.getsignal(sig)))
        signal.signal(sig, _handle)
    try:
        yield
    finally:
        for sig, handler in previous:
            signal.signal(sig, handler)


def _decode_stream(data: str | bytes | None) -> str:
    if data is None:
        return ""
    if isinstance(data, bytes):
        return data.decode("utf-8", errors="replace")
    return data


def _kill_process_group(pgid: int, sig: int) -> None:
    try:
        os.killpg(pgid, sig)
    except (ProcessLookupError, PermissionError):
        pass


def _process_group_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _terminate_process_group(
    proc: subprocess.Popen[str],
    *,
    grace_secs: float = PROBE_TERMINATE_GRACE_SECS,
) -> tuple[str, str]:
    pgid = proc.pid
    deadline = time.monotonic() + grace_secs
    _kill_process_group(pgid, signal.SIGTERM)

    out = ""
    err = ""
    escalated = False
    try:
        remaining = max(0.05, deadline - time.monotonic())
        out, err = proc.communicate(timeout=remaining)
    except subprocess.TimeoutExpired as exc:
        out = _decode_stream(exc.output)
        err = _decode_stream(exc.stderr)
        _kill_process_group(pgid, signal.SIGKILL)
        escalated = True
        try:
            tail_out, tail_err = proc.communicate(timeout=2.0)
            if tail_out:
                out = tail_out
            if tail_err:
                err = tail_err
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            for stream in (proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass

    while not escalated and _process_group_alive(pgid) and time.monotonic() < deadline:
        time.sleep(0.02)
    if _process_group_alive(pgid):
        _kill_process_group(pgid, signal.SIGKILL)
        kill_deadline = time.monotonic() + 1.0
        while _process_group_alive(pgid) and time.monotonic() < kill_deadline:
            time.sleep(0.02)

    return out, err


@contextmanager
def disposable_worktree(
    repo_root: Path,
    commit_sha: str,
    *,
    parent_dir: Path | None = None,
):
    with _terminate_on_signal():
        if parent_dir is not None:
            parent_dir.mkdir(parents=True, exist_ok=True)
        tmp_dir = Path(
            tempfile.mkdtemp(
                prefix="areal-macos-sweep-",
                dir=str(parent_dir) if parent_dir is not None else None,
            )
        )
        wt_dir = tmp_dir / "wt"
        added = False
        try:
            _git(repo_root, "worktree", "add", "--detach", str(wt_dir), commit_sha)
            added = True
            yield wt_dir
        finally:
            had_wt = added or wt_dir.exists()
            if had_wt:
                rm_res = _git(repo_root, "worktree", "remove", "--force", str(wt_dir), check=False)
                if rm_res.returncode != 0:
                    shutil.rmtree(wt_dir, ignore_errors=True)
                    _git(repo_root, "worktree", "prune", check=False)
            shutil.rmtree(tmp_dir, ignore_errors=True)
            if had_wt:
                _git(repo_root, "worktree", "prune", check=False)


def _checkout_commit(wt_dir: Path, commit_sha: str) -> None:
    _git(wt_dir, "checkout", "--detach", "--force", commit_sha)


def run_probes(
    wt_dir: Path,
    commit_sha: str,
    probes: Sequence[ProbeSpec],
    *,
    timeout_secs: float = DEFAULT_PROBE_TIMEOUT_SECS,
) -> tuple[bool, list[ProbeOutcome]]:
    outcomes: list[ProbeOutcome] = []
    env = {
        **os.environ,
        "AREAL_SWEEP_COMMIT": commit_sha,
        "AREAL_SWEEP_WORKTREE": str(wt_dir),
    }
    for probe in probes:
        started = time.monotonic()
        proc = subprocess.Popen(
            ["/bin/sh", "-c", probe.command],
            cwd=wt_dir,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        try:
            stdout, stderr = proc.communicate(timeout=timeout_secs)
            elapsed = time.monotonic() - started
            passed = proc.returncode == 0
            combined = stderr if stderr.strip() else stdout
            outcome = ProbeOutcome(
                name=probe.name,
                command=probe.command,
                passed=passed,
                returncode=proc.returncode,
                duration_s=elapsed,
                stderr_snippet="" if passed else _tail_snippet(combined),
            )
        except subprocess.TimeoutExpired as exc:
            pre_err = _decode_stream(exc.stderr)
            _, post_err = _terminate_process_group(proc)
            elapsed = time.monotonic() - started
            err_text = post_err if post_err.strip() else pre_err
            msg = f"probe timed out after {timeout_secs:g}s"
            if err_text.strip():
                msg = f"{msg}\n{err_text}"
            outcome = ProbeOutcome(
                name=probe.name,
                command=probe.command,
                passed=False,
                returncode=124,
                duration_s=elapsed,
                stderr_snippet=_tail_snippet(msg),
                timed_out=True,
            )
        except BaseException:
            _terminate_process_group(proc)
            raise
        outcomes.append(outcome)
        if not outcome.passed:
            return False, outcomes
    return True, outcomes


def _build_probe_specs(probe_cmds: Sequence[str] | None) -> list[ProbeSpec]:
    if not probe_cmds:
        return list(DEFAULT_DARWIN_PROBES)
    return [ProbeSpec(name=f"probe-{idx + 1}", command=cmd) for idx, cmd in enumerate(probe_cmds)]


def run_sweep(
    *,
    repo_root: Path,
    target_ref: str,
    state_path: Path,
    max_bisect_steps: int = DEFAULT_MAX_BISECT_STEPS,
    probe_cmds: Sequence[str] | None = None,
    probe_timeout_secs: float = DEFAULT_PROBE_TIMEOUT_SECS,
    worktree_parent: Path | None = None,
) -> tuple[int, dict[str, object]]:
    if max_bisect_steps < 1:
        raise ValueError("--max-bisect-steps must be >= 1")

    started = time.monotonic()
    target_sha = resolve_commit(repo_root, target_ref)
    state = load_state(state_path)
    raw_green = state.get("last_green_sha")
    previous_green_sha = raw_green if isinstance(raw_green, str) and raw_green else None
    probes = _build_probe_specs(probe_cmds)
    tested_commits: list[dict[str, object]] = []

    with disposable_worktree(repo_root, target_sha, parent_dir=worktree_parent) as wt_dir:
        target_started = time.monotonic()
        passed, target_outcomes = run_probes(
            wt_dir,
            target_sha,
            probes,
            timeout_secs=probe_timeout_secs,
        )
        target_duration = round(time.monotonic() - target_started, 3)
        failed_outcome = next((o for o in target_outcomes if not o.passed), None)
        tested_commits.append(
            {
                "sha": target_sha,
                "result": "pass" if passed else "fail",
                "duration_s": target_duration,
                "failed_probe": None if failed_outcome is None else failed_outcome.name,
            }
        )

        if passed:
            new_state: dict[str, object] = {
                "version": 1,
                "last_green_sha": target_sha,
                "updated_at": _utc_now_iso(),
                "target_ref": target_ref,
            }
            save_state_atomic(state_path, new_state)
            return EXIT_READY, {
                "status": "PASS",
                "target_ref": target_ref,
                "target_sha": target_sha,
                "previous_green_sha": previous_green_sha,
                "last_green_sha": target_sha,
                "probes": [o.to_dict() for o in target_outcomes],
                "tested_commits": tested_commits,
                "steps": 0,
                "duration_s": round(time.monotonic() - started, 3),
                "state_file": str(state_path),
            }

        assert failed_outcome is not None
        can_bisect = (
            previous_green_sha is not None
            and previous_green_sha != target_sha
            and is_ancestor(repo_root, previous_green_sha, target_sha)
        )
        if not can_bisect:
            return EXIT_FAIL, {
                "status": "FAIL_NO_BASELINE",
                "target_ref": target_ref,
                "target_sha": target_sha,
                "previous_green_sha": previous_green_sha,
                "failed_probe": failed_outcome.name,
                "stderr_snippet": failed_outcome.stderr_snippet,
                "probes": [o.to_dict() for o in target_outcomes],
                "tested_commits": tested_commits,
                "steps": 0,
                "duration_s": round(time.monotonic() - started, 3),
                "state_file": str(state_path),
            }

        assert previous_green_sha is not None
        commits = list_bisect_commits(repo_root, previous_green_sha, target_sha)
        if not commits:
            return EXIT_FAIL, {
                "status": "FAIL_NO_BASELINE",
                "target_ref": target_ref,
                "target_sha": target_sha,
                "previous_green_sha": previous_green_sha,
                "failed_probe": failed_outcome.name,
                "stderr_snippet": failed_outcome.stderr_snippet,
                "probes": [o.to_dict() for o in target_outcomes],
                "tested_commits": tested_commits,
                "steps": 0,
                "duration_s": round(time.monotonic() - started, 3),
                "state_file": str(state_path),
            }

        lo = 0
        hi = len(commits) - 1
        steps = 0
        culprit_failure = failed_outcome

        while lo < hi and steps < max_bisect_steps:
            mid = (lo + hi) // 2
            candidate_sha = commits[mid]
            _checkout_commit(wt_dir, candidate_sha)
            step_started = time.monotonic()
            step_passed, step_outcomes = run_probes(
                wt_dir,
                candidate_sha,
                probes,
                timeout_secs=probe_timeout_secs,
            )
            step_duration = round(time.monotonic() - step_started, 3)
            step_failed = next((o for o in step_outcomes if not o.passed), None)
            steps += 1
            tested_commits.append(
                {
                    "sha": candidate_sha,
                    "result": "pass" if step_passed else "fail",
                    "duration_s": step_duration,
                    "failed_probe": None if step_failed is None else step_failed.name,
                }
            )
            if step_passed:
                lo = mid + 1
            else:
                hi = mid
                if step_failed is not None:
                    culprit_failure = step_failed

        culprit_sha = commits[hi]
        commit_info = read_commit_info(repo_root, culprit_sha)
        bisect_complete = lo == hi
        report: dict[str, object] = {
            "status": "FAIL_BISECTED",
            "target_ref": target_ref,
            "target_sha": target_sha,
            "previous_green_sha": previous_green_sha,
            "range_commit_count": len(commits),
            "culprit_sha": culprit_sha,
            "culprit_subject": commit_info["subject"],
            "culprit_author": commit_info["author"],
            "culprit_committed_at": commit_info["committed_at"],
            "failed_probe": culprit_failure.name,
            "stderr_snippet": culprit_failure.stderr_snippet,
            "tested_commits": tested_commits,
            "steps": steps,
            "max_bisect_steps": max_bisect_steps,
            "bisect_complete": bisect_complete,
            "duration_s": round(time.monotonic() - started, 3),
            "state_file": str(state_path),
        }
        if not bisect_complete:
            report["candidate_range"] = [commits[lo], commits[hi]]
            report["remaining_candidates"] = hi - lo + 1
        return EXIT_FAIL, report


def _detect_default_repo_root() -> Path:
    script_root = Path(__file__).resolve().parents[1]
    if (script_root / ".git").exists():
        return script_root
    return Path.cwd()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=("Async periodic macOS batch sweep & bounded O(log N) auto-bisect runner.")
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--precheck",
        action="store_true",
        help="Fast (<0.5s) gate checking new commits vs last_green_sha and 1m system load.",
    )
    mode.add_argument(
        "--run",
        action="store_true",
        help="Run health probes in a disposable detached worktree with auto-bisect on failure.",
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=_detect_default_repo_root(),
        help="Git repository root (default: repo containing this script).",
    )
    parser.add_argument(
        "--target-ref",
        default=DEFAULT_TARGET_REF,
        help=f"Git ref to sweep (default: {DEFAULT_TARGET_REF}).",
    )
    parser.add_argument(
        "--state-file",
        type=Path,
        default=DEFAULT_STATE_FILE,
        help=f"State JSON file tracking last_green_sha (default: {DEFAULT_STATE_FILE}).",
    )
    parser.add_argument(
        "--max-load",
        type=float,
        default=DEFAULT_MAX_LOAD,
        help=f"1-minute load average cap for --precheck (default: {DEFAULT_MAX_LOAD}).",
    )
    parser.add_argument(
        "--max-bisect-steps",
        type=int,
        default=DEFAULT_MAX_BISECT_STEPS,
        help=f"Maximum O(log N) bisect steps on failure (default: {DEFAULT_MAX_BISECT_STEPS}).",
    )
    parser.add_argument(
        "--probe-cmd",
        action="append",
        dest="probe_cmds",
        help="Override default Darwin probes with one or more shell commands.",
    )
    parser.add_argument(
        "--probe-timeout-secs",
        type=float,
        default=DEFAULT_PROBE_TIMEOUT_SECS,
        help=f"Per-probe timeout in seconds (default: {DEFAULT_PROBE_TIMEOUT_SECS}).",
    )
    parser.add_argument(
        "--worktree-parent",
        type=Path,
        default=None,
        help="Optional parent directory for disposable worktrees.",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        with _terminate_on_signal():
            repo_root = args.repo_root.expanduser().resolve()
            state_path = args.state_file.expanduser()
            if args.precheck:
                code, payload = run_precheck(
                    repo_root=repo_root,
                    target_ref=args.target_ref,
                    state_path=state_path,
                    max_load=args.max_load,
                )
            else:
                code, payload = run_sweep(
                    repo_root=repo_root,
                    target_ref=args.target_ref,
                    state_path=state_path,
                    max_bisect_steps=args.max_bisect_steps,
                    probe_cmds=args.probe_cmds,
                    probe_timeout_secs=args.probe_timeout_secs,
                    worktree_parent=args.worktree_parent,
                )
    except _SignalTermination as exc:
        return 128 + exc.signum
    except KeyboardInterrupt:
        return 128 + signal.SIGINT
    except (subprocess.CalledProcessError, ValueError, OSError) as exc:
        err_payload = {
            "status": "ERROR",
            "error": str(exc),
        }
        print(json.dumps(err_payload, indent=2, ensure_ascii=True))
        return EXIT_USAGE
    print(json.dumps(payload, indent=2, ensure_ascii=True))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
