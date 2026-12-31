#!/usr/bin/env python3
"""Executable interleaved ABBA performance & memory budget gate.

Operationalizes `.agents/skills/perf-analysis/SKILL.md`:
- Runs baseline (A) and candidate (B) in interleaved A-B-B-A blocks after warmup to
  cancel linear thermal throttling, cache warming, and background OS drift.
- Also supports single-command budget mode (`--cmd`) against `--budget-ms` and/or
  `--max-rss-mib`.
- Measures wall-clock latency (`time.perf_counter_ns`) and per-child peak RSS normalized
  to MiB across macOS (Darwin bytes) and Linux (KiB).
- Optionally checks `sccache --show-stats --stats-format json` Rust cache hit-rate delta.
- Emits structured `--json-out` receipt, concise human summary table, and deterministic
  exit codes: 0 (PASS), 1 (REGRESSED), 2 (INVALID_COMMAND_FAILURE).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import math
import os
from pathlib import Path
import re
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
import time

EXIT_PASS = 0
EXIT_REGRESSED = 1
EXIT_INVALID = 2

BYTES_PER_MIB = 1024.0 * 1024.0
KIB_PER_MIB = 1024.0
MAX_ERROR_EXCERPT_CHARS = 2000

_DARWIN_TIME_RSS_RE = re.compile(r"^\s*(\d+)\s+maximum resident set size\s*$", re.MULTILINE)
_LINUX_TIME_RSS_RE = re.compile(
    r"^\s*Maximum resident set size \(kbytes\):\s*(\d+)\s*$", re.MULTILINE
)


@dataclass(frozen=True)
class SampleMeasurement:
    label: str
    round_index: int
    slot_index: int
    wall_ms: float
    peak_rss_mib: float | None
    exit_code: int
    timed_out: bool
    stderr_excerpt: str


def normalize_ru_maxrss_to_mib(ru_maxrss: int | float, platform_name: str | None = None) -> float:
    """Normalize `rusage.ru_maxrss` to MiB (Darwin reports bytes; Linux reports KiB)."""
    if ru_maxrss < 0:
        raise ValueError(f"ru_maxrss cannot be negative: {ru_maxrss}")
    plat = (platform_name or sys.platform).lower()
    if plat.startswith("darwin"):
        return float(ru_maxrss) / BYTES_PER_MIB
    return float(ru_maxrss) / KIB_PER_MIB


def parse_time_l_rss_mib(stderr_text: str) -> float | None:
    """Parse macOS `/usr/bin/time -l` peak RSS (bytes) into MiB."""
    matches = _DARWIN_TIME_RSS_RE.findall(stderr_text)
    if not matches:
        return None
    return int(matches[-1]) / BYTES_PER_MIB


def parse_time_v_rss_mib(stderr_text: str) -> float | None:
    """Parse Linux `/usr/bin/time -v` peak RSS (KiB) into MiB."""
    matches = _LINUX_TIME_RSS_RE.findall(stderr_text)
    if not matches:
        return None
    return int(matches[-1]) / KIB_PER_MIB


def parse_usr_bin_time_rss_mib(stderr_text: str, platform_name: str | None = None) -> float | None:
    """Parse `/usr/bin/time` stderr for the given platform into MiB."""
    plat = (platform_name or sys.platform).lower()
    if plat.startswith("darwin"):
        return parse_time_l_rss_mib(stderr_text)
    if plat.startswith("linux"):
        return parse_time_v_rss_mib(stderr_text)
    rss = parse_time_l_rss_mib(stderr_text)
    if rss is not None:
        return rss
    return parse_time_v_rss_mib(stderr_text)


def _extract_lang_count(section: object, lang_keys: tuple[str, ...] = ("rust", "rustc")) -> int:
    if not isinstance(section, dict):
        return 0
    counts = section.get("counts") if isinstance(section.get("counts"), dict) else section
    if not isinstance(counts, dict):
        return 0
    total = 0
    for key, val in counts.items():
        if isinstance(key, str) and key.strip().lower() in lang_keys:
            if isinstance(val, bool) or not isinstance(val, (int, float)):
                raise ValueError(f"invalid sccache counter value for {key!r}: {val!r}")
            total += int(val)
    return total


def parse_sccache_rust_counts(payload: object) -> tuple[int, int]:
    """Extract `(rust_hits, rust_misses)` from `sccache --show-stats --stats-format json`."""
    if not isinstance(payload, dict):
        raise ValueError("sccache stats JSON root must be an object")
    stats = payload.get("stats")
    if not isinstance(stats, dict):
        raise ValueError("sccache stats JSON missing 'stats' object")
    hits = _extract_lang_count(stats.get("cache_hits"))
    misses = _extract_lang_count(stats.get("cache_misses"))
    return hits, misses


def read_sccache_rust_counts(
    sccache_bin: str = "sccache",
    *,
    cwd: Path | None = None,
    timeout_sec: float = 15.0,
) -> tuple[int, int]:
    """Invoke `sccache --show-stats --stats-format json` and return `(rust_hits, rust_misses)`."""
    try:
        proc = subprocess.run(
            [sccache_bin, "--show-stats", "--stats-format", "json"],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except OSError as exc:
        raise RuntimeError(f"failed to invoke sccache binary {sccache_bin!r}: {exc}") from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"sccache --show-stats timed out after {timeout_sec}s") from exc

    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()[:400]
        raise RuntimeError(f"sccache --show-stats exited {proc.returncode}: {detail}")
    try:
        payload = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"invalid JSON from sccache --show-stats: {exc}") from exc
    try:
        return parse_sccache_rust_counts(payload)
    except ValueError as exc:
        raise RuntimeError(str(exc)) from exc


def compute_sccache_delta(
    before: tuple[int, int],
    after: tuple[int, int],
    min_hit_pct: float,
) -> dict[str, object]:
    """Compute Rust sccache hit-rate delta and gate verdict."""
    delta_hits = after[0] - before[0]
    delta_misses = after[1] - before[1]
    if delta_hits < 0 or delta_misses < 0:
        return {
            "before": {"hits": before[0], "misses": before[1]},
            "after": {"hits": after[0], "misses": after[1]},
            "deltaHits": delta_hits,
            "deltaMisses": delta_misses,
            "deltaTotal": delta_hits + delta_misses,
            "hitPct": None,
            "minRequiredPct": round(min_hit_pct, 4),
            "counterReset": True,
            "passed": False,
            "reason": "sccache counters decreased during run (server restarted or zeroed)",
        }

    delta_total = delta_hits + delta_misses
    if delta_total == 0:
        passed = min_hit_pct <= 0.0
        return {
            "before": {"hits": before[0], "misses": before[1]},
            "after": {"hits": after[0], "misses": after[1]},
            "deltaHits": 0,
            "deltaMisses": 0,
            "deltaTotal": 0,
            "hitPct": None,
            "minRequiredPct": round(min_hit_pct, 4),
            "counterReset": False,
            "passed": passed,
            "reason": None if passed else "no Rust sccache events observed during measured runs",
        }

    hit_pct = (delta_hits / delta_total) * 100.0
    passed = hit_pct >= min_hit_pct
    return {
        "before": {"hits": before[0], "misses": before[1]},
        "after": {"hits": after[0], "misses": after[1]},
        "deltaHits": delta_hits,
        "deltaMisses": delta_misses,
        "deltaTotal": delta_total,
        "hitPct": round(hit_pct, 4),
        "minRequiredPct": round(min_hit_pct, 4),
        "counterReset": False,
        "passed": passed,
        "reason": None
        if passed
        else (
            f"sccache Rust hit rate {hit_pct:.2f}% ({delta_hits}/{delta_total}) "
            f"< minimum {min_hit_pct:.2f}%"
        ),
    }


def percentile(values: list[float], p: float) -> float:
    """Compute linear-interpolated percentile p in [0, 100]."""
    if not values:
        raise ValueError("cannot compute percentile of empty sequence")
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    rank = (p / 100.0) * (len(ordered) - 1)
    low = math.floor(rank)
    high = math.ceil(rank)
    if low == high:
        return float(ordered[low])
    weight = rank - low
    return float(ordered[low] + weight * (ordered[high] - ordered[low]))


def compute_mad(values: list[float]) -> float:
    """Compute Median Absolute Deviation (MAD) around the median."""
    if not values:
        raise ValueError("cannot compute MAD of empty sequence")
    med = float(statistics.median(values))
    return float(statistics.median([abs(x - med) for x in values]))


def compute_iqr(values: list[float]) -> float:
    """Compute Interquartile Range (Q3 - Q1)."""
    if not values:
        raise ValueError("cannot compute IQR of empty sequence")
    return float(percentile(values, 75.0) - percentile(values, 25.0))


def summarize_series(values: list[float]) -> dict[str, object]:
    """Compute robust summary statistics for a non-empty metric series."""
    if not values:
        raise ValueError("cannot summarize empty series")
    med = float(statistics.median(values))
    return {
        "count": len(values),
        "median": round(med, 4),
        "min": round(float(min(values)), 4),
        "max": round(float(max(values)), 4),
        "p95": round(percentile(values, 95.0), 4),
        "mean": round(float(statistics.fmean(values)), 4),
        "mad": round(compute_mad(values), 4),
        "iqr": round(compute_iqr(values), 4),
        "samples": [round(float(x), 4) for x in values],
    }


def build_abba_schedule(rounds: int) -> list[tuple[int, int, str]]:
    """Return exact interleaved A-B-B-A schedule as `(round_idx, slot_idx, label)` tuples."""
    if rounds < 1:
        raise ValueError(f"rounds must be >= 1, got {rounds}")
    schedule: list[tuple[int, int, str]] = []
    for round_idx in range(1, rounds + 1):
        for slot_idx, label in enumerate(("A", "B", "B", "A"), start=1):
            schedule.append((round_idx, slot_idx, label))
    return schedule


def evaluate_abba_comparison(
    a_samples_ms: list[float],
    b_samples_ms: list[float],
    max_regression_pct: float,
) -> dict[str, object]:
    """Compute paired ABBA deltas, median ratio, MAD/IQR noise, and regression verdict."""
    if not a_samples_ms or len(a_samples_ms) != len(b_samples_ms) or len(a_samples_ms) % 2 != 0:
        raise ValueError(
            "ABBA comparison requires equal non-empty even-length sample lists for A and B"
        )

    total_rounds = len(a_samples_ms) // 2
    round_deltas_ms: list[float] = []
    round_ratios: list[float | None] = []
    for r in range(total_rounds):
        a_block = (a_samples_ms[2 * r] + a_samples_ms[2 * r + 1]) / 2.0
        b_block = (b_samples_ms[2 * r] + b_samples_ms[2 * r + 1]) / 2.0
        round_deltas_ms.append(b_block - a_block)
        round_ratios.append((b_block / a_block) if a_block > 0 else None)

    median_a = float(statistics.median(a_samples_ms))
    median_b = float(statistics.median(b_samples_ms))
    median_delta_ms = median_b - median_a
    if median_a > 0:
        median_ratio = median_b / median_a
        median_regression_pct = (median_ratio - 1.0) * 100.0
    else:
        median_ratio = 1.0 if median_b == 0 else None
        median_regression_pct = 0.0 if median_b == 0 else 100.0

    paired_median_delta_ms = float(statistics.median(round_deltas_ms))
    paired_delta_mad_ms = compute_mad(round_deltas_ms)
    paired_delta_iqr_ms = compute_iqr(round_deltas_ms)
    combined_mad_ms = compute_mad(a_samples_ms) + compute_mad(b_samples_ms)
    combined_iqr_ms = compute_iqr(a_samples_ms) + compute_iqr(b_samples_ms)
    positive_rounds = sum(1 for d in round_deltas_ms if d > 0)

    noise_scale = max(paired_delta_mad_ms, combined_mad_ms)
    signal_to_noise = (
        round(abs(paired_median_delta_ms) / noise_scale, 4) if noise_scale > 0 else None
    )

    exceeds_threshold = median_regression_pct > max_regression_pct
    majority_positive = positive_rounds > (total_rounds / 2.0)
    above_noise = paired_median_delta_ms > 0.0 and (
        paired_delta_mad_ms == 0.0
        or paired_median_delta_ms > paired_delta_mad_ms
        or positive_rounds == total_rounds
    )
    consistent_regression = bool(exceeds_threshold and majority_positive and above_noise)
    noise_suppressed = bool(exceeds_threshold and not consistent_regression)

    return {
        "totalRounds": total_rounds,
        "positiveRounds": positive_rounds,
        "roundDeltasMs": [round(d, 4) for d in round_deltas_ms],
        "roundRatios": [round(r, 6) if r is not None else None for r in round_ratios],
        "medianAMs": round(median_a, 4),
        "medianBMs": round(median_b, 4),
        "medianDeltaMs": round(median_delta_ms, 4),
        "medianRatio": round(median_ratio, 6) if median_ratio is not None else None,
        "medianRegressionPct": round(median_regression_pct, 4),
        "maxRegressionPct": round(max_regression_pct, 4),
        "pairedMedianDeltaMs": round(paired_median_delta_ms, 4),
        "pairedDeltaMadMs": round(paired_delta_mad_ms, 4),
        "pairedDeltaIqrMs": round(paired_delta_iqr_ms, 4),
        "combinedMadMs": round(combined_mad_ms, 4),
        "combinedIqrMs": round(combined_iqr_ms, 4),
        "signalToNoise": signal_to_noise,
        "exceedsThreshold": exceeds_threshold,
        "consistentRegression": consistent_regression,
        "noiseSuppressed": noise_suppressed,
    }


def _kill_process_group(pid: int) -> None:
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass


def _read_excerpt(file_obj, max_chars: int = MAX_ERROR_EXCERPT_CHARS) -> str:
    file_obj.flush()
    file_obj.seek(0)
    raw = file_obj.read()
    text = raw.decode("utf-8", errors="replace").strip()
    if len(text) <= max_chars:
        return text
    return f"...(truncated)\n{text[-max_chars:]}"


def _resolve_rss_backend(requested: str) -> str:
    if requested == "auto":
        return "wait4" if hasattr(os, "wait4") else "usr-bin-time"
    if requested == "wait4" and not hasattr(os, "wait4"):
        raise RuntimeError("rss-backend 'wait4' is unavailable on this platform")
    return requested


def run_command_measured(
    cmd: str,
    *,
    label: str,
    round_index: int,
    slot_index: int,
    cwd: Path | None = None,
    timeout_sec: float | None = None,
    rss_backend: str = "auto",
    platform_name: str | None = None,
) -> SampleMeasurement:
    """Execute a shell command and measure exact wall-clock ms and child peak RSS MiB."""
    plat = (platform_name or sys.platform).lower()
    backend = _resolve_rss_backend(rss_backend)
    if backend == "usr-bin-time":
        time_flag = "-l" if plat.startswith("darwin") else "-v"
        argv = ["/usr/bin/time", time_flag, "/bin/sh", "-c", cmd]
    else:
        argv = ["/bin/sh", "-c", cmd]

    timed_out = False
    with tempfile.TemporaryFile() as stdout_tmp, tempfile.TemporaryFile() as stderr_tmp:
        start_ns = time.perf_counter_ns()
        proc = subprocess.Popen(
            argv,
            cwd=cwd,
            stdout=stdout_tmp,
            stderr=stderr_tmp,
            start_new_session=True,
        )
        timer: threading.Timer | None = None
        if timeout_sec is not None:

            def _on_timeout() -> None:
                nonlocal timed_out
                timed_out = True
                _kill_process_group(proc.pid)

            timer = threading.Timer(timeout_sec, _on_timeout)
            timer.daemon = True
            timer.start()

        peak_rss_mib: float | None = None
        try:
            if backend == "wait4":
                _, status, rusage = os.wait4(proc.pid, 0)
                exit_code = os.waitstatus_to_exitcode(status)
                proc.returncode = exit_code
                peak_rss_mib = normalize_ru_maxrss_to_mib(rusage.ru_maxrss, plat)
            else:
                exit_code = proc.wait()
        finally:
            if timer is not None:
                timer.cancel()
        elapsed_ns = time.perf_counter_ns() - start_ns

        stderr_text = _read_excerpt(stderr_tmp, max_chars=max(MAX_ERROR_EXCERPT_CHARS, 16384))
        if backend == "usr-bin-time":
            peak_rss_mib = parse_usr_bin_time_rss_mib(stderr_text, plat)

        excerpt = stderr_text[-MAX_ERROR_EXCERPT_CHARS:]
        if not excerpt and exit_code != 0:
            excerpt = _read_excerpt(stdout_tmp, max_chars=MAX_ERROR_EXCERPT_CHARS)

    wall_ms = elapsed_ns / 1_000_000.0
    if timed_out and exit_code == 0:
        exit_code = -signal.SIGKILL
    return SampleMeasurement(
        label=label,
        round_index=round_index,
        slot_index=slot_index,
        wall_ms=wall_ms,
        peak_rss_mib=peak_rss_mib,
        exit_code=exit_code,
        timed_out=timed_out,
        stderr_excerpt=excerpt,
    )


def _summarize_group(samples: list[SampleMeasurement]) -> dict[str, object]:
    wall_stats = summarize_series([s.wall_ms for s in samples])
    rss_values = [s.peak_rss_mib for s in samples if s.peak_rss_mib is not None]
    rss_stats = summarize_series(rss_values) if rss_values else None
    return {
        "count": len(samples),
        "wallMs": wall_stats,
        "peakRssMib": rss_stats,
    }


def execute_gate(
    *,
    cmd_a: str | None = None,
    cmd_b: str | None = None,
    cmd: str | None = None,
    rounds: int = 3,
    warmup: int = 1,
    max_regression_pct: float = 10.0,
    budget_ms: float | None = None,
    max_rss_mib: float | None = None,
    min_sccache_rust_hit_pct: float | None = None,
    sccache_bin: str = "sccache",
    cwd: Path | None = None,
    timeout_sec: float | None = None,
    rss_backend: str = "auto",
    runner=run_command_measured,
    sccache_reader=read_sccache_rust_counts,
) -> dict[str, object]:
    """Run the full interleaved ABBA or single-command budget gate and return structured receipt."""
    if cmd is not None and (cmd_a is not None or cmd_b is not None):
        raise ValueError("specify either --cmd or both --cmd-a and --cmd-b, not both")
    if cmd is None and (cmd_a is None or cmd_b is None):
        raise ValueError("must provide either --cmd or both --cmd-a and --cmd-b")
    if rounds < 1:
        raise ValueError(f"--rounds must be >= 1, got {rounds}")
    if warmup < 0:
        raise ValueError(f"--warmup must be >= 0, got {warmup}")
    if max_regression_pct < 0:
        raise ValueError(f"--max-regression-pct must be >= 0, got {max_regression_pct}")
    if budget_ms is not None and budget_ms <= 0:
        raise ValueError(f"--budget-ms must be > 0, got {budget_ms}")
    if max_rss_mib is not None and max_rss_mib <= 0:
        raise ValueError(f"--max-rss-mib must be > 0, got {max_rss_mib}")
    if min_sccache_rust_hit_pct is not None and not (0.0 <= min_sccache_rust_hit_pct <= 100.0):
        raise ValueError(
            f"--min-sccache-rust-hit-pct must be in [0, 100], got {min_sccache_rust_hit_pct}"
        )

    mode = "single" if cmd is not None else "abba"
    resolved_backend = _resolve_rss_backend(rss_backend)
    config = {
        "rounds": rounds,
        "warmup": warmup,
        "maxRegressionPct": max_regression_pct if mode == "abba" else None,
        "budgetMs": budget_ms,
        "maxRssMib": max_rss_mib,
        "minSccacheRustHitPct": min_sccache_rust_hit_pct,
        "cmdA": cmd_a,
        "cmdB": cmd_b,
        "cmd": cmd,
        "timeoutSec": timeout_sec,
    }

    def _invalid_receipt(
        error_obj: dict[str, object], schedule_ran: list[str]
    ) -> dict[str, object]:
        return {
            "schemaVersion": 1,
            "verdict": "INVALID_COMMAND_FAILURE",
            "exitCode": EXIT_INVALID,
            "mode": mode,
            "platform": sys.platform,
            "rssBackend": resolved_backend,
            "config": config,
            "schedule": schedule_ran,
            "baseline": None,
            "candidate": None,
            "target": None,
            "comparison": None,
            "sccache": None,
            "checks": [],
            "failures": [str(error_obj.get("message", "command execution failed"))],
            "error": error_obj,
        }

    # Warmup phase (zero errors enforced).
    for w in range(1, warmup + 1):
        warmup_pairs = [("CMD", cmd)] if mode == "single" else [("A", cmd_a), ("B", cmd_b)]
        for slot_idx, (label, command_str) in enumerate(warmup_pairs, start=1):
            assert command_str is not None
            sample = runner(
                command_str,
                label=label,
                round_index=w,
                slot_index=slot_idx,
                cwd=cwd,
                timeout_sec=timeout_sec,
                rss_backend=resolved_backend,
            )
            if sample.exit_code != 0 or sample.timed_out:
                return _invalid_receipt(
                    {
                        "phase": "warmup",
                        "label": label,
                        "round": w,
                        "slot": slot_idx,
                        "exitCode": sample.exit_code,
                        "timedOut": sample.timed_out,
                        "stderrExcerpt": sample.stderr_excerpt,
                        "message": (
                            f"warmup command {label} failed on iteration {w} "
                            f"(exit={sample.exit_code}, timedOut={sample.timed_out})"
                        ),
                    },
                    [],
                )

    sccache_before: tuple[int, int] | None = None
    if min_sccache_rust_hit_pct is not None:
        try:
            sccache_before = sccache_reader(sccache_bin, cwd=cwd)
        except RuntimeError as exc:
            return _invalid_receipt(
                {
                    "phase": "sccache_before",
                    "label": "sccache",
                    "round": 0,
                    "slot": 0,
                    "exitCode": EXIT_INVALID,
                    "timedOut": False,
                    "stderrExcerpt": str(exc),
                    "message": str(exc),
                },
                [],
            )

    schedule_ran: list[str] = []
    a_samples: list[SampleMeasurement] = []
    b_samples: list[SampleMeasurement] = []
    single_samples: list[SampleMeasurement] = []

    if mode == "abba":
        assert cmd_a is not None and cmd_b is not None
        for round_idx, slot_idx, label in build_abba_schedule(rounds):
            command_str = cmd_a if label == "A" else cmd_b
            sample = runner(
                command_str,
                label=label,
                round_index=round_idx,
                slot_index=slot_idx,
                cwd=cwd,
                timeout_sec=timeout_sec,
                rss_backend=resolved_backend,
            )
            schedule_ran.append(label)
            if sample.exit_code != 0 or sample.timed_out:
                return _invalid_receipt(
                    {
                        "phase": "measured",
                        "label": label,
                        "round": round_idx,
                        "slot": slot_idx,
                        "exitCode": sample.exit_code,
                        "timedOut": sample.timed_out,
                        "stderrExcerpt": sample.stderr_excerpt,
                        "message": (
                            f"measured command {label} failed in round {round_idx} slot {slot_idx} "
                            f"(exit={sample.exit_code}, timedOut={sample.timed_out})"
                        ),
                    },
                    schedule_ran,
                )
            if label == "A":
                a_samples.append(sample)
            else:
                b_samples.append(sample)
    else:
        assert cmd is not None
        for round_idx in range(1, rounds + 1):
            sample = runner(
                cmd,
                label="CMD",
                round_index=round_idx,
                slot_index=1,
                cwd=cwd,
                timeout_sec=timeout_sec,
                rss_backend=resolved_backend,
            )
            schedule_ran.append("CMD")
            if sample.exit_code != 0 or sample.timed_out:
                return _invalid_receipt(
                    {
                        "phase": "measured",
                        "label": "CMD",
                        "round": round_idx,
                        "slot": 1,
                        "exitCode": sample.exit_code,
                        "timedOut": sample.timed_out,
                        "stderrExcerpt": sample.stderr_excerpt,
                        "message": (
                            f"measured command failed in round {round_idx} "
                            f"(exit={sample.exit_code}, timedOut={sample.timed_out})"
                        ),
                    },
                    schedule_ran,
                )
            single_samples.append(sample)

    sccache_report: dict[str, object] | None = None
    if min_sccache_rust_hit_pct is not None:
        assert sccache_before is not None
        try:
            sccache_after = sccache_reader(sccache_bin, cwd=cwd)
        except RuntimeError as exc:
            return _invalid_receipt(
                {
                    "phase": "sccache_after",
                    "label": "sccache",
                    "round": rounds,
                    "slot": 0,
                    "exitCode": EXIT_INVALID,
                    "timedOut": False,
                    "stderrExcerpt": str(exc),
                    "message": str(exc),
                },
                schedule_ran,
            )
        sccache_report = compute_sccache_delta(
            sccache_before, sccache_after, min_sccache_rust_hit_pct
        )
        if sccache_report["counterReset"]:
            return _invalid_receipt(
                {
                    "phase": "sccache_after",
                    "label": "sccache",
                    "round": rounds,
                    "slot": 0,
                    "exitCode": EXIT_INVALID,
                    "timedOut": False,
                    "stderrExcerpt": str(sccache_report["reason"]),
                    "message": str(sccache_report["reason"]),
                },
                schedule_ran,
            )

    baseline_summary: dict[str, object] | None = None
    candidate_summary: dict[str, object] | None = None
    target_summary: dict[str, object] | None = None
    comparison: dict[str, object] | None = None

    checks: list[dict[str, object]] = []
    failures: list[str] = []

    if mode == "abba":
        baseline_summary = _summarize_group(a_samples)
        candidate_summary = _summarize_group(b_samples)
        comparison = evaluate_abba_comparison(
            [s.wall_ms for s in a_samples],
            [s.wall_ms for s in b_samples],
            max_regression_pct,
        )
        abba_passed = not bool(comparison["consistentRegression"])
        detail = (
            f"median B/A ratio={comparison['medianRatio']} "
            f"({comparison['medianRegressionPct']:+.2f}% vs max +{max_regression_pct:.2f}%), "
            f"paired median delta={comparison['pairedMedianDeltaMs']:+.3f}ms "
            f"(MAD={comparison['pairedDeltaMadMs']:.3f}ms, "
            f"pos={comparison['positiveRounds']}/{comparison['totalRounds']})"
        )
        if comparison["noiseSuppressed"]:
            detail += " [within MAD noise floor]"
        checks.append({"name": "abba_latency_regression", "passed": abba_passed, "detail": detail})
        if not abba_passed:
            failures.append(
                f"ABBA latency regression exceeded +{max_regression_pct:.2f}%: {detail}"
            )
        checked_group = candidate_summary
        checked_label = "candidate B"
    else:
        target_summary = _summarize_group(single_samples)
        checked_group = target_summary
        checked_label = "command"

    if budget_ms is not None:
        wall_stats = checked_group["wallMs"]
        assert isinstance(wall_stats, dict)
        observed_ms = float(wall_stats["median"])
        passed = observed_ms <= budget_ms
        detail = f"{checked_label} median {observed_ms:.3f}ms vs budget {budget_ms:.3f}ms"
        checks.append({"name": "latency_budget_ms", "passed": passed, "detail": detail})
        if not passed:
            failures.append(f"latency budget exceeded: {detail}")

    if max_rss_mib is not None:
        rss_stats = checked_group["peakRssMib"]
        if not isinstance(rss_stats, dict):
            return _invalid_receipt(
                {
                    "phase": "rss_measurement",
                    "label": checked_label,
                    "round": rounds,
                    "slot": 0,
                    "exitCode": EXIT_INVALID,
                    "timedOut": False,
                    "stderrExcerpt": "peak RSS measurement unavailable",
                    "message": "peak RSS measurement unavailable while --max-rss-mib was set",
                },
                schedule_ran,
            )
        observed_rss = float(rss_stats["max"])
        passed = observed_rss <= max_rss_mib
        detail = (
            f"{checked_label} max peak RSS {observed_rss:.2f} MiB "
            f"(median {float(rss_stats['median']):.2f} MiB) vs ceiling {max_rss_mib:.2f} MiB"
        )
        checks.append({"name": "max_rss_mib", "passed": passed, "detail": detail})
        if not passed:
            failures.append(f"peak RSS ceiling exceeded: {detail}")

    if sccache_report is not None:
        passed = bool(sccache_report["passed"])
        if sccache_report["hitPct"] is None:
            detail = str(sccache_report["reason"] or "no Rust sccache events observed")
        else:
            detail = (
                f"Rust hit rate {float(sccache_report['hitPct']):.2f}% "
                f"({sccache_report['deltaHits']}/{sccache_report['deltaTotal']}) "
                f"vs min {float(sccache_report['minRequiredPct']):.2f}%"
            )
        checks.append({"name": "sccache_rust_hit_pct", "passed": passed, "detail": detail})
        if not passed:
            failures.append(f"sccache Rust hit rate gate failed: {detail}")

    verdict = "PASS" if not failures else "REGRESSED"
    exit_code = EXIT_PASS if not failures else EXIT_REGRESSED
    return {
        "schemaVersion": 1,
        "verdict": verdict,
        "exitCode": exit_code,
        "mode": mode,
        "platform": sys.platform,
        "rssBackend": resolved_backend,
        "config": config,
        "schedule": schedule_ran,
        "baseline": baseline_summary,
        "candidate": candidate_summary,
        "target": target_summary,
        "comparison": comparison,
        "sccache": sccache_report,
        "checks": checks,
        "failures": failures,
        "error": None,
    }


def _fmt_rss(group: dict[str, object]) -> str:
    rss = group.get("peakRssMib")
    if not isinstance(rss, dict):
        return "n/a"
    return f"{float(rss['median']):.2f} / {float(rss['max']):.2f}"


def render_human_table(report: dict[str, object]) -> str:
    """Render a concise ASCII summary table from a gate receipt."""
    lines = [
        f"Perf ABBA Gate [{str(report['mode']).upper()}] -> {report['verdict']} "
        f"(exit={report['exitCode']}, platform={report['platform']}, rss={report['rssBackend']})"
    ]
    if report.get("error"):
        err = report["error"]
        assert isinstance(err, dict)
        lines.append(f"Error: {err.get('message')}")
        excerpt = str(err.get("stderrExcerpt") or "").strip()
        if excerpt:
            lines.append(f"Excerpt: {excerpt.splitlines()[-1]}")
        return "\n".join(lines)

    header = (
        f"{'Series':<12} {'N':>3} {'Med(ms)':>10} {'Min-Max(ms)':>20} "
        f"{'p95(ms)':>10} {'MAD(ms)':>9} {'IQR(ms)':>9} {'RSS med/max(MiB)':>18}"
    )
    lines.append(header)
    lines.append("-" * len(header))

    rows: list[tuple[str, dict[str, object]]] = []
    if report["mode"] == "abba":
        assert isinstance(report["baseline"], dict) and isinstance(report["candidate"], dict)
        rows.append(("Baseline(A)", report["baseline"]))
        rows.append(("Candidate(B)", report["candidate"]))
    else:
        assert isinstance(report["target"], dict)
        rows.append(("Target", report["target"]))

    for name, group in rows:
        wall = group["wallMs"]
        assert isinstance(wall, dict)
        min_max = f"{float(wall['min']):.2f}-{float(wall['max']):.2f}"
        lines.append(
            f"{name:<12} {int(group['count']):>3} {float(wall['median']):>10.3f} "
            f"{min_max:>20} {float(wall['p95']):>10.3f} {float(wall['mad']):>9.3f} "
            f"{float(wall['iqr']):>9.3f} {_fmt_rss(group):>18}"
        )

    comp = report.get("comparison")
    if isinstance(comp, dict):
        ratio = comp.get("medianRatio")
        ratio_str = f"{float(ratio):.4f}x" if ratio is not None else "n/a"
        lines.append(
            f"Paired B-A : median={float(comp['pairedMedianDeltaMs']):+.3f}ms "
            f"MAD={float(comp['pairedDeltaMadMs']):.3f}ms IQR={float(comp['pairedDeltaIqrMs']):.3f}ms "
            f"ratio={ratio_str} ({float(comp['medianRegressionPct']):+.2f}%)"
        )

    for chk in report.get("checks", []):
        assert isinstance(chk, dict)
        mark = "PASS" if chk["passed"] else "FAIL"
        lines.append(f"  [{mark}] {chk['name']}: {chk['detail']}")

    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Executable interleaved A-B-B-A performance & memory budget gate "
            "(exit 0=PASS, 1=REGRESSED, 2=INVALID_COMMAND_FAILURE)."
        )
    )
    parser.add_argument("--cmd-a", default=None, help="Baseline command A (for ABBA comparison)")
    parser.add_argument("--cmd-b", default=None, help="Candidate command B (for ABBA comparison)")
    parser.add_argument(
        "--cmd",
        default=None,
        help="Single command to evaluate against --budget-ms and/or --max-rss-mib",
    )
    parser.add_argument(
        "--rounds",
        type=int,
        default=3,
        help="Interleaved A-B-B-A rounds (default: 3 = 6 runs per side; in --cmd mode: N runs)",
    )
    parser.add_argument(
        "--warmup",
        type=int,
        default=1,
        help="Warmup iterations before measurement (default: 1)",
    )
    parser.add_argument(
        "--max-regression-pct",
        type=float,
        default=10.0,
        help="Max allowed candidate latency regression %% over baseline in ABBA mode (default: 10.0)",
    )
    parser.add_argument(
        "--budget-ms",
        type=float,
        default=None,
        help="Optional hard ceiling on median wall-clock latency in ms",
    )
    parser.add_argument(
        "--max-rss-mib",
        type=float,
        default=None,
        help="Optional hard ceiling on child peak RSS in MiB (e.g. 250)",
    )
    parser.add_argument(
        "--min-sccache-rust-hit-pct",
        type=float,
        default=None,
        help="Optional minimum Rust sccache hit rate %% across measured runs",
    )
    parser.add_argument(
        "--sccache-bin",
        default="sccache",
        help="Path to sccache executable (default: sccache)",
    )
    parser.add_argument(
        "--rss-backend",
        choices=("auto", "wait4", "usr-bin-time"),
        default="auto",
        help="Peak RSS measurement backend (default: auto)",
    )
    parser.add_argument("--cwd", type=Path, default=None, help="Working directory for commands")
    parser.add_argument(
        "--timeout-sec",
        type=float,
        default=None,
        help="Optional per-invocation timeout in seconds",
    )
    parser.add_argument(
        "--json-out",
        type=Path,
        default=None,
        help="Write structured JSON receipt to this path",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print structured JSON receipt to stdout instead of human table",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        report = execute_gate(
            cmd_a=args.cmd_a,
            cmd_b=args.cmd_b,
            cmd=args.cmd,
            rounds=args.rounds,
            warmup=args.warmup,
            max_regression_pct=args.max_regression_pct,
            budget_ms=args.budget_ms,
            max_rss_mib=args.max_rss_mib,
            min_sccache_rust_hit_pct=args.min_sccache_rust_hit_pct,
            sccache_bin=args.sccache_bin,
            cwd=args.cwd,
            timeout_sec=args.timeout_sec,
            rss_backend=args.rss_backend,
        )
    except (ValueError, RuntimeError) as exc:
        err_report = {
            "schemaVersion": 1,
            "verdict": "INVALID_COMMAND_FAILURE",
            "exitCode": EXIT_INVALID,
            "error": {"message": str(exc)},
        }
        if args.json_out is not None:
            args.json_out.parent.mkdir(parents=True, exist_ok=True)
            args.json_out.write_text(
                json.dumps(err_report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
            )
        if args.json:
            print(json.dumps(err_report, indent=2, ensure_ascii=False))
        else:
            print(f"ERROR: {exc}", file=sys.stderr)
        return EXIT_INVALID

    if args.json_out is not None:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(
            json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )

    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(render_human_table(report))

    return int(report["exitCode"])


if __name__ == "__main__":
    raise SystemExit(main())
