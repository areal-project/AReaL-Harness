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


ARTIFACT_DIR_RE = re.compile(
    r"^ci-checks-(?:(?:verify|gui)-)?(?P<run_id>[^-]+)-(?P<attempt>\d+)-(?P<slot>.+)$"
)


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


def tiering_permitted(plan, event_name=None):
    tiering = plan.get("tiering") or {}
    if (
        not tiering.get("enabled")
        or plan.get("selectionFallback")
        or plan.get("selectionMode") != "diff"
        or plan.get("fallbackPaths")
        or event_name != "pull_request"
    ):
        return False
    paths = plan["paths"]
    affected = scope.impact(paths)
    tier = tiering.get("tier")
    if tier == "pr-linux":
        pr_info = plan.get("source", {}).get("prComparison") or {}
        if (
            pr_info.get("fallbackReason")
            or pr_info.get("sameRepoHead") is not True
            or not scope.verified_queue(tiering.get("governanceProof"), allow_unknown_bypass=True)
            or scope.linux_tiering_blocker(paths, affected) is not None
        ):
            return False
        expected_deferred = [
            item for item in plan["items"] if scope.is_linux_deferred_item(item, paths)
        ]
        if not expected_deferred:
            return False
        manifest_path = ROOT / "clients/gui/scripts/test-manifest.json"
        if not manifest_path.is_file() or not scope.deferred_items_covered_by_merge_group(
            expected_deferred,
            paths,
            plan.get("source") or {},
            json.loads(manifest_path.read_text()),
            selection_mode=plan.get("selectionMode", "diff"),
            comparison_base=plan.get("comparisonBase"),
            root=ROOT,
        ):
            return False
        expected_groups = sorted({item["group"] for item in expected_deferred})
        expected_item_ids = sorted(
            item["id"] for item in expected_deferred if item["id"] in scope.DEFERRED_LINUX_ITEM_IDS
        )
        recorded_item_ids = tiering.get("deferredItems", [])
        return (
            tiering.get("deferredGroups") == expected_groups
            and recorded_item_ids == expected_item_ids
            and all(
                item.get("executionTier")
                == ("merge-queue" if scope.is_linux_deferred_item(item, paths) else "pr-push")
                for item in plan["items"]
            )
        )
    if not scope.verified_queue(tiering.get("governanceProof")) or not scope.eligible_for_all_macos(
        paths, affected
    ):
        return False
    if tier == "pr-all-macos":
        allowed = scope.ALL_MACOS_GROUPS
    elif tier == "pr-fast-renderer":
        if not affected["code"] or not all(
            scope.is_fast_renderer_path(path) for path in affected["code"]
        ):
            return False
        allowed = scope.DEFERRED_MACOS_GROUPS
    else:
        return False
    return tiering.get("deferredGroups") == sorted(allowed) and all(
        item.get("executionTier") == ("merge-queue" if item["group"] in allowed else "pr-push")
        for item in plan["items"]
    )


def slim_main_push_permitted(plan, event_name=None):
    tiering = plan.get("tiering") or {}
    if (
        event_name != "push"
        or not tiering.get("enabled")
        or tiering.get("tier") != "main-cache-warm"
        or tiering.get("ref") != "refs/heads/main"
        or plan.get("selectionFallback")
        or plan.get("selectionMode") != "diff"
        or plan.get("fallbackPaths")
        or scope.impact(plan["paths"])["unknown"]
        or not scope.verified_queue(tiering.get("governanceProof"), allow_unknown_bypass=True)
    ):
        return False
    return all(
        item.get("executionTier")
        == ("pr-push" if scope.is_main_cache_warm_item(item) else "verified-by-merge-queue")
        for item in plan["items"]
    )


def validate(plan, reports, groups, ci_run=None, platform=None, *, event_name=None):
    expected = {
        item["id"]: item
        for item in plan["items"]
        if item["group"] in groups and (platform is None or platform in item["platforms"])
    }
    deferred_expected = {
        name: item for name, item in expected.items() if item.get("executionTier") == "merge-queue"
    }
    verified_mq_expected = {
        name: item
        for name, item in expected.items()
        if item.get("executionTier") == "verified-by-merge-queue"
    }
    allow_deferred = tiering_permitted(plan, event_name=event_name)
    allow_slim_main = slim_main_push_permitted(plan, event_name=event_name)
    failures = []
    if deferred_expected and not allow_deferred:
        failures.append(
            "deferred merge-queue checks are forbidden: " + ", ".join(sorted(deferred_expected))
        )
    if verified_mq_expected and not allow_slim_main:
        failures.append(
            "verified-by-merge-queue checks are forbidden: "
            + ", ".join(sorted(verified_mq_expected))
        )
    actual = {}
    attempts = {}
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
            attempts[name] = identity.get("ciAttempt")
            if name not in expected:
                failures.append("unexpected check " + str(name))
                continue
            item = expected[name]
            if report.get("platform") not in item["platforms"]:
                failures.append("wrong platform for " + name)
            if ci_run and report.get("platform") != scope.CI_PLATFORMS[item["group"]]:
                failures.append("wrong CI execution lane for " + name)
            if name in deferred_expected and allow_deferred:
                if result.get("status") != "deferred-to-merge-queue":
                    failures.append(
                        f"deferred check {name} reported unexpected status {result.get('status')!r}"
                    )
                continue
            if name in verified_mq_expected and allow_slim_main:
                if result.get("status") != "verified-by-merge-queue":
                    failures.append(
                        f"verified-by-merge-queue check {name} reported unexpected status {result.get('status')!r}"
                    )
                continue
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
    if ci_run and "smoke" in groups:
        # 局部重跑可继承其他分片，但同一分片的合同和 smoke 必须来自同次执行。
        for batch in scope.macos_partitions(plan):
            if len({attempts[item["id"]] for item in batch if item["id"] in attempts}) > 1:
                failures.append(
                    "macOS consumer mixes attempts: " + ", ".join(item["id"] for item in batch)
                )
    required_for_run = {
        name: item
        for name, item in expected.items()
        if not (
            (name in deferred_expected and allow_deferred)
            or (name in verified_mq_expected and allow_slim_main)
        )
    }
    failures.extend(
        "missing required check " + name for name in sorted(set(required_for_run) - set(actual))
    )
    return failures


def validate_jobs(plan, workflow, needs, *, event_name=None, unified_ci=False):
    failures = []
    allow_deferred = tiering_permitted(plan, event_name=event_name)
    allow_slim_main = slim_main_push_permitted(plan, event_name=event_name)
    linux_only = plan.get("tiering", {}).get("tier") in {
        "local-macos",
        "pr-linux",
        "main-cache-warm",
    }
    job_groups = (
        scope.UNIFIED_GUI_JOB_GROUPS
        if (workflow == "gui" and unified_ci)
        else scope.JOB_GROUPS[workflow]
    )
    for job, groups in job_groups.items():
        if job not in needs:
            failures.append("missing required job " + job)
            continue
        if groups is None:
            needed = True
            deferred = False
            verified_mq = False
        else:
            matching_items = [item for item in plan["items"] if item["group"] in groups]
            active_items = [
                item for item in matching_items if item.get("executionTier", "pr-push") == "pr-push"
            ]
            deferred_items = [
                item for item in matching_items if item.get("executionTier") == "merge-queue"
            ]
            verified_mq_items = [
                item
                for item in matching_items
                if item.get("executionTier") == "verified-by-merge-queue"
            ]
            needed = bool(active_items)
            deferred = bool(deferred_items) and not active_items
            verified_mq = bool(verified_mq_items) and not active_items
        value = needs[job].get("result")
        if deferred and not allow_deferred:
            failures.append(f"job {job}: deferred to merge-queue is forbidden (result={value})")
        elif verified_mq and not allow_slim_main:
            failures.append(f"job {job}: verified-by-merge-queue is forbidden (result={value})")
        elif job in {"container", "container-full"}:
            full = scope.plan_requires_full_container(plan, event_name)
            selected = needed and (job == "container-full") == full
            if not scope.require_result(selected, value):
                failures.append(f"job {job}: {value}; selected={selected}")
        elif linux_only and groups and groups <= scope.ALL_MACOS_GROUPS:
            if needed or value != "skipped":
                failures.append(f"job {job}: {value}; expected skipped and absent from CI plan")
        elif deferred:
            if value != "skipped":
                failures.append(
                    f"job {job}: {value}; expected skipped because deferred to merge-queue"
                )
        elif verified_mq:
            if value != "skipped":
                failures.append(
                    f"job {job}: {value}; expected skipped because verified-by-merge-queue"
                )
        elif value != "success" and (needed or value != "skipped"):
            failures.append(f"job {job}: {value}; applicable={needed}")
    return failures


def write_step_summary(workflow, payload):
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary_path:
        return
    tiering = payload.get("tiering") or {}
    deferred = payload.get("deferredToMergeQueue") or []
    verified_mq = payload.get("verifiedByMergeQueue") or []
    lines = [
        f"## {workflow.upper()} gate summary",
        "",
        f"- **Status**: `{'passed' if payload['passed'] else 'failed'}`",
        f"- **Plan hash**: `{payload['planHash']}`",
        f"- **Tier**: `{tiering.get('tier', 'full-native')}` (`enabled={str(bool(tiering.get('enabled'))).lower()}`)",
        "",
    ]
    if tiering.get("tier") in {
        "local-macos",
        "macos-verify-diagnostic",
        "pr-linux",
        "main-cache-warm",
    } and payload.get("localMacOS"):
        lines.extend(["### macOS pending local pre-release verification (not run in CI)", ""])
        lines.extend(f"- `{name}`" for name in payload["localMacOS"])
        lines.append("Also run strict codesign, desktop soak and NSH on the release candidate.")
    if "governanceProof" in tiering:
        lines.extend(
            [
                f"- **Tier reason**: `{tiering['reason']}`",
                f"- **PR comparison**: `{json.dumps(payload['prComparison'], sort_keys=True)}`",
                f"- **Governance**: `{json.dumps(tiering['governanceProof'], sort_keys=True)}`",
            ]
        )
    lines.extend(["", "### deferredToMergeQueue", ""])
    if deferred:
        surface = "Linux" if tiering.get("tier") == "pr-linux" else "macOS"
        lines.append(f"These {surface} checks remain mandatory on `merge_group`.")
        lines.append("")
        for entry in deferred:
            lines.append(f"- `{entry['id']}` (group `{entry['group']}`) — `{entry['status']}`")
    else:
        lines.append("- None (`[]`)")
    if verified_mq:
        lines.extend(
            [
                "",
                "### verifiedByMergeQueue (cache-warm-only `push(main)`)",
                "",
                "These consumer checks already passed in `merge_group` before landing on `main`; daily `schedule` runs full verification.",
                "",
            ]
        )
        for entry in verified_mq:
            lines.append(f"- `{entry['id']}` (group `{entry['group']}`) — `{entry['status']}`")
    if payload["failures"]:
        lines.extend(["", "### Failures", ""])
        for message in payload["failures"]:
            lines.append(f"- {message}")
    with open(summary_path, "a", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")


FULL_PLAN_DIAGNOSTIC_KEYS = frozenset({"reason", "fallbackReason", "governanceProof"})


def is_full_plan(plan):
    if not isinstance(plan, dict):
        return False
    tiering = plan.get("tiering")
    items = plan.get("items")
    if not isinstance(tiering, dict) or not isinstance(items, list):
        return False
    return (
        tiering.get("enabled") is False
        and tiering.get("tier") in {"local-macos", "full-native"}
        and tiering.get("deferredGroups") == []
        and not tiering.get("deferredItems")
        and all(
            isinstance(item, dict) and item.get("executionTier", "pr-push") == "pr-push"
            for item in items
        )
    )


def reconcile_full_plan_diagnostic(recomputed_plan, embedded_plan):
    """全量计划允许保留规划时的治理诊断快照，前提是除诊断字段外全部义务与身份完全一致。"""
    if not (is_full_plan(recomputed_plan) and is_full_plan(embedded_plan)):
        return None
    recomputed_tiering = recomputed_plan["tiering"]
    embedded_tiering = embedded_plan["tiering"]
    if not isinstance(recomputed_tiering.get("governanceProof"), dict) or not isinstance(
        embedded_tiering.get("governanceProof"), dict
    ):
        return None
    if set(embedded_tiering) != set(recomputed_tiering):
        return None
    if not isinstance(embedded_tiering.get("reason"), str):
        return None
    fallback_reason = embedded_tiering.get("fallbackReason")
    if fallback_reason is not None and not isinstance(fallback_reason, str):
        return None
    recomputed_core_tiering = {
        key: value
        for key, value in recomputed_tiering.items()
        if key not in FULL_PLAN_DIAGNOSTIC_KEYS
    }
    embedded_core_tiering = {
        key: value
        for key, value in embedded_tiering.items()
        if key not in FULL_PLAN_DIAGNOSTIC_KEYS
    }
    if recomputed_core_tiering != embedded_core_tiering:
        return None
    reconciled = {
        **recomputed_plan,
        "tiering": {
            **recomputed_core_tiering,
            **{
                key: embedded_tiering[key]
                for key in FULL_PLAN_DIAGNOSTIC_KEYS
                if key in embedded_tiering
            },
        },
    }
    reconciled["planHash"] = scope.canonical_plan_hash(reconciled)
    if reconciled["planHash"] != embedded_plan.get("planHash"):
        return None
    return reconciled


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--workflow", choices=("gui", "verify", "release"), default=os.environ.get("GATE_KIND")
    )
    parser.add_argument("--base")
    parser.add_argument("--local-macos", action="store_true")
    parser.add_argument("--plan-file", type=Path)
    parser.add_argument("--expected-plan-hash")
    parser.add_argument(
        "--merge-queue-tiering",
        action="store_true",
        help="Use recorded pull_request tiering flag when independently recomputing the plan",
    )
    parser.add_argument(
        "--merge-queue-all-macos",
        action="store_true",
        help="Recheck live main queue rules before accepting deferred native checks",
    )
    parser.add_argument(
        "--merge-queue-linux-tiering",
        action="store_true",
        help="Recheck live main queue rules before accepting deferred Linux PR checks",
    )
    parser.add_argument(
        "--slim-main-push",
        action="store_true",
        help="Recheck live main queue rules before accepting cache-warm-only push(main) mode",
    )
    parser.add_argument(
        "--unified-ci",
        action="store_true",
        help="Validate unified ci.yml GUI gate job layout sharing plan and linux-rust-build",
    )
    parser.add_argument(
        "--macos-verify-only",
        action="store_true",
        help="Keep Verify native macOS checks while omitting GUI macOS groups on Verify workflow_dispatch",
    )
    parser.add_argument("--reports", type=Path, default=ROOT / "target/ci/checks")
    args = parser.parse_args()
    if args.workflow == "release":
        expected = {"SCOPE_RESULT", "WORK_RESULT", "HOMEBREW_RESULT", "AUDIT_RESULT"}
        results = {key: os.environ.get(key) for key in expected}
        needed = os.environ.get("NEEDED")
        passed = (
            needed in ("true", "false")
            and results["SCOPE_RESULT"] == "success"
            and all(
                scope.require_result(needed == "true", results[key])
                for key in ("WORK_RESULT", "HOMEBREW_RESULT", "AUDIT_RESULT")
            )
        )
        print(json.dumps({"needed": needed, "results": results, "passed": passed}))
        return 0 if passed else 1
    if args.workflow not in scope.WORKFLOW_GROUPS:
        raise ValueError("a declared workflow gate is required")
    event_name = os.environ.get("GITHUB_EVENT_NAME") or ""
    extra_failures = []
    if (
        args.merge_queue_tiering or args.merge_queue_all_macos or args.merge_queue_linux_tiering
    ) and event_name != "pull_request":
        extra_failures.append(
            f"merge-queue tiering is forbidden on {event_name or 'non-pull_request'} event"
        )
    if args.slim_main_push and (
        event_name != "push" or os.environ.get("GITHUB_REF") != "refs/heads/main"
    ):
        extra_failures.append(
            f"main cache-warm mode is forbidden on {event_name or 'non-push'} ({os.environ.get('GITHUB_REF') or 'unknown-ref'})"
        )
    if args.macos_verify_only and event_name != "workflow_dispatch":
        extra_failures.append(
            f"macos-verify-only mode is forbidden on {event_name or 'non-workflow_dispatch'} event"
        )
    plan = scope.repository_plan(
        ROOT,
        args.base,
        local_macos=args.local_macos,
        merge_queue_tiering=args.merge_queue_tiering,
        merge_queue_all_macos=args.merge_queue_all_macos,
        merge_queue_linux_tiering=args.merge_queue_linux_tiering,
        slim_main_push=args.slim_main_push,
        macos_verify_only=args.macos_verify_only,
    )
    if args.merge_queue_all_macos and plan["tiering"]["tier"] != "pr-all-macos":
        extra_failures.append("all-macOS deferral lost its eligibility or live queue proof")
    if args.merge_queue_linux_tiering and plan["tiering"]["tier"] != "pr-linux":
        extra_failures.append("Linux PR tiering lost its eligibility or live queue proof")
    if args.slim_main_push and plan["tiering"]["tier"] != "main-cache-warm":
        extra_failures.append("main cache-warm mode lost its eligibility or live queue proof")
    if args.merge_queue_tiering and not plan["tiering"]["enabled"]:
        extra_failures.append("renderer deferral lost its eligibility or live queue proof")
    reduced_requested = bool(
        args.merge_queue_tiering
        or args.merge_queue_all_macos
        or args.merge_queue_linux_tiering
        or args.slim_main_push
    )
    failures = list(extra_failures)
    if args.plan_file or args.expected_plan_hash:
        recomputed = scope.canonical_plan_hash(plan)
        if plan["planHash"] != recomputed:
            failures.append(
                f"recomputed planHash ({plan['planHash']}) differs from canonical hash ({recomputed})"
            )
        if args.plan_file:
            try:
                embedded_plan = json.loads(args.plan_file.read_text())
            except (OSError, json.JSONDecodeError) as error:
                failures.append(f"failed to read plan file {args.plan_file}: {error}")
            else:
                embedded_hash = embedded_plan.get("planHash")
                embedded_canonical = scope.canonical_plan_hash(embedded_plan)
                if embedded_hash != embedded_canonical:
                    failures.append(
                        f"embedded planHash ({embedded_hash}) differs from canonical hash ({embedded_canonical})"
                    )
                elif embedded_hash != recomputed:
                    reconciled = (
                        None
                        if reduced_requested
                        else reconcile_full_plan_diagnostic(plan, embedded_plan)
                    )
                    if reconciled is not None:
                        plan = reconciled
                        recomputed = plan["planHash"]
                    else:
                        failures.append(
                            f"embedded planHash ({embedded_hash}) differs from recomputed planHash ({recomputed})"
                        )
        if args.expected_plan_hash and recomputed != args.expected_plan_hash:
            failures.append(
                f"recomputed planHash ({plan['planHash']}) differs from expected plan_hash ({args.expected_plan_hash})"
            )
    identity = evidence.current_identity(plan)
    ci_run = (identity["ciRunId"], identity["ciAttempt"])
    reports, report_failures = load_reports(args.reports, ci_run)
    failures += report_failures
    gate_event_name = event_name if event_name else None
    failures += validate(
        plan,
        reports,
        scope.WORKFLOW_GROUPS[args.workflow],
        ci_run,
        event_name=gate_event_name,
    )
    failures += validate_jobs(
        plan,
        args.workflow,
        json.loads(os.environ.get("NEEDS_JSON", "{}")),
        event_name=gate_event_name,
        unified_ci=args.unified_ci,
    )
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
    deferred_items = evidence.deferred_items(plan, scope.WORKFLOW_GROUPS[args.workflow])
    verified_mq_items = evidence.verified_by_merge_queue_items(
        plan, scope.WORKFLOW_GROUPS[args.workflow]
    )
    payload = {
        "planHash": plan["planHash"],
        "tiering": plan.get("tiering")
        or {"enabled": False, "tier": "full-native", "deferredGroups": []},
        "prComparison": plan["source"].get("prComparison"),
        "deferredToMergeQueue": deferred_items,
        "verifiedByMergeQueue": verified_mq_items,
        "localMacOS": plan.get("localMacOS", []),
        "failures": failures,
        "passed": not failures,
        "journeys": journeys,
    }
    write_step_summary(args.workflow, payload)
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 1 if failures else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, KeyError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
