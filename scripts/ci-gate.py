"""对照共享计划核验结果全集、源码身份和当前 CI attempt。"""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("ci_scope", ROOT / "scripts/ci-scope.py")
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)
spec = importlib.util.spec_from_file_location(
    "verification_evidence", ROOT / "scripts/verification-evidence.py"
)
evidence = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evidence)


ARTIFACT_DIR_RE = re.compile(r"^ci-checks-(?P<run_id>[^-]+)-(?P<attempt>\d+)-(?P<slot>.+)$")


def load_reports(reports_dir, ci_run=None):
    """加载门禁报告；同 CI run 下若同一 slot 存在多次 attempt，只采纳不高于当前 attempt 的最新一次。"""
    if not reports_dir.exists():
        return [], []
    expected_run_id, expected_attempt_raw = ci_run if ci_run else (None, None)
    expected_attempt = evidence.parse_ci_attempt(expected_attempt_raw) if expected_run_id else None
    slotted = {}
    selected = []
    for entry in sorted(reports_dir.iterdir()):
        match = ARTIFACT_DIR_RE.match(entry.name) if entry.is_dir() else None
        if match and expected_run_id and expected_attempt is not None:
            run_id = match.group("run_id")
            attempt = evidence.parse_ci_attempt(match.group("attempt"))
            slot = match.group("slot")
            if run_id == expected_run_id and attempt is not None and attempt <= expected_attempt:
                previous = slotted.get(slot)
                if previous is None or attempt > previous[0]:
                    slotted[slot] = (attempt, run_id, entry)
                continue
        if entry.is_dir():
            selected.extend((None, path) for path in sorted(entry.rglob("report.json")))
        elif entry.name == "report.json":
            selected.append((None, entry))
    for attempt, run_id, directory in sorted(slotted.values(), key=lambda item: item[2].name):
        selected.extend(
            ((run_id, str(attempt)), path) for path in sorted(directory.rglob("report.json"))
        )
    reports = []
    failures = []
    for declared, path in selected:
        value = json.loads(path.read_text())
        if value.get("kind") != "verification-report":
            continue
        if declared is not None:
            identity = value.get("identity", {})
            if (identity.get("ciRunId"), identity.get("ciAttempt")) != declared:
                failures.append("report artifact identity mismatch: " + str(path.name))
        reports.append(value)
    return reports, failures


def validate(plan, reports, groups, ci_run=None, platform=None):
    expected = {
        item["id"]: item
        for item in plan["items"]
        if item["group"] in groups and (platform is None or platform in item["platforms"])
    }
    failures = []
    actual = {}
    for report in reports:
        try:
            evidence.validate(report, plan)
        except (ValueError, KeyError, TypeError) as error:
            failures.append("invalid verification evidence: " + str(error))
        if report.get("status") == "blocked":
            failures.append("report is blocked")
        elif report.get("status") not in {"passed", "not-applicable"}:
            failures.append("report is incomplete, failed or invalidated")
        identity = report.get("identity", {})
        if identity.get("planHash") != plan["planHash"] or any(
            identity.get(key) != value for key, value in plan["source"].items()
        ):
            failures.append("report source or plan identity mismatch")
        if ci_run:
            expected_run_id, expected_attempt = ci_run
            report_attempt = evidence.parse_ci_attempt(identity.get("ciAttempt"))
            max_attempt = evidence.parse_ci_attempt(expected_attempt)
            if (
                identity.get("ciRunId") != expected_run_id
                or report_attempt is None
                or max_attempt is None
                or report_attempt > max_attempt
            ):
                failures.append("report is from another CI run or attempt")
        for result in report.get("results", []):
            name = result.get("id")
            if name in actual:
                failures.append("duplicate required check " + str(name))
            actual[name] = result
            if name not in expected:
                failures.append("unexpected check " + str(name))
                continue
            item = expected[name]
            if report.get("platform") not in item["platforms"]:
                failures.append("wrong platform for " + name)
            if ci_run and report.get("platform") != scope.CI_PLATFORMS[item["group"]]:
                failures.append("wrong CI execution lane for " + name)
            if result.get("status") == "blocked":
                reason = result.get("reason")
                suffix = f" (blocked: {reason})" if reason else " (blocked)"
                failures.append("required check did not pass: " + name + suffix)
            elif result.get("status") != "passed" or result.get("exitCode") != 0:
                failures.append("required check did not pass: " + name)
            if "expectedTests" in item:
                tests = result.get("tests", [])
                names = [test.get("script") for test in tests]
                required = item["expectedTests"].get(report.get("platform"), [])
                if len(names) != len(set(names)) or set(names) != set(required):
                    failures.append("missing or duplicate runner tests: " + name)
                if not all(
                    test.get("status") == "passed"
                    and test.get("passed") is True
                    and test.get("exitCode") == 0
                    for test in tests
                ):
                    failures.append("runner contains unfinished tests: " + name)
    failures.extend(
        "missing required check " + name for name in sorted(set(expected) - set(actual))
    )
    return failures


def validate_jobs(plan, workflow, needs):
    failures = []
    for job, groups in scope.JOB_GROUPS[workflow].items():
        if job not in needs:
            failures.append("missing required job " + job)
            continue
        needed = groups is None or any(item["group"] in groups for item in plan["items"])
        value = needs[job].get("result")
        if value != "success" and (needed or value != "skipped"):
            failures.append(f"job {job}: {value}; applicable={needed}")
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--workflow", choices=("gui", "verify", "release"), default=os.environ.get("GATE_KIND")
    )
    parser.add_argument("--base")
    parser.add_argument("--expected-plan-hash")
    parser.add_argument("--reports", type=Path, default=ROOT / "target/ci/checks")
    args = parser.parse_args()
    if args.workflow == "release":
        expected = {"SCOPE_RESULT", "WORK_RESULT", "HOMEBREW_RESULT"}
        results = {key: os.environ.get(key) for key in expected}
        needed = os.environ.get("NEEDED")
        passed = (
            needed in ("true", "false")
            and results["SCOPE_RESULT"] == "success"
            and all(
                scope.require_result(needed == "true", results[key])
                for key in ("WORK_RESULT", "HOMEBREW_RESULT")
            )
        )
        print(json.dumps({"needed": needed, "results": results, "passed": passed}))
        return 0 if passed else 1
    if args.workflow not in scope.WORKFLOW_GROUPS:
        raise ValueError("a declared workflow gate is required")
    plan = scope.repository_plan(ROOT, args.base)
    identity = evidence.current_identity(plan)
    ci_run = (identity["ciRunId"], identity["ciAttempt"])
    reports, failures = load_reports(args.reports, ci_run)
    if args.expected_plan_hash:
        recomputed = scope.canonical_plan_hash(plan)
        if plan["planHash"] != recomputed or recomputed != args.expected_plan_hash:
            failures.append(
                f"recomputed planHash ({plan['planHash']}) differs from expected plan_hash ({args.expected_plan_hash})"
            )
    failures += validate(
        plan,
        reports,
        scope.WORKFLOW_GROUPS[args.workflow],
        ci_run,
    )
    failures += validate_jobs(plan, args.workflow, json.loads(os.environ.get("NEEDS_JSON", "{}")))
    try:
        journeys = evidence.summarize(
            plan,
            [result for report in reports for result in report.get("results", [])],
            "invalidated" if failures else None,
            identity,
            allow_earlier_attempt=True,
        )
    except ValueError as error:
        failures.append(str(error))
        journeys = []
    print(
        json.dumps(
            {
                "planHash": plan["planHash"],
                "failures": failures,
                "passed": not failures,
                "journeys": journeys,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 1 if failures else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, KeyError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
