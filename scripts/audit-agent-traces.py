#!/usr/bin/env python3
"""Offline waste audit for agent JSONL and verify-turn receipts. Never print raw trace text."""

import argparse
from collections import Counter, defaultdict
from datetime import datetime
import json
import math
import os
from pathlib import Path
import re
import shlex
import sys
import tempfile
import time

FIXES = {
    "repeated_failure": "Stop retrying the same failure. Inspect the first error and change one input.",
    "slow_step": "Time the slow command separately and narrow the verification scope where supported.",
    "env_doc_drift": "Check executable paths, supported flags and method names against the current CLI.",
    "verification_bypass": "Use scripts/local-cargo.py, keep push hooks enabled and restore lost assertions.",
}
DRIFT = {
    "missing file": r"ENOENT|no such file or directory",
    "unknown flag": r"unknown flag",
    "missing method": r"methodNotFound",
    "missing command": r"command not found",
}


def decode(raw):
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def records(path):
    with path.open("rb") as stream:
        # verify-turn writes indented JSON. Keep large JSONL transcripts streaming.
        if path.suffix == ".json" or stream.peek(256).lstrip().startswith((b"{\n", b"{\r")):
            obj = decode(stream.read())
            if obj is not None:
                yield obj
                return
            stream.seek(0)
        for line in stream:
            obj = decode(line)
            if obj is not None:
                yield obj


def number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        result = float(value)
        return result if math.isfinite(result) else None
    except (ValueError, OverflowError):
        return None


def timestamp(value, fallback):
    seconds = number(value)
    if seconds is not None:
        return seconds / 1000 if seconds > 1e12 else seconds
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value).timestamp()
        except (ValueError, OverflowError, OSError):
            pass
    return fallback


def duration(event):
    for name in ("duration_ms", "elapsed_ms", "durationMs", "elapsedMs"):
        ms = number(event.get(name))
        if ms is not None:
            return ms / 1000
    for name in (
        "duration_sec",
        "duration_seconds",
        "elapsed_sec",
        "wall_time_seconds",
        "duration",
    ):
        seconds = number(event.get(name))
        if seconds is not None:
            return seconds
    span = event.get("duration")
    if isinstance(span, dict):
        return (number(span.get("secs")) or 0) + (number(span.get("nanos")) or 0) / 1e9
    return 0


def events(path, since):
    pending = {}
    modified = path.stat().st_mtime
    for record in records(path):
        payload = record.get("payload")
        event = payload if isinstance(payload, dict) else record
        kind = event.get("type")
        call_id = event.get("call_id")
        if kind == "function_call" and isinstance(call_id, str):
            args = event.get("arguments")
            if isinstance(args, str):
                args = decode(args)
            if isinstance(args, dict) and ("cmd" in args or "command" in args):
                pending[call_id] = args
            continue
        if kind == "function_call_output" and isinstance(call_id, str):
            args = pending.pop(call_id, None)
            if not args:
                continue
            output = event.get("output", "")
            result = decode(output) if isinstance(output, str) else output
            event = {**args, **(result if isinstance(result, dict) else {}), "output": output}
            if isinstance(output, str):
                code = re.search(r"(?im)^Process exited with code (-?\d+)", output)
                wall = re.search(r"(?im)^Wall time: ([\d.]+) seconds", output)
                if code:
                    event["exit_code"] = code[1]
                if wall:
                    event["wall_time_seconds"] = wall[1]
        elif kind == "exec_command_end" and isinstance(call_id, str):
            pending.pop(call_id, None)  # A transcript may also echo function_call_output.
        if timestamp(record.get("timestamp", event.get("timestamp")), modified) < since:
            continue
        run = record.get("run_id") or record.get("session_id") or event.get("run_id")
        run = run if isinstance(run, str) else ""
        commands = event.get("commands_run")
        if isinstance(commands, list):
            for command in commands:
                if isinstance(command, dict) and command.get("exit_code") is not None:
                    yield run, command
        if (
            "cmd" in event
            or "command" in event
            or "assertion_deletion_guard" in event
            or duration(event)
        ):
            yield run, event


def normalize(command):
    if isinstance(command, list) and all(isinstance(arg, str) for arg in command):
        return tuple(command)
    if not isinstance(command, str):
        return ()
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|<>\n")
        lexer.whitespace_split = True
        lexer.whitespace = " \t\r"
        words = []
        for word in lexer:
            # shlex groups adjacent operators and newlines. Keep quoted scripts intact.
            if "\n" in word and not word.strip(lexer.punctuation_chars):
                for part in re.findall(r"[^\n]+|\n", word):
                    words.append(";" if part == "\n" else part)
            else:
                words.append(word)
        return tuple(words)
    except ValueError:
        return ()


def git_push_skips_verification(args):
    args = iter(args)
    for arg in args:
        if arg in ("-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"):
            next(args, None)
        elif arg == "--":
            return False
        elif not arg.startswith("-"):
            if arg != "push":
                return False
            for option in args:
                if option == "--":
                    break
                if option == "--no-verify":
                    return True
            return False
    return False


def bypasses(argv, depth=0):
    """Inspect command positions only, including shell wrappers used in agent logs."""
    if depth > 4:
        return
    start = 0
    for i in range(len(argv) + 1):
        if i < len(argv) and argv[i] not in ("&&", "||", "|", ";", "&"):
            continue
        parts = argv[start:i]
        start = i + 1
        while parts and (parts[0] in ("env", "sudo", "command", "time") or "=" in parts[0]):
            parts = parts[1:]
        if not parts:
            continue
        exe = os.path.basename(parts[0])
        if exe == "cargo":
            yield "bare cargo"
        elif exe == "git" and git_push_skips_verification(parts[1:]):
            yield "git push --no-verify"
        elif exe in ("bash", "sh", "zsh"):
            for index, arg in enumerate(parts[1:-1], 1):
                if arg == "--" or not arg.startswith("-"):
                    break
                if not arg.startswith("--") and arg.endswith("c"):
                    yield from bypasses(normalize(parts[index + 1]), depth + 1)
                    break


def audit(paths, since, slow, repeat):
    counts = Counter(dict.fromkeys(FIXES, 0))
    patterns = Counter()
    longest = defaultdict(float)
    drift_runs = defaultdict(set)
    drift_counts = Counter()
    first_seen = {}
    scanned = 0

    def add(category, detail, count=1):
        patterns[category, detail] += count
        counts[category] += count

    for file_no, path in enumerate(paths, 1):
        failures = Counter()
        for event_no, (run, event) in enumerate(events(path, since), 1):
            scanned += 1
            argv = normalize(event.get("cmd", event.get("command")))
            # Only opaque report-local IDs leave the analysis. Arguments, filenames,
            # environment values and error messages can all contain credentials.
            label = (
                first_seen.setdefault(argv, f"command at file {file_no}, event {event_no}")
                if argv
                else "turn"
            )
            elapsed = duration(event)
            if elapsed > slow:
                add("slow_step", label)
                longest[label] = max(longest[label], elapsed)
            for reason in sorted(set(bypasses(argv))):
                add("verification_bypass", reason)
            guard = event.get("assertion_deletion_guard")
            if isinstance(guard, dict) and guard.get("passed") is False:
                add("verification_bypass", "assertion_deletion_guard")

            code = number(event.get("exit_code", event.get("exitCode", event.get("returncode"))))
            if argv and code == 0:
                failures.pop((run, argv), None)
            if code is None or code == 0:
                continue
            if argv:
                key = (run, argv)
                failures[key] += 1
                if failures[key] >= repeat:
                    add("repeated_failure", label, repeat if failures[key] == repeat else 1)
            output = " ".join(
                str(event.get(k, ""))
                for k in (
                    "stderr",
                    "stdout",
                    "error",
                    "output",
                    "stderr_tail",
                    "stdout_tail",
                    "aggregated_output",
                )
            )
            for reason, regex in DRIFT.items():
                if re.search(regex, output, re.I):
                    drift_runs[reason].add(run or path)
                    drift_counts[reason] += 1

    for reason, runs in drift_runs.items():
        if len(runs) >= 2:
            add("env_doc_drift", reason, drift_counts[reason])

    rows = []
    for (category, detail), count in sorted(patterns.items(), key=lambda item: (-item[1], item[0])):
        row = {"category": category, "detail": detail, "count": count}
        if category == "slow_step":
            row["max_seconds"] = round(longest[detail], 3)
        rows.append(row)
    return {
        "schemaVersion": 1,
        "files_scanned": len(paths),
        "events_scanned": scanned,
        "summary_counts": dict(counts),
        "top_waste_patterns": rows,
        "recommended_fixes": sorted(FIXES[k] for k, count in counts.items() if count),
    }


def markdown(report):
    lines = [
        "# Agent trace audit",
        "",
        f"{report['files_scanned']} files, {report['events_scanned']} events",
        "",
    ]
    for row in report["top_waste_patterns"][:10]:
        timing = f" (max {row['max_seconds']}s)" if "max_seconds" in row else ""
        lines.append(f"- {row['count']} × {row['category']} — {row['detail']}{timing}")
    if not report["recommended_fixes"]:
        lines.append("No waste patterns detected.")
    else:
        lines.extend(["", "## Recommended fixes", ""])
        lines.extend("- " + fix for fix in report["recommended_fixes"])
    return "\n".join(lines) + "\n"


def write(target, content):
    if target == "-":
        sys.stdout.write(content)
        return
    path = Path(target)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as tmp:
        try:
            tmp.write(content.encode("utf-8"))
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inputs", nargs="+", type=Path, required=True)
    parser.add_argument("--since-hours", type=float)
    parser.add_argument("--slow-step-sec", type=float, default=600)
    parser.add_argument("--repeat-threshold", type=int, default=3)
    parser.add_argument("--json")
    parser.add_argument("--markdown")
    args = parser.parse_args()
    if not args.json and not args.markdown:
        args.markdown = "-"
    if args.json == args.markdown:
        parser.error("choose separate outputs for JSON and Markdown")
    if args.repeat_threshold < 1 or any(
        n is not None and (not math.isfinite(n) or n < 0)
        for n in (args.since_hours, args.slow_step_sec)
    ):
        parser.error("thresholds must be finite and nonnegative, with at least one repetition")
    since = time.time() - args.since_hours * 3600 if args.since_hours is not None else -math.inf
    outputs = [Path(t).resolve() for t in (args.json, args.markdown) if t and t != "-"]
    if len(set(outputs)) != len(outputs) or any(p.resolve() in outputs for p in args.inputs):
        parser.error("outputs must be distinct from each other and from explicit inputs")
    paths = set()
    for source in args.inputs:
        if source.is_dir():
            paths.update(
                p.resolve()
                for p in source.rglob("*")
                if p.suffix in (".json", ".jsonl") and p.is_file()
            )
        elif source.is_file():
            paths.add(source.resolve())
        else:
            parser.error("input must be an existing file or directory")
    paths.difference_update(outputs)
    report = audit(sorted(paths), since, args.slow_step_sec, args.repeat_threshold)
    if args.json:
        write(args.json, json.dumps(report, sort_keys=True, indent=2, allow_nan=False) + "\n")
    if args.markdown:
        write(args.markdown, markdown(report))


if __name__ == "__main__":
    try:
        main()
    except OSError as exc:
        sys.exit(f"Audit I/O failure (errno {exc.errno})")
