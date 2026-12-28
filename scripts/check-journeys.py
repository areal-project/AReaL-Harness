"""Validate the user journey registry and map changed paths to journeys."""

import argparse
import fnmatch
import importlib.util
import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "clients/gui/scripts/journey-manifest.json"


def load_manifest(path=MANIFEST):
    value = json.loads(path.read_text())
    if value.get("schemaVersion") != 1 or not isinstance(value.get("journeys"), list):
        raise ValueError("journey manifest must use schemaVersion 1 and contain journeys")
    seen = set()
    boundaries = {}
    for boundary in value.get("boundaries", []):
        name = boundary.get("id")
        if not name or name in boundaries or not boundary.get("paths"):
            raise ValueError("shared boundary must have a unique id and paths")
        boundaries[name] = boundary
    for journey in value["journeys"]:
        required = ("id", "title", "surfaces", "paths", "authorities", "terminalFacts", "checks")
        missing = [key for key in required if not journey.get(key)]
        if missing:
            raise ValueError(f"journey {journey.get('id')} missing {', '.join(missing)}")
        if journey["id"] in seen:
            raise ValueError(f"duplicate journey: {journey['id']}")
        seen.add(journey["id"])
        for key in ("checks", "boundaries", "terminalFacts", "recipes"):
            entries = journey.get(key, [])
            if (
                not isinstance(entries, list)
                or any(not isinstance(entry, str) or not entry for entry in entries)
                or len(entries) != len(set(entries))
            ):
                raise ValueError(f"journey {journey['id']} has invalid or duplicate {key}")
        if "evidenceCheck" in journey and journey["evidenceCheck"] not in journey["checks"]:
            raise ValueError(f"journey {journey['id']} evidence check must be a required check")
        if set(journey.get("boundaries", [])) - boundaries.keys():
            raise ValueError(f"journey {journey['id']} references an unknown boundary")
    return value


def _recipe_file(recipe_ref):
    return recipe_ref.split("#", 1)[0]


def _heading_anchors(text):
    anchors = set()
    for line in text.splitlines():
        match = re.match(r"^#{1,6}\s+(.+?)\s*$", line)
        if not match:
            continue
        heading = match.group(1).strip().lower()
        slug = re.sub(r"[^\w\s-]", "", heading)
        slug = re.sub(r"\s+", "-", slug).strip("-")
        if slug:
            anchors.add(slug)
    return anchors


def affected(paths, manifest=None):
    journeys = load_manifest() if manifest is None else manifest
    boundaries = {item["id"]: item["paths"] for item in journeys.get("boundaries", [])}
    return [
        journey["id"]
        for journey in journeys["journeys"]
        if any(
            fnmatch.fnmatchcase(path, pattern)
            for path in paths
            for pattern in journey["paths"]
            + [_recipe_file(ref) for ref in journey.get("recipes", [])]
            + [pattern for name in journey.get("boundaries", []) for pattern in boundaries[name]]
        )
    ]


def validate_recipes(manifest, root=ROOT, tracked_paths=None):
    """确保旅程引用的操作配方文件受控存在，且每个子能力或标题锚点真实可定位。"""
    tracked = set(tracked_paths) if tracked_paths is not None else None
    missing = []
    cache = {}
    for journey in manifest["journeys"]:
        for ref in journey.get("recipes", []):
            rel_path, _, anchor = ref.partition("#")
            full_path = Path(root) / rel_path
            if tracked is not None and rel_path not in tracked:
                missing.append(f"{journey['id']}:untracked:{rel_path}")
                continue
            if not full_path.is_file():
                missing.append(f"{journey['id']}:missing:{rel_path}")
                continue
            if anchor:
                if rel_path not in cache:
                    text = full_path.read_text(encoding="utf-8")
                    cache[rel_path] = (text, _heading_anchors(text))
                text, headings = cache[rel_path]
                if f"`{anchor}`" not in text and anchor.lower() not in headings:
                    missing.append(f"{journey['id']}:anchor:{ref}")
    if missing:
        raise ValueError(f"journey manifest has invalid recipes: {', '.join(missing)}")


def coverage_view(manifest, test_manifest):
    """按 旅程 × 入口 × 产物 维度动态计算当前可执行覆盖与显式缺口，不另建注册表。"""
    tests_by_script = {entry["script"]: entry for entry in test_manifest}
    rows = []
    for journey in manifest["journeys"]:
        check_details = []
        actual_surfaces = set()
        artifact_kinds = set()
        for check_id in journey["checks"]:
            script = check_id.removeprefix("smoke:")
            meta = tests_by_script.get(script, {})
            reqs = meta.get("requires", [])
            platforms = meta.get("platforms", [])
            if "browser" in reqs or "chrome" in reqs:
                actual_surfaces.add("web")
            if "electron" in reqs:
                actual_surfaces.add("desktop")
            if "signed-gui-package" in reqs:
                artifact_kinds.add("packaged-app")
            else:
                artifact_kinds.add("source-build")
            check_details.append(
                {
                    "id": check_id,
                    "requires": reqs,
                    "platforms": platforms,
                    "linuxWebCoreEligible": (
                        "linux" in platforms
                        and "core-binary" in reqs
                        and "electron" not in reqs
                        and ("browser" in reqs or "chrome" in reqs)
                    ),
                }
            )
        declared_surfaces = list(journey["surfaces"])
        unverified_surfaces = [s for s in declared_surfaces if s not in actual_surfaces]
        rows.append(
            {
                "id": journey["id"],
                "title": journey["title"],
                "declaredSurfaces": declared_surfaces,
                "executableSurfaces": sorted(actual_surfaces),
                "unverifiedSurfaces": unverified_surfaces,
                "artifacts": {
                    "sourceBuild": "covered-by-checks"
                    if "source-build" in artifact_kinds
                    else "unverified",
                    "packagedApp": "covered-by-checks"
                    if "packaged-app" in artifact_kinds
                    else "unverified",
                },
                "recipes": journey.get("recipes", []),
                "terminalFactsCount": len(journey["terminalFacts"]),
                "checks": check_details,
            }
        )
    return {"schemaVersion": 1, "journeys": rows}


def validate_path_patterns(manifest, tracked_paths):
    """确保清单与共享边界中的每条路径模式都能命中至少一个受控文件，防止重构后静默漏选。"""
    unmatched = []
    for kind, entries in (
        ("journey", manifest["journeys"]),
        ("boundary", manifest.get("boundaries", [])),
    ):
        for entry in entries:
            for pattern in entry["paths"]:
                if not any(fnmatch.fnmatchcase(path, pattern) for path in tracked_paths):
                    unmatched.append(f"{kind}:{entry['id']}:{pattern}")
    if unmatched:
        raise ValueError(f"journey manifest has unmatched path patterns: {', '.join(unmatched)}")


# 未进入现有业务旅程的独立功能只按文件豁免，拆分后必须重新判断归属。
NON_JOURNEY_HOST_FILES = {
    "analytics.rs",
    "bots.rs",
    "bots/client.rs",
    "bots/store.rs",
    "bots/stream.rs",
    "builtin_skills.rs",
    "cloud.rs",
    "cloud_sessions.rs",
    "diagnostics.rs",
    "fault_events.rs",
    "feedback.rs",
    "feedback_context.rs",
    "frontend_notices.rs",
    "plugins.rs",
    "trajectory.rs",
}


def validate_service_coverage(manifest, tracked_paths):
    """反向核对受控服务源码，孤立边界不能代替实际旅程。"""
    tracked = set(tracked_paths)
    exempt = {f"core/host/src/{name}" for name in NON_JOURNEY_HOST_FILES}
    untracked = exempt - tracked
    if untracked:
        raise ValueError(f"untracked Host exemptions: {', '.join(sorted(untracked))}")
    covered = sorted(path for path in exempt if affected([path], manifest))
    if covered:
        raise ValueError(f"Host exemptions already covered by journeys: {', '.join(covered)}")

    missing = []
    for path in tracked - exempt:
        if not path.startswith(("core/host/src/", "core/local-service/src/")) or not path.endswith(
            ".rs"
        ):
            continue
        if path.endswith(("/tests.rs", "_tests.rs")) or "/tests/" in path:
            continue
        if not affected([path], manifest):
            missing.append(path)
    if missing:
        raise ValueError(f"service modules without a journey: {', '.join(sorted(missing))}")


def validate_checks(manifest, items, journey_ids=None):
    planned = {item["id"] for item in items}
    for journey in manifest["journeys"]:
        if journey_ids is not None and journey["id"] not in journey_ids:
            continue
        missing = set(journey["checks"]) - planned
        if missing:
            raise ValueError(f"journey {journey['id']} has unplanned checks: {sorted(missing)}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--coverage", action="store_true", help="输出按 旅程 × 入口 × 产物 计算的覆盖与缺口视图"
    )
    parser.add_argument("paths", nargs="*")
    args = parser.parse_args(argv)
    manifest = load_manifest()
    tracked = subprocess.check_output(["git", "ls-files"], cwd=ROOT, text=True).splitlines()
    validate_path_patterns(manifest, tracked)
    validate_service_coverage(manifest, tracked)
    validate_recipes(manifest, ROOT, tracked)
    # 使用真实计划检查 ID，避免登记了测试却没有任何执行入口。
    spec = importlib.util.spec_from_file_location("journey_scope", ROOT / "scripts/ci-scope.py")
    scope = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(scope)
    tests = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
    paths = [path for journey in manifest["journeys"] for path in journey["paths"]]
    plan = scope.build_plan(paths, {"baseRevision": "HEAD"}, tests)
    validate_checks(manifest, plan["items"])
    if args.coverage:
        print(json.dumps(coverage_view(manifest, tests), ensure_ascii=False, indent=2))
        return 0
    result = {
        "status": "passed",
        "journeys": affected(args.paths, manifest)
        if args.paths
        else [j["id"] for j in manifest["journeys"]],
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
