"""从本地与 CI 共用的计划运行快检；完整验收由 preflight 执行。"""

import argparse
from fnmatch import fnmatchcase
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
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
schemas = load("desktop-schemas")
rust_lexer = load("check-fault-isolation-gates")
preflight = load("ci-preflight")
is_source_input_path = load("package").is_source_input_path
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


def integration_test_crates(root, plan):
    paths = plan.get("safetyPaths", plan["paths"])
    if plan.get("selectionMode", "diff") != "diff" or not paths:
        return set()
    roots = set()
    for path in paths:
        directory, sep, relative = path.partition("/tests/")
        if not sep or not relative or ".." in Path(path).parts or Path(path).name in CARGO_FILES:
            return set()
        roots.add(Path(directory))
    # 只承认可移植工作区成员自己的 tests/，共享夹具和无法确认归属的路径保持原选检。
    try:
        owners, _ = ci_scope.rust_workspace_graph(root)
        packages = {owners[directory] for directory in roots}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return set()
    portable = {name for shard in ci_scope.RUST_TEST_SHARDS for name in shard["packages"]}
    return packages if packages <= portable else set()


COMPOSER_SURFACE = "packages/harness-ui/src/conversation/composer-surface/"
PUSH_SMOKES = {
    "test:queue": (
        "renderer/src/Composer.tsx",
        "renderer/src/ConversationComposer.tsx",
        "renderer/src/ComposerQueue*",
        "renderer/src/ComposerTurn*",
        "renderer/src/ComposerSubmission.ts",
        "renderer/src/Queue.tsx",
        "renderer/src/pendingMessage.ts",
        "renderer/src/composerPending.ts",
        "renderer/src/composer/*",
        "renderer/src/useComposer*",
        "renderer/src/*/useComposer*",
        COMPOSER_SURFACE + "queue.css",
        "scripts/queue-smoke.mjs",
    ),
    "test:model-selection-core": (
        "renderer/src/ComposerModelMenu.tsx",
        "renderer/src/ConversationComposer.tsx",
        "renderer/src/useComposerConfiguration.ts",
        "renderer/src/lib/draftModelSelection.ts",
        "renderer/src/draft-composer/useDraftEditor.ts",
        "packages/workbench/client/model-selection.*",
        COMPOSER_SURFACE + "model-menu.css",
        COMPOSER_SURFACE + "models.css",
        "scripts/model-selection-smoke.mjs",
    ),
}


def add_push_smokes(plan):
    # 远端 Web 冒烟绑定 Linux 构建。本地复用其命令、浏览器与运行时要求，另建当前平台的依赖链。
    items = {item["id"]: item for item in plan["items"]}
    if "gui-check" not in items:
        return
    build = "push-build:core"
    for script, patterns in PUSH_SMOKES.items():
        paths = [
            path
            for path in plan["paths"]
            if any(fnmatchcase(path, "clients/gui/" + pattern) for pattern in patterns)
        ]
        if not paths:
            continue
        if build not in items:
            items[build] = dict(
                id=build,
                command=["make", "build"],
                phase="push",
                group="local",
                dependsOn=[],
                requires=["python3"],
                platforms=["darwin", "linux"],
                reasons=paths,
            )
            plan["items"].append(items[build])
        smoke = items["smoke:" + script]
        plan["items"].append(
            dict(
                smoke,
                id="push-smoke:" + script,
                phase="push",
                group="smoke",
                platforms=["darwin", "linux"],
                reasons=paths,
                dependsOn=[
                    build if dep == "gui-linux-core-build" else dep for dep in smoke["dependsOn"]
                ],
            )
        )


def add_push_tests(root, plan):
    local = integration_test_crates(root, plan)
    if local:
        plan["pushTestCrates"] = sorted(local)
        add_rust_tests(plan, local, plan["paths"])
    else:
        add_downstream_tests(root, plan)
        add_push_smokes(plan)
    plan["planHash"] = ci_scope.canonical_plan_hash(plan)


def add_downstream_tests(root, plan):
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
    add_rust_tests(plan, packages, paths)


def add_rust_tests(plan, packages, paths):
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
        "gui-design-contracts",
        "rust-lint",
    }
    if plan.get("pushTestCrates"):
        push_checks -= GUI_CHECKS | {"host-protocol", "schema"}
    names = {
        item["id"]
        for item in plan["items"]
        if phase == "full"
        or (phase == "commit" and item["phase"] == "commit")
        or (
            phase == "push"
            and (item["id"] in push_checks or item["id"].startswith(("push-test:", "push-smoke:")))
        )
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


GUI_CHECKS = {
    "gui-check",
    "gui-types",
    "gui-health",
    "gui-manifest-fast",
    "manifest",
    "portable:ui",
    "portable:desktop",
    "gui-design-contracts",
    "desktop-ipc-freeze",
    "workbench-core-boundary",
}
GUI_ROOTS = (
    "clients/gui/",
    "schemas/",
    "core/sdk-typescript/",
    "runtime/sdk-typescript/",
    "design/",
)
RUST_ROOTS = ("core/", "runtime/", "clients/cli/", "clients/tui/", "clients/client-core/")
CARGO_FILES = {"Cargo.toml", "Cargo.lock"}
RUST_EXTERNAL_ROOTS = (
    "upstream/schemas/",
    "docs/guides/programmatic-tools",
    "schemas/",
    "clients/gui/packages/workbench/",
    "tests/fixtures/",
    "tests/support/",
)


def crate_inputs(name, packages):
    # metadata 不可用或缺少任一必需包时退回完整输入，不猜测依赖。
    try:
        if name == "schema":
            return tuple(schemas.generator_inputs(packages))
        if name.startswith("push-test:") or name == "push-build:cli-runtime":
            crate = "areal-cli" if name == "push-build:cli-runtime" else name.split(":")[1]
            roots = set(packages[crate])
            if crate == "areal-cli":
                roots.update(packages["areal-runtime"], packages["areal-runtime-fs"])
                if sys.platform == "linux":
                    roots.update(packages["areal-runtime-exec-native"])
            return tuple(roots)
    except KeyError:
        return None
    return None


def check_input(name, path, crates):
    filename = path.rsplit("/", 1)[-1]
    cargo = filename in CARGO_FILES or path.startswith(("rust-toolchain", ".cargo/"))
    # Cargo 元数据只给出 crate 依赖。宏嵌入、外部测试夹具及 Server 构建脚本另读仓库文件。
    if crates is not None or name == "rust-lint":
        roots = RUST_ROOTS if crates is None else crates
        if cargo or path.startswith(roots + RUST_EXTERNAL_ROOTS) or path == "scripts/install.py":
            return True
        if (name == "rust-lint" or "core/server/" in roots) and is_source_input_path(path):
            return True
        if name == "schema":
            return path.startswith("clients/gui/packages/") or path in {
                "Makefile",
                "scripts/desktop-schemas.py",
                "scripts/ci-rust-tools.py",
                "scripts/ci-scope.py",
                "scripts/check-journeys.py",
            }
        if name != "rust-lint":
            return name.startswith("push-test:") and path.startswith(".config/")
    if name in {"rust-lint", "format"}:
        # make lint 和 fmt-check 还会执行 Ruff，配置和忽略规则也参与文件选择。
        if (
            cargo
            or path.startswith(RUST_ROOTS)
            or path in {"Makefile", "uv.lock", ".python-version"}
            or filename in {"pyproject.toml", "ruff.toml", ".ruff.toml", ".gitignore", ".ignore"}
            or path.startswith(("scripts/", "tests/"))
            and path.endswith((".py", ".pyi", ".ipynb", ".rs"))
        ):
            return True
        if name == "rust-lint":
            return filename in {"clippy.toml", ".clippy.toml"}
        return (
            path.startswith(("examples/", "scripts/"))
            and path.endswith(".mjs")
            or filename.startswith((".prettierrc", "prettier.config."))
            or filename
            in {
                "package.json",
                "package-lock.json",
                ".prettierignore",
                ".editorconfig",
                "rustfmt.toml",
                ".rustfmt.toml",
                ".npmrc",
            }
        )
    if name in GUI_CHECKS or name == "host-protocol":
        if path.startswith(GUI_ROOTS) or path in {
            "pnpm-lock.yaml",
            ".node-version",
            "Makefile",
            "package.json",
            "package-lock.json",
            ".npmrc",
            ".gitignore",
            ".editorconfig",
        }:
            return True
        if name == "host-protocol":
            return (
                path.startswith(ci_scope.HOST_PROTOCOL_PREFIXES)
                or path in ci_scope.HOST_PROTOCOL_EXACT_PATHS
                or (path.startswith("scripts/") and "protocol" in path)
            )
        if name == "gui-manifest-fast":
            return path.startswith(("scripts/", ".github/"))
        if name == "gui-health":
            return path.startswith(("core/host/src/", "core/app-server/src/"))
        if name == "workbench-core-boundary":
            return path == "services/workbench" or path.startswith("services/workbench/")
        return name == "gui-design-contracts" and path in {
            "clients/nsh/ui-kit/tokens.ts",
            "clients/nsh/theme.json",
        }
    if name == "docs":
        return (
            path.endswith(".md")
            or path.startswith(("docs/", "README"))
            or path == "scripts/check-docs.py"
        )
    if name == "workflow":
        return (
            path.startswith(".github/")
            or (path.startswith("scripts/ci-") and path.endswith(".py"))
            or path in {"scripts/check-workflows.py", "Makefile"}
        )
    if name == "architecture-boundary":
        return (
            cargo
            or path in {"scripts/check-architecture.py", "schemas/architecture-manifest.json"}
            or path.startswith(RUST_ROOTS)
            or path.startswith(
                (
                    "clients/gui/renderer/src/",
                    "clients/gui/app/src/",
                    "clients/gui/packages/client/src/node/",
                    "clients/gui/packages/workbench/node/",
                    "clients/nsh/ui-kit/",
                    "clients/nsh/features/",
                )
            )
        )
    if name == "journey-registry":
        return path in {
            "scripts/check-journeys.py",
            "scripts/ci-scope.py",
            "clients/gui/scripts/journey-manifest.json",
            "clients/gui/scripts/test-manifest.json",
            "docs/design/recovery-verification-map.md",
        } or path.startswith(".agents/skills/verify-areal-harness/features/")
    # gate-delta 的 git diff -M 在全仓匹配重命名，候选不限于 Rust 文件。
    return True


class ShadowReceipts:
    """同次计划只读取一次工作树。预测永不参与选检或通过判定。"""

    def __init__(self, root, plan, selected):
        self.root = root
        self.directory = schemas.ci_cache_root(root) / "shadow-receipts"
        self.head = plan["source"]["headRevision"]
        base = plan.get("comparisonBase", plan["source"]["baseRevision"])
        self.base = ci_scope.resolve_commit(root, base) if base else None
        # PR 合并检出时，实际 HEAD 是 sourceRevision，可能不同于分支头。
        self.head_equals_base = plan["source"].get("sourceRevision", self.head) == self.base
        self.summary = dict(
            mode="shadow", evaluated=0, wouldSkipCount=0, falseSkipCount=0, potentialSavedMs=0
        )
        self.inputs = {}
        self.packages = {}
        if any(
            item["id"].startswith("push-test:")
            or item["id"] in {"schema", "push-build:cli-runtime"}
            for item in selected
        ):
            try:
                self.packages = ci_scope.cargo_local_inputs(root)
            except (OSError, ValueError, KeyError, subprocess.CalledProcessError):
                # 无法解析局部闭包时保守地纳入整个工作树。
                pass
        # 基准比较还读取暂存区。按路径保留索引条目，避免无关文件影响 GUI 检查。
        self.index = {}
        for row in ci_scope.git(root, "ls-files", "--stage", "-z").split(b"\0"):
            if row:
                metadata, raw = row.split(b"\t", 1)
                self.index[raw] = self.index.get(raw, b"") + metadata + b"\0"
        self.tracked = b"\0".join(sorted(self.index))
        self.workbench_exists = (root / "services/workbench").exists()
        existing = hashlib.sha256()
        others = ci_scope.git(root, "ls-files", "--others", "--exclude-standard", "-z")
        for raw in sorted(set(self.index).union(others.split(b"\0")) - {b""}):
            name = os.fsdecode(raw)
            path = root / name
            if path.is_symlink():
                content = hashlib.sha256(os.fsencode(os.readlink(path))).hexdigest()
                if path.exists():
                    existing.update(raw + b"\0")
            elif path.is_file():
                content = preflight.digest(path)
                existing.update(raw + b"\0")
            else:
                content = "missing"
            self.inputs[name] = raw + b"\0" + content.encode() + b"\0"
        self.existing_paths = existing.digest()
        self.digests = {}

    def input_digest(self, item):
        name = item["id"]
        if name not in self.digests:
            digest = hashlib.sha256()
            crates = crate_inputs(name, self.packages)
            for path, entry in self.inputs.items():
                if check_input(name, path, crates):
                    digest.update(entry)
                    if item.get("requiresComparisonBase"):
                        digest.update(self.index.get(os.fsencode(path), b"untracked\0"))
            if name in {"docs", "journey-registry"}:
                digest.update(self.tracked)
            if name == "docs":
                # 非 Markdown 链接只检查目标存在性，未暂存删除不会改变 Git 清单。
                digest.update(self.existing_paths)
            if name == "workbench-core-boundary":
                digest.update(bytes([self.workbench_exists]))
            self.digests[name] = digest.hexdigest()
        key = [name, item["command"], self.digests[name], sys.platform, item.get("expectedTests")]
        if item.get("requiresComparisonBase"):
            key.extend([self.base, self.head_equals_base])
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
        if schemas.in_ci():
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
            with schemas.atomic_output(path) as pending:
                pending.write_text(json.dumps(receipt) + "\n")
        except OSError as error:
            print(f"Shadow receipt unavailable: {error}", file=sys.stderr)


def notify_report(path):
    hook = os.getenv("AREAL_CI_REPORT_HOOK")
    if not hook or schemas.in_ci():
        return
    try:
        result = subprocess.run([hook, str(path)], timeout=10, check=False)
        if result.returncode:
            print(f"Report hook exited with {result.returncode}", file=sys.stderr)
    except (OSError, subprocess.SubprocessError) as error:
        print(f"Report hook unavailable: {error}", file=sys.stderr)


def run_check(command, *, cwd, env):
    # 仅移除从调用者继承的目录，保留 preflight 为单个 Web 用例分配的隔离路径。
    if env.get("AREAL_HARNESS_HOME") == os.environ.get("AREAL_HARNESS_HOME"):
        env = env.copy()
        env.pop("AREAL_HARNESS_HOME", None)
    return subprocess.run(command, cwd=cwd, env=env)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True)
    parser.add_argument("--receipt-mode", choices=("shadow",), default="shadow")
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
    report = preflight.run_plan(plan, ROOT, selected, output, runner=run_check, shadow=shadow)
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
    notify_report(output / "report.json")
    return 0 if report["status"] in {"passed", "not-applicable"} else 1


if __name__ == "__main__":
    try:
        preflight.bootstrap_local_runtime(ROOT)
        raise SystemExit(main())
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
