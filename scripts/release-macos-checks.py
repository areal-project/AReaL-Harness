"""Run the full macOS portion of the shared plan on a clean release candidate."""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import platform
import sys
import tempfile
import uuid

ROOT = Path(__file__).resolve().parents[1]


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / f"scripts/{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


preflight = load("ci-preflight")
gate = load("ci-gate")
scope = preflight.scope


def candidate_plan(root, sha):
    if os.environ.get("GITHUB_EVENT_NAME") or os.environ.get("GITHUB_EVENT_PATH"):
        raise ValueError("local checkout required, refusing inherited CI selection")
    if not preflight.clean_checkout(root, sha):
        raise ValueError("expected a clean checkout of the exact candidate SHA")
    plan = scope.repository_plan(root)
    if plan["source"]["sourceRevision"] != sha or plan["selectionMode"] != "conservative-full":
        raise ValueError("expected the full candidate plan")
    attempt = uuid.uuid4().hex
    plan["output"] = f"target/ci/release-macos/{sha}/{attempt}"
    native = [i for i in plan["items"] if i["group"] in scope.ALL_MACOS_GROUPS]
    items = preflight.with_dependencies(plan, native)
    required = {
        "native-core-build",
        "native-backend",
        "native-transport",
        "native-macos-smoke",
        "gui-core-build",
        "macos-process",
        "native-contract:test:macos-dmg",
        "native-contract:test:macos-signing",
        "portable:desktop",
        "portable:renderer",
    }
    if not required <= {i["id"] for i in items} or not any(i["group"] == "smoke" for i in items):
        raise ValueError("incomplete macOS plan")
    if any("darwin" not in i["platforms"] for i in items):
        raise ValueError("macOS plan contains unsupported checks")

    def extra(name, command, dependencies=()):
        return {
            "id": name,
            "group": "release-macos",
            "platforms": ["darwin"],
            "command": command,
            "dependsOn": list(dependencies),
            "requires": [],
        }

    # 与 Verify 顺序一致，严格验签必须发生在 GUI 构建替换原生二进制之前。
    items.insert(
        next(n for n, i in enumerate(items) if i["id"] == "gui-core-build"),
        extra(
            "strict-codesign",
            [
                "bash",
                "-ec",
                'for bin in areal areal-runtime areal-runtime-fs areal-runtime-reaper shells/bash shells/sh; do /usr/bin/codesign --verify --strict "target/debug/$bin"; done',
            ],
            ("native-core-build",),
        ),
    )
    # 跨平台 Host 合同在 Linux 验证拒绝暂存，只有 Darwin 真正启动缓存中的 Host。
    if any(
        item["group"] == "linux-core-contracts"
        and "test:host-matrix" in item["expectedTests"]["linux"]
        for item in plan["items"]
    ):
        items.append(
            {
                **extra(
                    "staged-host",
                    ["pnpm", "--dir", "clients/gui", "run", "test:host-matrix"],
                    ("gui-core-build", "portable:desktop"),
                ),
                "group": "gui-native-checks",
                "requires": ["native-runtime", "node-24.22.1"],
            }
        )
    items.append(
        extra(
            "desktop-soak",
            [
                "node",
                ".agents/skills/verify-areal-harness/scripts/patrol-runner.mjs",
                "--suites",
                "soak",
                "--soak-mode",
                "desktop",
                "--soak-cycles",
                "6",
                "--soak-bg-dwell-ms",
                "2200",
                "--core-bin",
                "{root}/target/debug/areal",
                "--name",
                "release-" + attempt[:12],
                "--out",
                "{root}/" + plan["output"] + "/patrol",
                "--strict",
            ],
            ("gui-core-build", "portable:renderer", "portable:desktop"),
        )
    )
    items.append(extra("nsh", ["bash", "scripts/check-nsh-macos.sh", "--local"]))
    plan["items"] = items
    plan["planHash"] = scope.canonical_plan_hash(plan)
    return plan


def failures(plan, report):
    return gate.validate(plan, [report], {item["group"] for item in plan["items"]})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--plan", action="store_true")
    args = parser.parse_args()
    plan = candidate_plan(ROOT, args.sha)
    if args.plan:
        print(json.dumps(plan, ensure_ascii=False))
        return 0
    if sys.platform != "darwin" or platform.machine() != "arm64":
        raise ValueError("requires an arm64 Mac")
    output = ROOT / plan["output"]
    output.mkdir(parents=True)
    print(output, flush=True)
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="arm-") as tmp:
        for key in list(os.environ):
            if key.startswith(("AREAL_", "GITHUB_")) or key in (
                "CARGO_TARGET_DIR",
                "CARGO_TEST_ARGS",
            ):
                del os.environ[key]
        os.environ.update(
            TMPDIR=tmp,
            NO_PROXY="127.0.0.1,localhost",
            AREAL_CORE_HOME=tmp + "/c",
            AREAL_CORE_USER_HOME=tmp + "/u",
            AREAL_GUI_USER_DATA=tmp + "/g",
            AREAL_HARNESS_SERVICE_HOME=tmp + "/s",
            AREAL_HARNESS_HOME=tmp + "/h",
            AREAL_UNIFIED_EVIDENCE_DIR=str(output / "unified"),
            AREAL_TEST_EVIDENCE=str(output / "local-service.json"),
        )
        report = preflight.run_plan(
            plan,
            ROOT,
            plan["items"],
            output,
            input_probe=preflight.make_clean_checkout_probe(ROOT, plan),
        )
    errors = failures(plan, report)
    if not preflight.clean_checkout(ROOT, args.sha):
        errors.append("candidate checkout changed")
    verdict = {"identity": report["identity"], "passed": not errors, "failures": errors}
    preflight.write_report(output / "verdict.json", verdict)
    print(json.dumps(verdict))
    return int(bool(errors))


if __name__ == "__main__":
    raise SystemExit(main())
