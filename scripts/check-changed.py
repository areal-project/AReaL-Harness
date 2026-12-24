"""从本地与 CI 共用的计划运行快检；完整验收由 preflight 执行。"""

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]


def load(name):
    spec = importlib.util.spec_from_file_location(
        name.replace("-", "_"), Path(__file__).with_name(name + ".py")
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ci_scope = load("ci-scope")
rust_lexer = load("check-fault-isolation-gates")
preflight = load("ci-preflight")
changed_paths = ci_scope.changed_paths
input_key = ci_scope.input_key


def unfinished_checks(report, path, plan, platform):
    # 未选择项不是欠账；只恢复本机中断尝试实际选中的检查，不复用旧通过证据。
    if report.get("status") not in {"running", "cancelled"} or report["platform"] != platform:
        return []
    selected = report.get("selectedRequired")
    if selected is None:
        saved_path = path.with_name("plan.json")
        if not saved_path.is_file():
            return []
        saved = json.loads(saved_path.read_text())
        identity = report["identity"]
        if saved["planHash"] != identity.get("planHash") or any(
            identity.get(key) != value for key, value in saved["source"].items()
        ):
            raise ValueError(f"Interrupted report plan identity differs: {path}")
        selected = {item["id"] for item in saved["items"]} - set(report["pendingRequired"])
    completed = {result["id"] for result in report["results"]}
    remote = set(report.get("remoteRequired", []))
    local = {item["id"] for item in plan["items"] if platform in item["platforms"]}
    return sorted(set(selected) & local - completed - remote)


def failure_checks(plan, root, extra_reports=(), platform=None):
    platform = platform or sys.platform
    # 历史报告只提供重验线索；旧命令和通过结果都不参与本轮执行。
    paths = {
        path
        for directory in ("preflight", "changed", "failures")
        for path in (root / "target/ci" / directory).glob("*/report.json")
    } | set(extra_reports)
    latest = {}
    source = plan["source"]
    revisions = (
        ci_scope.git(
            root, "rev-list", "--topo-order", source["headRevision"], "^" + source["baseRevision"]
        )
        .decode()
        .splitlines()
    )
    ancestors = {
        revision: -index for index, revision in enumerate(revisions or [source["headRevision"]])
    }
    for path in sorted(paths):
        report = json.loads(path.read_text())
        if report.get("kind") != "verification-report":
            raise ValueError(f"Not a verification report: {path}")
        revision = report["identity"]["headRevision"]
        if revision not in ancestors:
            if path in extra_reports:
                raise ValueError(f"Failure report is outside the current branch: {path}")
            continue
        results = report["results"] + [
            {"id": name, "status": "pending"}
            for name in unfinished_checks(report, path, plan, platform)
        ]
        for result in results:
            key = (result["id"], report["platform"])
            timestamp = (
                result.get("completedAt") or report.get("completedAt") or report["startedAt"]
            )
            status = "invalidated" if report.get("status") == "invalidated" else result["status"]
            # 祖先提交晚结束的检查不能清除后续提交已经发现的失败。
            order = (ancestors[revision], timestamp)
            if key not in latest or order > latest[key][0]:
                latest[key] = (order, status, str(path))
    required = {item["id"] for item in plan["items"]}
    failures = {}
    for (name, _), (_, status, path) in sorted(latest.items()):
        if name in required and status != "passed":
            failures.setdefault(name, []).append(path)
    return failures


PUSH_CRATES = {
    "core/engine": "areal-engine",
    "core/host": "areal-host",
    "core/local-service": "areal-local-service",
    "clients/cli": "areal-cli",
    "clients/tui": "areal-tui",
}


def rust_code(source):
    # 按完整源码跳过注释，保留字符串、原始字符串和字符中的 // 与 /*。
    advance = rust_lexer._advance_rust_non_code
    parts = []
    i = 0
    while i < len(source):
        end = advance(source, i)
        if end is None:
            if not source[i].isspace():
                parts.append(source[i])
            elif parts and parts[-1] != " ":
                parts.append(" ")
            i += 1
        else:
            token = source[i:end]
            if not token.startswith("/"):
                parts.append(token)
            elif parts and parts[-1] != " ":
                parts.append(" ")
            i = end
    return "".join(parts).strip()


def rust_input_changed(root, base, path):
    if not path.endswith(".rs") or not (root / path).is_file():
        return True
    try:
        previous = ci_scope.git(root, "show", f"{base}:{path}").decode()
    except subprocess.CalledProcessError:
        return True
    return rust_code(previous) != rust_code((root / path).read_text())


def add_push_tests(root, plan):
    paths = [
        path
        for path in plan["paths"]
        if path.startswith(tuple(directory + "/" for directory in PUSH_CRATES))
        and (path.endswith(".rs") or path.endswith("/Cargo.toml"))
        and rust_input_changed(root, plan["source"]["baseRevision"], path)
    ]
    if not paths:
        return
    # 仅本地 push 追加独立检查，保持 CI 分片及其执行证据不变。
    affected = ci_scope.rust_reverse_dependencies(root, paths)
    packages = set(PUSH_CRATES.values())
    if affected is not None:
        packages &= affected
    nextest = shutil.which("cargo-nextest")
    # CLI 的 Host 从同一 target 的 areal 旁加载运行时。只有依赖成功才可开始该套件。
    runtime = "push-build:cli-runtime"
    if "areal-cli" in packages:
        build = [
            "cargo",
            "build",
            "--locked",
            "-p",
            "areal-runtime",
            "--bin",
            "areal-runtime",
            "-p",
            "areal-runtime-fs",
            "--bin",
            "areal-runtime-fs",
        ]
        if sys.platform == "linux":
            build.extend(["-p", "areal-runtime-exec-native", "--bin", "areal-runtime-reaper"])
        plan["items"].append(
            {
                "id": runtime,
                "command": build,
                "phase": "push",
                "group": "local",
                "dependsOn": [],
                "requires": [],
                "platforms": ["darwin", "linux"],
                "reasons": paths,
            }
        )
    # --phase push 固定 --test-threads=2，避免 pre-push 受本机环境变量影响而无界并发。
    for package in sorted(packages):
        command = (
            ["cargo", "nextest", "run", "--locked", "-p", package, "--test-threads=2"]
            if nextest
            else ["cargo", "test", "--locked", "-p", package, "--", "--test-threads=2"]
        )
        plan["items"].append(
            {
                "id": f"push-test:{package}",
                "command": command,
                "phase": "push",
                "group": "local",
                "dependsOn": [runtime] if package == "areal-cli" else [],
                "requires": [],
                "platforms": ["darwin", "linux"],
                "reasons": paths,
            }
        )
    plan["planHash"] = ci_scope.canonical_plan_hash(plan)


def select_checks(plan, phase, failures):
    push_checks = {
        "desktop-ipc-freeze",
        "host-protocol",
        "format",
        "workflow",
        "docs",
        "schema",
        "gui-health",
        "workbench-core-boundary",
        "manifest",
        "gui-manifest-fast",
        "architecture-boundary",
        "journey-registry",
        "gate-delta",
        "gui-check",
        "gui-types",
        "rust-lint",
    }
    names = {
        item["id"]
        for item in plan["items"]
        if phase == "full"
        or (phase == "commit" and item["phase"] == "commit")
        or (phase == "push" and (item["id"] in push_checks or item["id"].startswith("push-test:")))
    }
    if phase != "push":
        names.update(failures)
    while True:
        expanded = names | {
            dependency
            for item in plan["items"]
            if item["id"] in names
            for dependency in item["dependsOn"]
        }
        if expanded == names:
            return [item for item in plan["items"] if item["id"] in names]
        names = expanded


class ShadowReceipts:
    """同次计划只读取一次工作树。预测永不参与选检或通过判定。"""

    def __init__(self, root, plan, selected):
        self.root = root
        self.directory = root / "target/ci/shadow-receipts"
        self.head = plan["source"]["headRevision"]
        self.base = plan.get("comparisonBase", plan["source"]["baseRevision"])
        self.summary = dict(
            mode="shadow", evaluated=0, wouldSkipCount=0, falseSkipCount=0, potentialSavedMs=0
        )
        self.inputs = {}
        self.packages = {}
        if any(item["id"].startswith("push-test:") for item in selected):
            try:
                self.packages = ci_scope.cargo_local_inputs(root)
            except (OSError, ValueError, KeyError, subprocess.CalledProcessError):
                # 无法解析局部闭包时保守地纳入整个工作树。
                pass
        names = ci_scope.git(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z")
        for raw in sorted(set(names.split(b"\0")) - {b""}):
            name = os.fsdecode(raw)
            path = root / name
            if path.is_symlink():
                content = hashlib.sha256(os.fsencode(os.readlink(path))).hexdigest()
            elif path.is_file():
                content = preflight.digest(path)
            else:
                content = "missing"
            self.inputs[name] = raw + b"\0" + content.encode() + b"\0"
        self.digests = {}

    def input_digest(self, item):
        name = item["id"]
        package = name.removeprefix("push-test:") if name.startswith("push-test:") else None
        owner = (
            package
            if package in self.packages
            else "gui"
            if item["group"].startswith("gui-")
            else "all"
        )
        if owner not in self.digests:
            digest = hashlib.sha256()
            if owner in self.packages:
                dependencies = set(self.packages[owner])
                if owner == "areal-cli":
                    for sibling in (
                        "areal-runtime",
                        "areal-runtime-fs",
                        "areal-runtime-exec-native",
                    ):
                        dependencies.update(self.packages.get(sibling, ()))
                unrelated = tuple(set().union(*self.packages.values()) - dependencies)
            for path, entry in self.inputs.items():
                if owner in self.packages and path.startswith(unrelated):
                    continue
                if owner == "gui" and not (
                    ci_scope.impact([path])["health"]
                    or path.startswith(("clients/gui/", "design/", "scripts/"))
                ):
                    continue
                digest.update(entry)
            self.digests[owner] = digest.hexdigest()
        key = [name, item["command"], self.digests[owner], sys.platform, item.get("expectedTests")]
        if item.get("requiresComparisonBase"):
            key.append(self.base)
        return hashlib.sha256(json.dumps(key, sort_keys=True).encode()).hexdigest()

    def predict(self, item):
        digest = self.input_digest(item)
        path = self.directory / (re.sub(r"[^a-zA-Z0-9_.-]", "_", item["id"]) + ".json")
        try:
            prior = json.loads(path.read_text())
        except (OSError, ValueError):
            prior = None
        hit = (
            isinstance(prior, dict)
            and prior.get("status") == "passed"
            and prior.get("inputDigest") == digest
        )
        return path, digest, hit

    def record(self, prediction, result):
        path, digest, hit = prediction
        passed = result["status"] == "passed"
        saved = result["elapsedMs"] if hit and passed else 0
        result["shadowReceipt"] = dict(
            mode="shadow",
            inputDigest=digest,
            wouldSkip=hit,
            actualStatus=result["status"],
            falseSkip=hit and not passed,
            potentialSavedMs=saved,
        )
        self.summary["evaluated"] += 1
        self.summary["wouldSkipCount"] += int(hit)
        self.summary["falseSkipCount"] += int(hit and not passed)
        self.summary["potentialSavedMs"] += saved
        if any(os.getenv(key, "").lower() == "true" for key in ("CI", "GITHUB_ACTIONS")):
            return
        receipt = dict(
            inputDigest=digest,
            status=result["status"],
            headSha=self.head,
            recordedAt=result["completedAt"],
            elapsedMs=result["elapsedMs"],
        )
        try:
            self.directory.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=self.directory) as stage:
                pending = Path(stage) / path.name
                pending.write_text(json.dumps(receipt) + "\n")
                pending.replace(path)
        except OSError as error:
            print(f"Shadow receipt unavailable: {error}", file=sys.stderr)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True)
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--phase", choices=("push", "commit", "full"), default="commit")
    parser.add_argument("--failure-report", type=Path, action="append", default=[])
    args = parser.parse_args(argv)
    plan = ci_scope.repository_plan(ROOT, args.base)
    if args.phase == "push":
        add_push_tests(ROOT, plan)
    failures = failure_checks(plan, ROOT, args.failure_report)
    selected = select_checks(plan, args.phase, failures)
    if args.phase == "push":
        # 冻结检查没有前置依赖，先于 GUI 构建给出结果。
        selected.sort(key=lambda item: item["id"] != "desktop-ipc-freeze")
    print(
        json.dumps(
            {
                "plan": plan,
                "selected": [item["id"] for item in selected],
                "pendingFull": [item["id"] for item in plan["items"] if item not in selected],
                "failureChecks": failures,
            },
            ensure_ascii=False,
        ),
        flush=True,
    )
    if args.plan:
        return 0
    output = ROOT / "target/ci/changed" / str(time.time_ns())
    try:
        shadow = ShadowReceipts(ROOT, plan, selected)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"Shadow inputs unavailable: {error}", file=sys.stderr)
        shadow = None
    report = preflight.run_plan(plan, ROOT, selected, output, shadow=shadow)
    print(
        json.dumps(
            {
                "report": str(output / "report.json"),
                "status": report["status"],
                "scope": args.phase,
                "overallStatus": report["overallStatus"],
            }
        ),
        flush=True,
    )
    return 0 if report["status"] in {"passed", "not-applicable"} else 1


if __name__ == "__main__":
    try:
        preflight.bootstrap_local_runtime(ROOT)
        raise SystemExit(main())
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
