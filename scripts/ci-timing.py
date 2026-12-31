"""保存 gh 原始运行数据，保守拆分排队、准备、验收和上传清理。"""

import argparse
from collections import defaultdict
import csv
from datetime import datetime
import json
from pathlib import Path
import re
import statistics
import subprocess


def instant(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")) if value else None


def seconds(start, end):
    return max(0.0, (instant(end) - instant(start)).total_seconds()) if start and end else None


def collect(repository, limit):
    def api(endpoint):
        return json.loads(subprocess.check_output(["gh", "api", endpoint], text=True))

    runs = []
    for page in range(1, (limit + 99) // 100 + 1):
        runs += api(f"repos/{repository}/actions/runs?per_page=100&page={page}")["workflow_runs"]
    snapshot = []
    for run in runs[:limit]:
        for attempt in range(1, run.get("run_attempt", 1) + 1):
            endpoint = f"repos/{repository}/actions/runs/{run['id']}/attempts/{attempt}"
            attempt_run = api(endpoint) if run.get("run_attempt", 1) > 1 else run
            jobs = []
            page = 1
            while True:
                batch = api(f"{endpoint}/jobs?per_page=100&page={page}")["jobs"]
                jobs += batch
                if len(batch) < 100:
                    break
                page += 1
            snapshot.append({"run": attempt_run, "jobs": jobs})
    return snapshot


def phase(name):
    value = name.lower()
    if value.startswith("post ") or any(
        word in value
        for word in ("upload-artifact", "collect isolated", "archive smoke", "complete job")
    ):
        return "upload_cleanup"
    if any(
        word in value
        for word in (
            "verify host behavior",
            "shared plan",
            "required portable plan",
            "shared mobile plan",
            "relay contracts with their required runtime",
        )
    ):
        # 这些复合 step 包含构建或安装；没有子报告不能全计作测试。
        return "mixed_work"
    if re.search(
        r"setup-|checkout@|rust-cache@|actions/cache@|download-artifact@|set up job|prepare|install|build |restore|locate|identify .*cache|retain .*runtime|select .*baseline",
        value,
    ):
        return "preparation"
    if any(
        word in value
        for word in (
            "gate",
            "require every",
            "require applicable",
            "require all",
            "require planned",
            "determine",
            "record ",
            "measured",
            "validate workflow",
        )
    ):
        return "control"
    if re.search(r"verify|smoke|test|contract|audit|check ", value):
        return "validation"
    return "unclassified"


def predecessors(job, jobs):
    name = job["name"]
    if name in ("GUI gate", "Linux checks and container Runtime", "Release gate"):
        excluded = (
            "Linux Web+Core shadow (",
            "Linux Electron repeated qualification",
            "macOS repeated baseline (",
            "Assemble draft release",
            "Prune stale main-branch Actions caches",
        )
        return [
            entry
            for entry in jobs
            if entry["id"] != job["id"] and not entry["name"].startswith(excluded)
        ]
    if name == "macOS Core contracts":
        # 旧快照由独立合同矩阵汇总，新布局由共享矩阵汇总。
        shards = [entry for entry in jobs if entry["name"].startswith("macOS Core contracts (")]
        return shards or [entry for entry in jobs if entry["name"].startswith("macOS GUI smoke (")]
    plan = {"Determine applicable work", "Determine required verification"}
    if name in plan:
        return []
    required = set(plan)
    if name in ("Linux GUI portable contracts", "Linux GUI unit tests") or name.startswith(
        ("Linux GUI browser (", "Linux GUI portable contracts (")
    ):
        required.add("Linux GUI build")
        if name.startswith("Linux GUI browser (") and not any(
            entry["name"] == "Linux GUI build" for entry in jobs
        ):
            required.add("Linux GUI portable contracts")
    elif name in ("Linux Core contracts", "Linux Relay transport contracts") or name.startswith(
        ("Linux Web+Core (", "Linux Web+Core shadow (")
    ):
        required.update(("Linux GUI build", "Linux Core build (v2 mold)", "Linux Web+Core build"))
    elif name.startswith(
        ("macOS GUI smoke (", "macOS Core contracts (", "macOS repeated baseline (")
    ):
        required.update(("Linux GUI build", "macOS GUI build and contracts"))
    elif name.startswith(("Linux Rust tests (", "Linux Harness integration (")) or name in (
        "Linux container Runtime",
        "Linux container Runtime (fast)",
    ):
        required.update(("Linux Core build (v2 mold)", "Linux Core build and smoke"))
        if name.startswith("Linux Rust tests ("):
            required.update(("Linux nextest test archives", "Linux nextest archives and doc-tests"))
        elif name != "Linux Harness integration (extended)":
            required.update(
                (
                    "Linux schema, doc-tests and native test binaries",
                    "Linux schema and native test binaries",
                )
            )
    elif name in ("Native Linuxbrew install and upgrade", "Assemble draft release"):
        required.update(
            entry["name"] for entry in jobs if entry["name"].startswith("Bundle and install (")
        )
        if name == "Assemble draft release":
            required.add("Native Linuxbrew install and upgrade")
    return [entry for entry in jobs if entry["name"] in required]


def planned_tier(jobs):
    # 只有门禁显式记录的计划能区分未命中、未获机和有意延期。
    for job in jobs:
        if job["name"] not in {"GUI gate", "Linux checks and container Runtime"}:
            continue
        for step in job.get("steps", []):
            match = re.fullmatch(
                r"Require every .+ \((full-native|pr-fast-renderer|pr-all-macos|pr-linux|local-macos|macos-verify-diagnostic|main-cache-warm)\)",
                step["name"],
            )
            if match:
                return match.group(1)
    return "unknown"


def feedback_clocks(runs):
    """按事件和候选 SHA 分开计时。重跑间隔只进最终反馈，不算作获机等待。"""
    grouped = defaultdict(list)
    for run in runs:
        if run["event"] in ("pull_request", "merge_group"):
            grouped[(run["event"], run["sha"])].append(run)
    clocks = []
    for (event, sha), samples in grouped.items():
        start = min((run["created_at"] for run in samples), key=instant)
        first = [run for run in samples if run["attempt"] == 1]
        latest = {run["run_id"]: run for run in samples}
        initial_ends = [run["last_job_at"] for run in first]
        final_ends = [run["finished_at"] for run in latest.values()]
        clocks.append(
            {
                "event": event,
                "sha": sha,
                "created_at": start,
                "workflows": len(latest),
                "planned_tiers": sorted(
                    {
                        run["planned_tier"]
                        for run in latest.values()
                        if run["planned_tier"] != "unknown"
                    }
                ),
                "macos_runner_minutes": sum(run["macos_runner_minutes"] for run in samples),
                "first_wall_s": seconds(start, max(initial_ends, key=instant))
                if len(first) == len(latest) and all(initial_ends)
                else None,
                "final_wall_s": seconds(start, max(final_ends, key=instant))
                if all(final_ends)
                else None,
                "conclusions": [run["conclusion"] for run in latest.values()],
            }
        )
    return clocks


def analyze(snapshot):
    rows, steps, runs = [], [], []
    seen_jobs = set()
    seen_attempts = set()
    for entry in sorted(snapshot, key=lambda entry: entry["run"].get("run_attempt", 1)):
        run, jobs = entry["run"], entry["jobs"]
        attempt = run.get("run_attempt", 1)
        if any(job.get("run_attempt", attempt) != attempt for job in jobs):
            raise ValueError("Snapshot mixes workflow attempts; collect attempt-specific jobs")
        if (run["id"], attempt) in seen_attempts:
            continue
        seen_attempts.add((run["id"], attempt))
        started = (
            run["created_at"] if attempt == 1 else run.get("run_started_at") or run["created_at"]
        )
        row_start = len(rows)
        tier = planned_tier(jobs)
        failed_steps = []
        full = any(job["name"] == "macOS native Harness" and job.get("steps") for job in jobs)
        layout = (
            "shared-plan"
            if any(job["name"] == "Determine required verification" for job in jobs)
            else "workflow-specific"
        )
        ended = []
        for job in jobs:
            # 局部重跑可能给继承的 job 分配新 ID，但执行起止时间不变。
            key = (run["id"], job["name"], job.get("started_at"), job.get("completed_at"))
            if job.get("completed_at"):
                if key in seen_jobs:
                    continue
                seen_jobs.add(key)
                ended.append(job["completed_at"])
            totals = defaultdict(float)
            for step in job.get("steps", []):
                if step.get("conclusion") == "skipped":
                    continue
                duration = seconds(step.get("started_at"), step.get("completed_at"))
                category = phase(step["name"])
                if step.get("conclusion") == "failure" and step.get("completed_at"):
                    failed_steps.append(
                        {
                            "completed_at": step["completed_at"],
                            "job": job["name"],
                            "step": step["name"],
                            "phase": category,
                        }
                    )
                if duration is not None:
                    totals[category] += duration
                steps.append(
                    {
                        "run_id": run["id"],
                        "job_id": job["id"],
                        "attempt": job.get("run_attempt", attempt),
                        "step": step["name"],
                        "phase": category,
                        "seconds": duration,
                        "conclusion": step.get("conclusion"),
                    }
                )
            unassigned = (
                job.get("conclusion") == "cancelled"
                and not job.get("runner_name")
                and not job.get("steps")
            )
            skipped = job.get("conclusion") == "skipped"
            arrival = job.get("completed_at") if unassigned else job.get("started_at")
            wall = 0 if unassigned or skipped else seconds(arrival, job.get("completed_at"))
            wait = None if skipped else seconds(started, arrival)
            deps = [
                dep["completed_at"]
                for dep in predecessors(job, jobs)
                if dep.get("completed_at")
                and dep.get("conclusion") != "skipped"
                and instant(dep["completed_at"]) <= instant(arrival or started)
            ]
            ready = max([started, *deps], key=instant)
            dag = min(wait or 0, seconds(started, ready) or 0)
            created = job.get("created_at") or ready
            runner_wait = None if skipped else seconds(max((created, ready), key=instant), arrival)
            labels = job.get("labels", [])
            os_name = (
                "macOS"
                if any("macos" in label.lower() for label in labels)
                else "Linux"
                if any("ubuntu" in label.lower() for label in labels)
                else "other"
            )
            rows.append(
                {
                    "workflow": run["name"],
                    "run_id": run["id"],
                    "sha": run["head_sha"],
                    "event": run["event"],
                    "run_conclusion": run.get("conclusion"),
                    "layout": layout,
                    "planned_tier": tier,
                    "verify_scope": "native-and-portable" if full else "other",
                    "job_id": job["id"],
                    "job": job["name"],
                    "attempt": job.get("run_attempt", attempt),
                    "conclusion": job.get("conclusion"),
                    "os": os_name,
                    "runner": job.get("runner_name"),
                    "unassigned_cancellation": unassigned,
                    "runner_group": job.get("runner_group_name"),
                    "cache_state": "unknown",
                    "wait_from_run_s": wait,
                    "dag_wait_estimate_s": dag,
                    "post_dependency_delay_estimate_s": runner_wait,
                    # Jobs API 未提供真实 ready 时刻，不能把调度/矩阵等待当成机器排队。
                    "runner_wait_lower_bound_s": None,
                    "unattributed_wait_s": max(0, (wait or 0) - dag - (runner_wait or 0)),
                    "preparation_s": totals["preparation"],
                    "validation_s": totals["validation"],
                    "mixed_work_s": totals["mixed_work"],
                    "upload_cleanup_s": totals["upload_cleanup"],
                    "control_s": totals["control"],
                    "unclassified_s": totals["unclassified"]
                    + max(0, (wall or 0) - sum(totals.values())),
                    "wall_s": wall,
                }
            )
        completed = run["status"] == "completed"
        last_job = max(ended, key=instant) if completed and ended else None
        first_failure = (
            min(failed_steps, key=lambda step: instant(step["completed_at"]))
            if failed_steps
            else None
        )
        runs.append(
            {
                "workflow": run["name"],
                "run_id": run["id"],
                "attempt": attempt,
                "sha": run["head_sha"],
                "event": run["event"],
                "conclusion": run.get("conclusion"),
                "layout": layout,
                "verify_scope": "native-and-portable" if full else "other",
                "created_at": run["created_at"],
                "planned_tier": tier,
                "macos_runner_minutes": sum(
                    row["wall_s"] or 0 for row in rows[row_start:] if row["os"] == "macOS"
                )
                / 60,
                "last_job_at": last_job,
                "finished_at": (run.get("updated_at") or last_job) if completed else None,
                "wall_s": seconds(started, last_job),
                "runner_minutes": sum(row["wall_s"] or 0 for row in rows[row_start:]) / 60,
                "first_failure_feedback_s": seconds(started, first_failure["completed_at"])
                if first_failure
                else None,
                "first_failure": first_failure,
            }
        )
    grouped = defaultdict(list)
    for row in rows:
        grouped[
            tuple(
                row[key]
                for key in (
                    "workflow",
                    "job",
                    "event",
                    "conclusion",
                    "layout",
                    "verify_scope",
                    "planned_tier",
                    "cache_state",
                )
            )
        ].append(row)
    summary = []
    measures = (
        "wall_s",
        "preparation_s",
        "validation_s",
        "mixed_work_s",
        "upload_cleanup_s",
        "dag_wait_estimate_s",
        "post_dependency_delay_estimate_s",
    )
    for key, samples in sorted(grouped.items(), key=lambda pair: str(pair[0])):
        item = dict(
            zip(
                (
                    "workflow",
                    "job",
                    "event",
                    "conclusion",
                    "layout",
                    "verify_scope",
                    "planned_tier",
                    "cache_state",
                ),
                key,
            )
        )
        item["samples"] = len(samples)
        for measure in measures:
            values = [sample[measure] for sample in samples if sample[measure] is not None]
            item[measure] = (
                {"median": statistics.median(values), "max": max(values), "min": min(values)}
                if values
                else None
            )
        summary.append(item)
    return {
        "notes": [
            "DAG waiting is estimated from known predecessor completions. Post-dependency delay runs from max(job creation, estimated dependency completion) to job start; it can include matrix throttling, orchestration, shared quota and provisioning. Jobs API cannot isolate machine queue time, so legacy runner_wait_lower_bound_s is unknown (null). Residual waiting stays unattributed.",
            "Mixed steps include compilation/installation and validation; do not count them as pure test time. Child reports or logs are needed for an exact split.",
            "Cache state is unknown without cache logs. Compare successful runs with the same coverage, platform and cache state; cancelled/failed/incomplete runs are retained separately.",
            "Runner minutes are accumulated observed job wall time, not a billing estimate. Incomplete jobs have no complete duration.",
            "Attempt one starts at creation. Reruns start at run_started_at and exclude copied jobs. Cancellations without runner or steps count as waiting through completion and zero runner minutes. Annotations are needed to attribute capacity.",
            "Clocks group the collected workflows by event and head SHA. First feedback ends at the last first-attempt job. Final feedback includes rerun gaps through the last update. A limited snapshot can omit entire workflows.",
            "First failure feedback uses a real failed step's completion timestamp, not strings printed by unit-test fixtures. Its phase distinguishes preparation/infrastructure failures from validation or mixed steps; it is not the exact assertion-failure instant.",
        ],
        "clocks": feedback_clocks(runs),
        "runs": runs,
        "jobs": rows,
        "steps": steps,
        "cohorts": summary,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--collect", metavar="OWNER/REPO")
    source.add_argument("--input", type=Path)
    parser.add_argument("--limit", type=int, default=50)
    parser.add_argument("--output", type=Path, default=Path("target/ci/timing"))
    args = parser.parse_args()
    snapshot = (
        collect(args.collect, args.limit) if args.collect else json.loads(args.input.read_text())
    )
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / "snapshot.json").write_text(json.dumps(snapshot, indent=2) + "\n")
    result = analyze(snapshot)
    (args.output / "analysis.json").write_text(json.dumps(result, indent=2) + "\n")
    for name in ("jobs", "steps", "runs", "clocks"):
        with (args.output / (name + ".csv")).open("w", newline="") as stream:
            values = result[name]
            if values:
                writer = csv.DictWriter(stream, fieldnames=list(values[0]))
                writer.writeheader()
                writer.writerows(values)
    print(
        json.dumps({"runs": len(snapshot), "jobs": len(result["jobs"]), "output": str(args.output)})
    )


if __name__ == "__main__":
    main()
