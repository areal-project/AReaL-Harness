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
import tomllib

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


REUSE_ALLOWED_PREFIXES = tuple(
    "clients/gui/ packages/browser-automation/ packages/ui-tokens/ clients/client-ts/ clients/nsh/ design/tokens/ docs/".split()
)
REUSE_ALLOWED_EXACT = frozenset(
    "AGENTS.md README.md README.en.md CONTRIBUTING.md CONTRIBUTING.en.md "
    "PRODUCT.md PRODUCT.en.md SECURITY.md SECURITY.en.md".split()
)
REUSE_DENIED_PREFIXES = tuple(
    "clients/gui/native/ clients/gui/packages/workbench/assets/ "
    "clients/gui/packages/client/generated/ clients/gui/packages/workbench/client/desktop-contract/ "
    "clients/nsh/ext/ clients/nsh/patches/".split()
)
REUSE_DENIED_EXACT = frozenset(
    "clients/gui/packages/workbench/client/desktop-contract.ts "
    "clients/nsh/rust-toolchain.toml clients/nsh/scripts/nsh-cargo".split()
)


def can_reuse_smoke_core(plan):
    # 仅封闭白名单内的纯客户端/UI/TS/文档路径可复用已验 Core；构建驱动、协议生成、未知路径和重命名旧路径一律重建。
    paths = set(plan["paths"]).union(plan.get("safetyPaths", ()))
    return (
        plan.get("selectionMode") == "diff"
        and not plan.get("selectionFallback")
        and not plan.get("fallbackPaths")
        and bool(paths)
        and all(
            not is_source_input_path(p)
            and p not in REUSE_DENIED_EXACT
            and not p.startswith(REUSE_DENIED_PREFIXES)
            and (
                p in REUSE_ALLOWED_EXACT
                or p.startswith(REUSE_ALLOWED_PREFIXES)
                or ci_scope.is_pure_script_path(p)
            )
            for p in paths
        )
    )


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
                command=["python3", "scripts/verification.py", "ensure-smoke-core"]
                if can_reuse_smoke_core(plan)
                else ["make", "build"],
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


# 仅登记有同名模块测试的生产入口。生命周期、锁和平台专项等未登记入口保留整包。
PUSH_MODULES = {
    "areal-engine": {"catalog", "diagnostics", "session_name", "trajectory"},
    "areal-host": {"analytics", "provider_config", "provider_probe"},
    "areal-local-service": {"spec", "storage"},
    "areal-cli": {"doctor", "models", "rpc"},
    "areal-tui": {"client", "input_file", "theme"},
}
# 反向依赖验证各边界的调用方，直接改动始终优先运行所属模块。
PUSH_CONSUMERS = {
    "areal-host": "server::provider_probe::",
    "areal-cli": "rpc::",
    "areal-tui": "client::",
}


def push_integration_target(root, path):
    directory, _, relative = path.partition("/tests/")
    if not re.fullmatch(r"[\w-]+\.rs", relative) or not (root / path).is_file():
        return None
    # Engine 关闭了自动发现，tests/*.rs 也可能只是合并入口加载的模块。
    manifest = tomllib.loads((root / directory / "Cargo.toml").read_text())
    name = Path(relative).stem
    entries = manifest.get("test", [])
    if entries:
        targets = [
            entry
            for entry in entries
            if entry.get("name") == name or entry.get("path") == "tests/" + relative
        ]
        if len(targets) != 1 or targets[0].get("path") != "tests/" + relative:
            return None
        target = targets[0]
        if target.get("required-features") or not target.get("harness", True):
            return None
        return target["name"]
    if (
        manifest["package"].get("autotests", True)
        and not (root / directory / "tests" / name / "main.rs").exists()
    ):
        return name
    return None


def single_push_path(plan):
    paths = plan["paths"]
    return (
        plan.get("selectionMode", "diff") == "diff"
        and len(paths) == 1
        and plan.get("safetyPaths", paths) == paths
    )


def push_targets(root, plan, packages, *, integration=False):
    if not single_push_path(plan):
        return {}
    path = plan["paths"][0]
    if integration:
        name = push_integration_target(root, path)
        return {next(iter(packages)): (["--test", name], None)} if name else {}
    directory, _, relative = path.partition("/src/")
    owner = PUSH_CRATES.get(directory)
    module = Path(relative).stem
    if (
        owner not in packages
        or relative != module + ".rs"
        or module not in PUSH_MODULES[owner]
        or not (root / path).is_file()
    ):
        return {}
    targets = {}
    for package in packages:
        pattern = module + "::" if package == owner else PUSH_CONSUMERS.get(package)
        if pattern:
            target = ["--bin", "areal"] if package == "areal-cli" else ["--lib"]
            targets[package] = (target, pattern)
    return targets


def push_test_command(package, nextest, args=(), pattern=None):
    if nextest:
        filters = ["-E", f"test(~{pattern})"] if pattern else []
        return [
            "cargo",
            "nextest",
            "run",
            "--locked",
            "-p",
            package,
            *args,
            *filters,
            "--test-threads=2",
            "--no-tests=fail",
        ]
    return [
        "cargo",
        "test",
        "--locked",
        "-p",
        package,
        *args,
        "--",
        "--test-threads=2",
        *([pattern] if pattern else []),
    ]


FAST_CONTRACTS = {
    "client-ts-unit",
    "gui-types",
    "gui-design-contracts",
    "gui-health",
    "gui-manifest-fast",
    "core-cache-contracts",
    "nsh-typecheck",
}

# 本地 pre-push（--phase push）永久限定为零编译静态守卫（<10s）；所有编译、打包与重型冒烟由远端 CI / Merge Queue 或显式 pre-review/preflight 执行。
PUSH_REFERENCES_PREFIXES = (
    "scripts/",
    "clients/gui/scripts/",
    ".github/workflows/",
    ".githooks/",
    "docs/development/",
    "tests/guides/",
    ".agents/skills/",
)
PUSH_REFERENCES_EXACT = frozenset(
    {
        "Makefile",
        "package.json",
        "clients/gui/package.json",
        "clients/gui/vite.config.mts",
        "AGENTS.md",
        "CLAUDE.md",
    }
)
PUSH_NSH_VERSION_EXACT = frozenset(
    {
        "scripts/check-nsh-version.py",
        "scripts/set-version.py",
        "Cargo.toml",
        "Cargo.lock",
        "package.json",
        "clients/gui/package.json",
    }
)
PUSH_HOST_PROTOCOL_GEN_PREFIXES = (
    "core/host-protocol/generated/",
    "clients/gui/packages/client/generated/",
    "clients/client-ts/generated/",
)
PUSH_HOST_PROTOCOL_GEN_EXACT = frozenset(
    {
        "schemas/areal-host-protocol-v1.json",
        "schemas/areal-core-v1.json",
        "scripts/generate-host-protocol.py",
    }
)
PUSH_MANAGEMENT_CONTRACTS_GEN_PREFIXES = (
    "clients/gui/packages/workbench/client/desktop-contract/generated/",
)
PUSH_MANAGEMENT_CONTRACTS_GEN_EXACT = frozenset(
    {
        "schemas/areal-core-v1.json",
        "clients/gui/scripts/generate-management-contracts.py",
    }
)
PUSH_NSH_TOKEN_SYNC_PREFIXES = ("packages/ui-tokens/",)
PUSH_NSH_TOKEN_SYNC_EXACT = frozenset(
    {
        "clients/nsh/theme.json",
        "clients/nsh/ui-kit/tokens.ts",
        "clients/nsh/ui-kit/desktopTokens.ts",
        "clients/nsh/nsh.json",
        "scripts/sync-nsh-tokens.mjs",
        "clients/gui/scripts/sync-nsh-tokens.mjs",
    }
)
PUSH_HOST_UNKNOWN_OUTCOME_PREFIXES = ("core/host/src/", "core/app-server/src/")
PUSH_HOST_UNKNOWN_OUTCOME_EXACT = frozenset(
    {
        "clients/gui/scripts/unknown-outcome-sources.test.mjs",
        "clients/gui/scripts/unknown-outcome-baseline.json",
    }
)
PUSH_STATIC_CHECK_IDS = frozenset(
    {
        "push-public-hygiene",
        "push-references",
        "push-python-static",
        "push-script-unit",
        "push-host-protocol-gen",
        "push-management-contracts-gen",
        "push-nsh-typecheck",
        "push-nsh-lint",
        "push-nsh-token-sync",
        "push-host-unknown-outcome-sources",
        "workflow",
        "architecture-boundary",
        "nsh-version",
        "journey-registry",
        "docs",
        "gate-delta",
        "oracle-escalation",
        "desktop-ipc-freeze",
    }
)
PUSH_SCRIPT_TEST_ALIASES = {
    "scripts/check-docs.py": "scripts.tests.test_docs",
    "scripts/check-public-hygiene.py": "scripts.tests.test_public_hygiene",
    "scripts/check-gate-delta.py": "scripts.tests.test_gate_delta",
    "scripts/check-oracle-escalation.py": "scripts.tests.test_oracle_escalation",
    "scripts/check-fault-isolation-gates.py": "scripts.tests.test_fault_isolation_gates",
    "scripts/check-integration-boundaries.py": "scripts.tests.test_integration_boundaries",
    "scripts/generate-host-protocol.py": "scripts.tests.test_host_protocol_schema",
    "scripts/sync-nsh-types.py": "scripts.tests.test_nsh_typecheck",
    "scripts/install.py": "scripts.tests.test_install_transaction",
    "scripts/prepare-runtime-shell.py": "scripts.tests.test_runtime_shell",
    "scripts/local-service-wait.mjs": "scripts.tests.test_local_service_wait",
}
# 超过 10s 或拉起 cargo/make/大量临时仓库的重型脚本套件在本地 pre-push 收敛为快速子集或交由远端 CI 执行。
PUSH_HEAVY_SCRIPT_TEST_TARGETS = {
    "scripts.tests.test_check_changed": (
        "scripts.tests.test_check_changed.ChangedChecks.test_architecture_manifest_and_tests_stay_scoped_without_full_native_escalation",
        "scripts.tests.test_check_changed.ChangedChecks.test_pure_script_scope_and_clippy_dedup_avoid_redundant_builds",
        "scripts.tests.test_check_changed.ChangedChecks.test_push_crate_local_integration_tests",
    ),
    "scripts.tests.test_git_hooks": (
        "scripts.tests.test_git_hooks.GitHooks.test_prepush_receipt_hit_skips_check_changed",
        "scripts.tests.test_git_hooks.GitHooks.test_prepush_cannot_inherit_plan_only_arguments",
    ),
    "scripts.tests.test_ci_rust_tools": (
        "scripts.tests.test_ci_rust_tools.PinnedToolInstallerTests",
        "scripts.tests.test_ci_rust_tools.VerifyLinuxMoldTests",
        "scripts.tests.test_ci_rust_tools.CachePruningTests",
        "scripts.tests.test_ci_rust_tools.NativeTestStagingAndVerificationTests",
        "scripts.tests.test_ci_rust_tools.ClippyTargetPruneTests",
    ),
    "scripts.tests.test_desktop_schemas": (
        "scripts.tests.test_desktop_schemas.PrepareFastContainerPrebuiltTests",
    ),
    "scripts.tests.test_architecture_journeys": (),
    "scripts.tests.test_check_architecture": (),
    "scripts.tests.test_ci_contracts": (),
    "scripts.tests.test_gate_delta": (),
    "scripts.tests.test_launcher_lifecycle": (),
    "scripts.tests.test_make": (),
    "scripts.tests.test_release": (),
    "scripts.tests.test_runtime_smoke": (),
    "scripts.tests.test_sandbox_probes": (),
    "scripts.tests.test_verification": (),
}


def add_cache_contract(plan):
    paths = plan.get("safetyPaths", plan["paths"])
    if ci_scope.needs_gui_manifest_fast(paths) or any(
        is_source_input_path(path)
        or path in {"scripts/package.py", "scripts/tests/test_core_cache.py"}
        for path in paths
    ):
        plan["items"].append(
            dict(
                id="core-cache-contracts",
                command=["python3", "-m", "unittest", "scripts.tests.test_core_cache"],
                phase="push",
                group="local",
                dependsOn=[],
                requires=["python3"],
                platforms=["darwin", "linux"],
                reasons=paths,
            )
        )


def nsh_push_command():
    command = ["bash", "clients/nsh/scripts/smoke.sh"]
    if os.environ.get("AREAL_NSH_FULL_VISUAL") != "1":
        command.append("--skip-visual")
    return command


RUFF_OR_IGNORE_CONFIG_FILES = frozenset(
    {"pyproject.toml", "ruff.toml", ".ruff.toml", ".gitignore", ".ignore"}
)


def scoped_rust_lint_packages(root, plan):
    """仅在改动收敛于工作区成员 crate 的纯 .rs 源码且无全局配置变更时，缩小 push 阶段 clippy 包集合。"""
    if (
        plan.get("selectionMode", "diff") != "diff"
        or plan.get("selectionFallback")
        or plan.get("fallbackPaths")
    ):
        return None
    paths = sorted(set(plan.get("paths", ())).union(plan.get("safetyPaths", ())))
    if not paths:
        return None
    lint_inputs = [path for path in paths if check_input("rust-lint", path, None)]
    if not lint_inputs:
        return None
    # 仅对纯 .rs 源码放行缩小范围：crate 内非 .rs 构建输入（夹具、脚本、JSON、Cargo.toml 等）
    # 可能被其他 crate 通过 include_str!/include_bytes! 跨包嵌入或影响全局构建，保守回退全仓 make lint。
    if any(
        Path(path).name in RUFF_OR_IGNORE_CONFIG_FILES
        or ".." in Path(path).parts
        or not path.startswith(("core/", "runtime/", "clients/"))
        or not path.endswith(".rs")
        for path in lint_inputs
    ):
        return None
    try:
        owners, reverse = ci_scope.rust_workspace_graph(root)
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None
    # 任何落入工作区成员目录内的非 .rs 文件同样不得缩小范围，避免与 RUST_ROOTS 列表脱节。
    for path in paths:
        if ".." in Path(path).parts:
            return None
        if not path.endswith(".rs") and any(
            Path(path).is_relative_to(directory) for directory in owners
        ):
            return None
    local = ci_scope.integration_test_crates(root, paths)
    if local:
        return sorted(local)
    selected = set()
    for path in lint_inputs:
        matches = [
            name for directory, name in owners.items() if Path(path).is_relative_to(directory)
        ]
        if len(matches) != 1:
            return None
        selected.add(matches[0])
    pending = list(selected)
    while pending:
        for dependent in reverse[pending.pop()] - selected:
            selected.add(dependent)
            pending.append(dependent)
    if not selected or len(selected) >= len(owners):
        return None
    return sorted(selected)


def scope_push_rust_lint(root, plan):
    packages = scoped_rust_lint_packages(root, plan)
    if not packages:
        return
    command = [
        "python3",
        "scripts/local-cargo.py",
        "clippy",
        "--locked",
        *[arg for package in packages for arg in ("-p", package)],
        "--all-targets",
        "--",
        "-D",
        "warnings",
    ]
    for item in plan["items"]:
        if item["id"] == "rust-lint" and item.get("command") == ["make", "lint"]:
            item["command"] = command


def _push_paths(plan):
    return sorted(set(plan.get("paths", ())).union(plan.get("safetyPaths", ())))


def _is_push_fallback(plan):
    return bool(plan.get("selectionFallback")) or plan.get("selectionMode", "diff") != "diff"


def _needs_push_references(paths, fallback):
    return fallback or any(
        path in PUSH_REFERENCES_EXACT
        or path.startswith(PUSH_REFERENCES_PREFIXES)
        or (
            path.endswith("/package.json")
            and path.startswith(("clients/gui/", "packages/", "services/"))
        )
        for path in paths
    )


def _needs_push_nsh_version(paths, fallback):
    return fallback or any(
        path in PUSH_NSH_VERSION_EXACT or path.startswith(("clients/nsh/", ".github/workflows/"))
        for path in paths
    )


def _ruff_prefix(root):
    venv_ruff = root / ".venv/bin/ruff"
    if venv_ruff.is_file():
        return [str(venv_ruff)]
    if shutil.which("ruff"):
        return ["ruff"]
    return ["uv", "run", "--locked", "--only-group", "dev", "ruff"]


def _is_nsh_ts_path(path):
    return path.startswith("clients/nsh/") and path.endswith((".ts", ".tsx"))


def _is_nsh_token_sync_path(path):
    return path in PUSH_NSH_TOKEN_SYNC_EXACT or path.startswith(PUSH_NSH_TOKEN_SYNC_PREFIXES)


def _is_host_unknown_outcome_path(path):
    return path in PUSH_HOST_UNKNOWN_OUTCOME_EXACT or path.startswith(
        PUSH_HOST_UNKNOWN_OUTCOME_PREFIXES
    )


def _push_script_unit_targets(root, paths, fallback):
    if fallback:
        return [], []
    modules = []
    reasons = []
    for path in paths:
        candidate = PUSH_SCRIPT_TEST_ALIASES.get(path)
        if candidate is None:
            if (
                path.startswith("scripts/tests/test_")
                and path.endswith(".py")
                and "/" not in path.removeprefix("scripts/tests/")
            ):
                candidate = f"scripts.tests.{Path(path).stem}"
            elif path.startswith(("scripts/", "clients/nsh/scripts/")) and path.endswith(
                (".py", ".mjs")
            ):
                rel = (
                    path.removeprefix("scripts/")
                    if path.startswith("scripts/")
                    else path.removeprefix("clients/nsh/scripts/")
                )
                if "/" not in rel:
                    stem = Path(rel).stem.replace("-", "_")
                    for name in (
                        f"test_{stem}",
                        f"test_{stem.removeprefix('check_')}"
                        if stem.startswith("check_")
                        else None,
                    ):
                        if name and (root / "scripts/tests" / f"{name}.py").is_file():
                            candidate = f"scripts.tests.{name}"
                            break
        if candidate and (root / (candidate.replace(".", "/") + ".py")).is_file():
            if candidate not in modules:
                modules.append(candidate)
            reasons.append(path)
    targets = []
    for module in modules:
        bounded = PUSH_HEAVY_SCRIPT_TEST_TARGETS.get(module, (module,))
        for target in bounded:
            if target not in targets:
                targets.append(target)
    return targets, reasons


def _push_python_command(root, paths, fallback):
    prefix = _ruff_prefix(root)
    if fallback or any(
        Path(path).name in {"pyproject.toml", "ruff.toml", ".ruff.toml"} for path in paths
    ):
        return [*prefix, "check", "scripts", "tests"]
    py_files = [
        path
        for path in paths
        if path.startswith(("scripts/", "tests/", "clients/nsh/scripts/"))
        and path.endswith((".py", ".pyi"))
        and (root / path).is_file()
    ]
    if py_files:
        return [*prefix, "check", *py_files]
    return None


def _push_public_hygiene_command(paths, fallback):
    if fallback or "scripts/check-public-hygiene.py" in paths or len(paths) > 200:
        return ["python3", "scripts/check-public-hygiene.py"]
    if paths:
        return ["python3", "scripts/check-public-hygiene.py", *paths]
    return ["python3", "-c", "print('public hygiene: no changed files')"]


def prepare_push(root, plan):
    add_push_tests(root, plan)


def add_push_tests(root, plan):
    """为本地 --phase push 仅追加零编译静态守卫（绝不拉起 cargo/pnpm/vp/nsh 编译或冒烟）。"""
    paths = _push_paths(plan)
    fallback = _is_push_fallback(plan)
    existing_ids = {item["id"] for item in plan["items"]}

    def append_local(check_id, command, reasons, requires=("python3",), depends_on=(), env=None):
        if check_id in existing_ids:
            return
        existing_ids.add(check_id)
        item = dict(
            id=check_id,
            command=command,
            phase="push",
            group="local",
            dependsOn=list(depends_on),
            requires=list(requires),
            platforms=["darwin", "linux"],
            reasons=reasons,
        )
        if env:
            item["env"] = dict(env)
        plan["items"].append(item)

    nsh_token_reasons = [path for path in paths if _is_nsh_token_sync_path(path)]
    has_token_sync = bool(fallback or nsh_token_reasons)
    if has_token_sync:
        append_local(
            "push-nsh-token-sync",
            ["node", "scripts/sync-nsh-tokens.mjs", "--check"],
            nsh_token_reasons or paths,
            requires=("node-24.22.1",),
        )
    host_unknown_outcome_reasons = [path for path in paths if _is_host_unknown_outcome_path(path)]
    if fallback or host_unknown_outcome_reasons:
        append_local(
            "push-host-unknown-outcome-sources",
            ["node", "clients/gui/scripts/unknown-outcome-sources.test.mjs"],
            host_unknown_outcome_reasons or paths,
            requires=("node-24.22.1",),
        )
    append_local("push-public-hygiene", _push_public_hygiene_command(paths, fallback), paths)
    if _needs_push_references(paths, fallback):
        append_local("push-references", ["python3", "scripts/check-references.py"], paths)
    py_cmd = _push_python_command(root, paths, fallback)
    if py_cmd:
        py_reasons = [
            path
            for path in paths
            if path.startswith(("scripts/", "tests/", "clients/nsh/scripts/"))
            or Path(path).name in {"pyproject.toml", "ruff.toml", ".ruff.toml"}
        ] or paths
        append_local("push-python-static", py_cmd, py_reasons)
    script_targets, script_reasons = _push_script_unit_targets(root, paths, fallback)
    if script_targets:
        append_local(
            "push-script-unit",
            ["python3", "-m", "unittest", *script_targets],
            script_reasons,
        )
    nsh_ts_reasons = [path for path in paths if _is_nsh_ts_path(path)]
    if nsh_ts_reasons:
        # 本地 pre-push 仅跑零编译 tsc --noEmit + 声明卫生（~3.4s），将 ~14s 的反例夹具套件留给 CI make nsh-typecheck。
        # 若本轮已前置执行 push-nsh-token-sync，则依赖其通过并跳过重复 token 同步校验；
        # 否则由 push-nsh-typecheck 首发校验一次，push-nsh-lint 跳过重复执行。
        token_deps = ("push-nsh-token-sync",) if has_token_sync else ()
        skip_dup_env = {"AREAL_SKIP_DUP_TOKEN_SYNC": "1"}
        append_local(
            "push-nsh-typecheck",
            ["python3", "scripts/sync-nsh-types.py", "--typecheck"],
            nsh_ts_reasons,
            requires=("python3", "node-24.22.1"),
            depends_on=token_deps,
            env=skip_dup_env if has_token_sync else None,
        )
        append_local(
            "push-nsh-lint",
            ["npm", "--prefix", "clients/nsh", "run", "lint"],
            nsh_ts_reasons,
            requires=("node-24.22.1",),
            depends_on=token_deps,
            env=skip_dup_env,
        )
    host_proto_reasons = [
        path
        for path in paths
        if path in PUSH_HOST_PROTOCOL_GEN_EXACT or path.startswith(PUSH_HOST_PROTOCOL_GEN_PREFIXES)
    ]
    if fallback or host_proto_reasons:
        append_local(
            "push-host-protocol-gen",
            ["python3", "scripts/generate-host-protocol.py", "--check"],
            host_proto_reasons or paths,
        )
    mgmt_reasons = [
        path
        for path in paths
        if path in PUSH_MANAGEMENT_CONTRACTS_GEN_EXACT
        or path.startswith(PUSH_MANAGEMENT_CONTRACTS_GEN_PREFIXES)
    ]
    if fallback or mgmt_reasons:
        append_local(
            "push-management-contracts-gen",
            ["python3", "clients/gui/scripts/generate-management-contracts.py", "--check"],
            mgmt_reasons or paths,
        )
    plan["planHash"] = ci_scope.canonical_plan_hash(plan)


def _clippy_command_args(command):
    if len(command) >= 2 and command[0] == "cargo" and command[1] == "clippy":
        return command[2:]
    if (
        len(command) >= 3
        and (command[0] == sys.executable or Path(command[0]).name in {"python", "python3"})
        and command[1] == "scripts/local-cargo.py"
        and command[2] == "clippy"
    ):
        return command[3:]
    return None


def clippy_covers_test_targets(plan, packages):
    for item in plan["items"]:
        if item["id"] != "rust-lint":
            continue
        command = item.get("command", [])
        if command == ["make", "lint"]:
            return True
        args = _clippy_command_args(command)
        if args is not None:
            if "--all-targets" not in args and "--tests" not in args:
                continue
            if "--workspace" in args:
                return True
            targeted = {
                args[index + 1]
                for index, token in enumerate(args[:-1])
                if token in {"-p", "--package"}
            }
            if packages and set(packages) <= targeted:
                return True
    return False


def add_downstream_tests(root, plan):
    paths = [
        path
        for path in plan["paths"]
        if path.startswith(tuple(directory + "/" for directory in PUSH_CRATES))
        and (path.endswith(".rs") or path.endswith("/Cargo.toml"))
        and rust_input_changed(root, plan["source"]["baseRevision"], path)
    ]
    # 共享构建入口没有唯一所属包。若已有 Rust 路径，仍按其反向依赖确定检查范围。
    if not paths:
        paths = [
            path
            for path in plan["paths"]
            if path
            in {"Makefile", ".node-version", "scripts/check-changed.py", "scripts/core-cache.py"}
        ]
    if not paths:
        return
    affected = ci_scope.rust_reverse_dependencies(root, paths)
    packages = set(PUSH_CRATES.values())
    if affected is not None:
        packages &= affected
    if affected is None or not single_push_path(plan):
        # push 必选的 make lint（或覆盖同包集合的 clippy --all-targets/--tests）已覆盖这些测试目标。
        if clippy_covers_test_targets(plan, packages):
            return
        # 本地混合改动只编译测试目标，不能把检查记成已运行测试。CI 继续执行原有分片。
        plan["items"].append(
            dict(
                id="push-check:rust-tests",
                command=[
                    "cargo",
                    "check",
                    "--locked",
                    "--tests",
                    *[arg for package in sorted(packages) for arg in ("-p", package)],
                ],
                phase="push",
                group="local",
                dependsOn=[],
                requires=[],
                platforms=["darwin", "linux"],
                reasons=paths,
            )
        )
        return
    add_rust_tests(plan, packages, paths, push_targets(root, plan, packages))


def add_rust_tests(plan, packages, paths, targets):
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
        command = push_test_command(package, nextest, *targets.get(package, ()))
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


def _push_item_selected(item, paths, fallback):
    name = item["id"]
    if name not in PUSH_STATIC_CHECK_IDS:
        return False
    if name in {
        "push-public-hygiene",
        "push-references",
        "push-python-static",
        "push-script-unit",
        "push-host-protocol-gen",
        "push-management-contracts-gen",
        "push-nsh-typecheck",
        "push-nsh-lint",
        "push-nsh-token-sync",
        "push-host-unknown-outcome-sources",
        "gate-delta",
        "oracle-escalation",
    }:
        return True
    if fallback:
        return True
    if name == "nsh-version":
        return _needs_push_nsh_version(paths, fallback)
    if name in {
        "workflow",
        "architecture-boundary",
        "journey-registry",
        "docs",
        "desktop-ipc-freeze",
    }:
        return any(check_input(name, path, None) for path in paths)
    return False


def select_checks(plan, phase, failures):
    paths = _push_paths(plan)
    fallback = _is_push_fallback(plan)
    names = {
        item["id"]
        for item in plan["items"]
        if phase == "full"
        or (phase == "contracts" and item["id"] in FAST_CONTRACTS)
        or (phase == "commit" and item["phase"] == "commit")
        or (phase == "push" and _push_item_selected(item, paths, fallback))
    }
    if phase not in {"push", "contracts"}:
        names.update(failures)
    while True:
        expanded = names | {
            dependency
            for item in plan["items"]
            if item["id"] in names
            for dependency in item["dependsOn"]
        }
        if expanded == names:
            items = [item for item in plan["items"] if item["id"] in names]
            if phase == "push":
                items.sort(
                    key=lambda item: (
                        item["id"] != "push-nsh-token-sync",
                        item["id"] != "push-host-unknown-outcome-sources",
                    )
                )
            return items
        names = expanded


# 仅在改动影响渲染器生产构建或预算配置时，在本地 pre-push 启用 portable:bundle，避免纯 Rust/文档改动触发整包构建。
PUSH_BUNDLE_PREFIXES = (
    "clients/gui/renderer/",
    "clients/gui/packages/",
    "packages/ui-tokens/",
    "packages/browser-automation/",
    "clients/gui/patches/",
    "schemas/provider-config/",
    "design/tokens/",
)
PUSH_BUNDLE_EXACT_PATHS = frozenset(
    {
        "clients/gui/bundle-budget.json",
        "clients/gui/scripts/bundle-budget.mjs",
        "clients/gui/scripts/bundle-analysis.mjs",
        "clients/gui/package.json",
        "clients/gui/pnpm-lock.yaml",
        "clients/gui/pnpm-workspace.yaml",
        "clients/gui/vite.config.mts",
    }
)


def is_push_bundle_path(path):
    if path in PUSH_BUNDLE_EXACT_PATHS:
        return True
    if path.startswith(PUSH_BUNDLE_PREFIXES):
        # 标准渲染器生产入口（index.html）不打包组件说明与包内文档；design-system 模式另有独立构建。
        return not path.lower().endswith(".md")
    return False


def needs_push_bundle(plan):
    if plan.get("selectionFallback") or plan.get("selectionMode", "diff") != "diff":
        return True
    paths = set(plan.get("paths", ())).union(plan.get("safetyPaths", ()))
    return any(is_push_bundle_path(path) for path in paths)


GUI_CHECKS = {
    "client-ts-unit",
    "gui-check",
    "gui-types",
    "gui-health",
    "gui-manifest-fast",
    "manifest",
    "portable:ui",
    "portable:desktop",
    "portable:renderer",
    "portable:bundle",
    "gui-design-contracts",
    "desktop-ipc-freeze",
    "workbench-core-boundary",
    "nsh-typecheck",
}
GUI_ROOTS = (
    "clients/client-ts/",
    "clients/gui/",
    "packages/ui-tokens/",
    "packages/browser-automation/",
    "schemas/",
    "core/sdk-typescript/",
    "runtime/sdk-typescript/",
    "design/",
)
RUST_ROOTS = (
    "core/",
    "runtime/",
    "clients/cli/",
    "clients/tui/",
    "clients/client-transport/",
)
RUST_EXTERNAL_ROOTS = (
    "upstream/schemas/",
    "docs/guides/programmatic-tools",
    "schemas/",
    "clients/gui/packages/workbench/",
    "clients/gui/scripts/fixtures/history-compat/",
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
    cargo = filename in ci_scope.CARGO_FILES or path.startswith(("rust-toolchain", ".cargo/"))
    # Cargo 元数据只给出 crate 依赖。宏嵌入、外部测试夹具及 Server 构建脚本另读仓库文件。
    if crates is not None or name == "rust-lint":
        roots = RUST_ROOTS if crates is None else crates
        if cargo or path.startswith(roots + RUST_EXTERNAL_ROOTS) or path == "scripts/install.py":
            return True
        if (name == "rust-lint" or "core/server/" in roots) and is_source_input_path(path):
            return True
        if name == "schema":
            return path.startswith(
                ("clients/gui/packages/", "packages/browser-automation/")
            ) or path in {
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
    if name == "nsh-typecheck":
        return (
            path.startswith(ci_scope.NSH_TYPECHECK_PREFIXES)
            or path in ci_scope.NSH_TYPECHECK_EXACT_PATHS
            or path == "scripts/tests/nsh_typecheck_negative.py"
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
    if name == "push-references":
        return _needs_push_references([path], False)
    if name == "push-host-protocol-gen":
        return path in PUSH_HOST_PROTOCOL_GEN_EXACT or path.startswith(
            PUSH_HOST_PROTOCOL_GEN_PREFIXES
        )
    if name == "push-management-contracts-gen":
        return path in PUSH_MANAGEMENT_CONTRACTS_GEN_EXACT or path.startswith(
            PUSH_MANAGEMENT_CONTRACTS_GEN_PREFIXES
        )
    if name == "nsh-version":
        return _needs_push_nsh_version([path], False)
    if name == "push-python-static":
        return filename in RUFF_OR_IGNORE_CONFIG_FILES or (
            path.startswith(("scripts/", "tests/", "clients/nsh/scripts/"))
            and path.endswith((".py", ".pyi"))
        )
    if name == "push-script-unit":
        return path.startswith(("scripts/", "clients/nsh/scripts/"))
    if name == "push-nsh-typecheck":
        return (
            path.startswith(ci_scope.NSH_TYPECHECK_PREFIXES)
            or path in ci_scope.NSH_TYPECHECK_EXACT_PATHS
        )
    if name == "push-nsh-lint":
        return path.startswith("clients/nsh/")
    if name == "push-nsh-token-sync":
        return _is_nsh_token_sync_path(path)
    if name == "push-host-unknown-outcome-sources":
        return _is_host_unknown_outcome_path(path)
    if name == "architecture-boundary":
        return (
            cargo
            or path in {"scripts/check-architecture.py", "schemas/architecture-manifest.json"}
            or path.startswith(RUST_ROOTS)
            or path.startswith(
                (
                    "clients/client-ts/",
                    "clients/gui/renderer/src/",
                    "clients/gui/app/src/",
                    "clients/gui/packages/client/src/node/",
                    "clients/gui/packages/workbench/node/",
                    "clients/nsh/",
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
        } or path.startswith("scripts/verify/features/")
    # gate-delta 的 git diff -M 在全仓匹配重命名，候选不限于 Rust 文件。
    return True


PURE_STATIC_REUSE_ALLOWLIST = frozenset(
    {
        "format",
        "docs",
        "workflow",
        "push-guardrails",
        "architecture-boundary",
        "gui-types",
    }
)
SHADOW_RECEIPT_TTL = 24 * 60 * 60


def compute_script_fingerprint(root, *, strict=False):
    digest = hashlib.sha256()
    for name in PUSH_SCRIPTS:
        digest.update(name.encode() + b"\0")
        path = root / name
        if path.is_file():
            digest.update(hashlib.sha256(path.read_bytes()).digest())
        elif strict:
            raise FileNotFoundError(path)
        else:
            digest.update(b"missing\0")
    return digest.hexdigest()


class ShadowReceipts:
    """同次计划只读取一次工作树。仅在本地非 CI 的 reuse 模式下复用白名单纯静态检查。"""

    def __init__(self, root, plan, selected, *, mode="shadow"):
        if mode not in {"shadow", "reuse"}:
            raise ValueError(f"Unsupported receipt mode: {mode}")
        self.root = root
        self.mode = "shadow" if schemas.in_ci() else mode
        self.directory = schemas.ci_cache_root(root) / "shadow-receipts"
        self.head = plan["source"]["headRevision"]
        base = plan.get("comparisonBase", plan["source"]["baseRevision"])
        self.base = ci_scope.resolve_commit(root, base) if base else None
        # PR 合并检出时，实际 HEAD 是 sourceRevision，可能不同于分支头。
        self.head_equals_base = plan["source"].get("sourceRevision", self.head) == self.base
        self.script_fingerprint = compute_script_fingerprint(root, strict=False)
        self.summary = dict(
            mode=self.mode,
            evaluated=0,
            wouldSkipCount=0,
            reusedCount=0,
            falseSkipCount=0,
            savedMs=0,
            potentialSavedMs=0,
        )
        self._prior_elapsed_ms = {}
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
        self._root_resolved = root.resolve()
        self.unresolved_symlinks = set()
        self.unresolved_items = set()
        others = ci_scope.git(root, "ls-files", "--others", "--exclude-standard", "-z")
        self._candidates = [
            (os.fsdecode(raw), raw)
            for raw in sorted(set(self.index).union(others.split(b"\0")) - {b""})
        ]
        self._plan_paths = set(_push_paths(plan))
        self._plan_fallback = _is_push_fallback(plan)
        self._existing_paths = None
        self.digests = {}

    def _entry(self, name, raw):
        cached = self.inputs.get(name)
        if cached is not None:
            return cached
        path = self.root / name
        if path.is_symlink():
            link_digest = hashlib.sha256(os.fsencode(os.readlink(path))).hexdigest()
            try:
                resolved = path.resolve(strict=False)
            except OSError:
                resolved = None
            inside_root = resolved is not None and (
                resolved == self._root_resolved or self._root_resolved in resolved.parents
            )
            if inside_root and resolved.is_file():
                content = f"symlink:{link_digest}:{preflight.digest(resolved)}"
            else:
                self.unresolved_symlinks.add(name)
                kind = (
                    "external" if not inside_root else ("dir" if resolved.is_dir() else "missing")
                )
                content = f"symlink:{link_digest}:{kind}"
        elif path.is_file():
            content = preflight.digest(path)
        else:
            content = "missing"
        entry = raw + b"\0" + content.encode() + b"\0"
        self.inputs[name] = entry
        return entry

    def _existing_paths_digest(self):
        if self._existing_paths is None:
            existing = hashlib.sha256()
            for name, raw in self._candidates:
                path = self.root / name
                if path.is_symlink():
                    try:
                        resolved = path.resolve(strict=False)
                    except OSError:
                        resolved = None
                    inside_root = resolved is not None and (
                        resolved == self._root_resolved or self._root_resolved in resolved.parents
                    )
                    if (inside_root and resolved.is_file()) or path.exists():
                        existing.update(raw + b"\0")
                elif path.is_file():
                    existing.update(raw + b"\0")
            self._existing_paths = existing.digest()
        return self._existing_paths

    def _item_uses_path(self, item, name, path, crates):
        if name == "push-public-hygiene":
            cmd = item.get("command", [])
            if len(cmd) == 2 and cmd[1] == "scripts/check-public-hygiene.py":
                return True
            return path == "scripts/check-public-hygiene.py" or path in self._plan_paths
        if name == "push-python-static":
            filename = path.rsplit("/", 1)[-1]
            if filename in RUFF_OR_IGNORE_CONFIG_FILES:
                return True
            if self._plan_fallback:
                return path.startswith(
                    ("scripts/", "tests/", "clients/nsh/scripts/")
                ) and path.endswith((".py", ".pyi"))
            return path in self._plan_paths
        return check_input(name, path, crates)

    def input_digest(self, item):
        name = item["id"]
        if name not in self.digests:
            digest = hashlib.sha256()
            crates = crate_inputs(name, self.packages)
            for path, raw in self._candidates:
                if self._item_uses_path(item, name, path, crates):
                    entry = self._entry(path, raw)
                    if path in self.unresolved_symlinks:
                        self.unresolved_items.add(name)
                    digest.update(entry)
                    if item.get("requiresComparisonBase"):
                        digest.update(self.index.get(raw, b"untracked\0"))
            if name in {"docs", "journey-registry", "push-guardrails", "push-references"}:
                digest.update(self.tracked)
            if name in {"docs", "push-guardrails", "push-references"}:
                # 非 Markdown 链接与引用校验检查目标存在性，未暂存删除不会改变 Git 清单。
                digest.update(self._existing_paths_digest())
            if name == "workbench-core-boundary":
                digest.update(bytes([self.workbench_exists]))
            self.digests[name] = digest.hexdigest()
        key = [
            name,
            item["command"],
            self.digests[name],
            self.script_fingerprint,
            sys.platform,
            item.get("expectedTests"),
        ]
        if item.get("env"):
            key.append(item["env"])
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
        created = prior.get("createdAt") if isinstance(prior, dict) else None
        valid_ttl = type(created) is int and 0 <= time.time() - created < SHADOW_RECEIPT_TTL
        hit = (
            isinstance(prior, dict)
            and prior.get("status") == "passed"
            and prior.get("inputDigest") == digest
            and prior.get("scriptFingerprint") == self.script_fingerprint
            and prior.get("platform") == sys.platform
            and valid_ttl
        )
        if hit:
            elapsed = prior.get("elapsedMs")
            self._prior_elapsed_ms[path] = (
                elapsed if isinstance(elapsed, int) and elapsed >= 0 else 0
            )
        else:
            self._prior_elapsed_ms.pop(path, None)
        return path, digest, hit

    def can_reuse(self, item, prediction):
        if prediction is None or self.mode != "reuse" or schemas.in_ci():
            return False
        _, _, hit = prediction
        return (
            hit
            and item["id"] in PURE_STATIC_REUSE_ALLOWLIST
            and item["id"] not in self.unresolved_items
            and not item.get("expectedTests")
            and not item.get("journeyEvidence")
        )

    def record(self, prediction, result):
        path, digest, hit = prediction
        passed = result["status"] == "passed"
        reused = bool(result.get("reusedReceipt"))
        if reused and passed:
            prior_ms = self._prior_elapsed_ms.get(path, 0)
            result["shadowReceipt"] = dict(
                mode="reuse",
                inputDigest=digest,
                wouldSkip=True,
                reused=True,
                actualStatus=result["status"],
                falseSkip=False,
                savedMs=prior_ms,
                potentialSavedMs=prior_ms,
            )
            self.summary["evaluated"] += 1
            self.summary["wouldSkipCount"] += 1
            self.summary["reusedCount"] += 1
            self.summary["savedMs"] += prior_ms
            self.summary["potentialSavedMs"] += prior_ms
            return
        saved = result["elapsedMs"] if hit and passed else 0
        result["shadowReceipt"] = dict(
            mode="shadow",
            inputDigest=digest,
            wouldSkip=hit,
            reused=False,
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
            scriptFingerprint=self.script_fingerprint,
            platform=sys.platform,
            status=result["status"],
            headSha=self.head,
            createdAt=int(time.time()),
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


def run_push_test(command, *, cwd, env):
    nextest = command[1] == "nextest"
    package = command[command.index("-p") + 1]
    full = push_test_command(package, nextest)
    if nextest:
        result = subprocess.run(command, cwd=cwd, env=env)
        # nextest 的 NoTestsRun 专用退出码。编译、发现和测试失败不得重试。
        if result.returncode != 4:
            return result
    else:
        result = subprocess.run(command, cwd=cwd, env=env, stdout=subprocess.PIPE)
        print(result.stdout.decode(errors="replace"), end="", flush=True)
        if result.returncode or re.search(
            rb"^test result: ok\. [1-9]\d* passed;", result.stdout, re.M
        ):
            return result
    if command == full:
        print(f"No passing tests in {package}", file=sys.stderr)
        return subprocess.CompletedProcess(command, result.returncode or 1)
    print(f"No matching tests, running full crate: {full}", file=sys.stderr)
    return run_push_test(full, cwd=cwd, env=env)


def run_check(command, *, cwd, env):
    # 隔离验证子进程，避免本机 Trace2 后台消费者在临时仓库清理期间写入 .git。
    env = {**env, "GIT_TRACE2_EVENT": "0"}
    # 仅移除从调用者继承的目录，保留 preflight 为单个 Web 用例分配的隔离路径。
    if env.get("AREAL_HARNESS_HOME") == os.environ.get("AREAL_HARNESS_HOME"):
        env.pop("AREAL_HARNESS_HOME", None)
    if "--test-threads=2" in command and (
        command[:4] == ["cargo", "test", "--locked", "-p"]
        or command[:5] == ["cargo", "nextest", "run", "--locked", "-p"]
    ):
        return run_push_test(command, cwd=cwd, env=env)
    return subprocess.run(command, cwd=cwd, env=env)


PUSH_SCRIPTS = (
    "Makefile",
    ".githooks/pre-push",
    "scripts/git-hooks.py",
    "scripts/pre-review.py",
    "scripts/check-changed.py",
    "scripts/ci-scope.py",
    "scripts/ci-preflight.py",
    "scripts/check-journeys.py",
    "scripts/package.py",
    "scripts/verification.py",
    "scripts/check-fault-isolation-gates.py",
)
PUSH_RECEIPT_TTL = 24 * 60 * 60


def push_identity(root, plan):
    source = plan["source"]
    if (
        schemas.in_ci()
        or plan.get("selectionFallback")
        or plan.get("selectionMode") != "diff"
        or source["headRevision"] != source["sourceRevision"]
        or ci_scope.git(root, "status", "--porcelain", "--untracked-files=normal")
    ):
        return None
    head, tree = ci_scope.git(root, "rev-parse", "HEAD", "HEAD^{tree}").decode().splitlines()
    if head != source["headRevision"]:
        return None
    return dict(
        tree_sha=tree,
        head_sha=head,
        merge_base_sha=source["baseRevision"],
        script_fingerprint=compute_script_fingerprint(root, strict=True),
        platform=sys.platform,
    )


def receipt_matches(path, identity, required):
    try:
        receipt = json.loads(path.read_text())
        if not isinstance(receipt, dict) or any(receipt.get(k) != v for k, v in identity.items()):
            return False
        passed = receipt.get("passed_checks")
        created = receipt.get("created_at")
        return (
            isinstance(receipt.get("base_ref"), str)
            and bool(receipt["base_ref"])
            and type(created) is int
            and 0 <= time.time() - created < PUSH_RECEIPT_TTL
            and isinstance(passed, list)
            and all(isinstance(name, str) for name in passed)
            and required <= set(passed)
        )
    except (OSError, ValueError, RecursionError):
        return False


def receipt_path(root, tree):
    directory = Path(ci_scope.git(root, "rev-parse", "--absolute-git-dir").decode().strip())
    return directory / "areal-verified-push" / (tree + ".json")


def verified_push(root, head, base):
    # 钩子已核对干净 HEAD。只从两端提交计算路径，避免并发抓取期间重复扫描工作区。
    merge_base = ci_scope.git(root, "merge-base", base, head).decode().strip()
    paths = ci_scope.git(root, "diff", "--name-only", "--no-renames", "-z", merge_base, head, "--")
    source = dict(headRevision=head, sourceRevision=head, baseRevision=merge_base)
    plan = ci_scope.build_plan(
        sorted(os.fsdecode(path) for path in paths.split(b"\0") if path),
        source,
        json.loads((root / "clients/gui/scripts/test-manifest.json").read_text()),
        root=root,
    )
    prepare_push(root, plan)
    identity = push_identity(root, plan)
    if identity:
        path = receipt_path(root, identity["tree_sha"])
        required = {item["id"] for item in select_checks(plan, "push", {})}
        if receipt_matches(path, identity, required):
            return path, merge_base, len(required)
    return None


def save_push_receipt(path, identity, base, passed):
    path.parent.mkdir(parents=True, exist_ok=True)
    data = dict(
        **identity, base_ref=base, passed_checks=sorted(passed), created_at=int(time.time())
    )
    with schemas.atomic_output(path) as temporary:
        temporary.write_text(json.dumps(data, sort_keys=True) + "\n")
    print(f"Verified push receipt written: {path} ({len(passed)} checks)", flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True)
    parser.add_argument("--receipt-mode", choices=("shadow", "reuse"), default="reuse")
    parser.add_argument(
        "--no-receipt-reuse",
        "--no-shadow-receipt",
        action="store_true",
        help="禁用纯静态检查回执复用，仅以 shadow 模式观测",
    )
    parser.add_argument("--plan", action="store_true")
    parser.add_argument(
        "--phase", choices=("push", "contracts", "commit", "full"), default="commit"
    )
    parser.add_argument("--failure-report", type=Path, action="append", default=[])
    args = parser.parse_args(argv)
    plan = ci_scope.repository_plan(ROOT, args.base)
    if args.phase == "push":
        prepare_push(ROOT, plan)
    elif args.phase == "contracts":
        add_cache_contract(plan)
        plan["planHash"] = ci_scope.canonical_plan_hash(plan)
    receipt_mode = "shadow" if (args.no_receipt_reuse or schemas.in_ci()) else args.receipt_mode
    identity = None
    if args.phase == "push" and not args.plan and not args.failure_report:
        try:
            identity = push_identity(ROOT, plan)
            if identity:
                path = receipt_path(ROOT, identity["tree_sha"])
                required = {item["id"] for item in select_checks(plan, "push", {})}
                if receipt_mode == "reuse" and receipt_matches(path, identity, required):
                    print(
                        f"Verified push receipt hit: {path} ({len(required)} checks, HEAD {identity['head_sha']})"
                    )
                    return 0
        except OSError as error:
            identity = None
            print(f"Push receipt unavailable: {error}", file=sys.stderr)
    failures = failure_checks(plan, ROOT, args.failure_report)
    selected = select_checks(plan, args.phase, failures)
    if args.phase == "push":
        # 保持依赖顺序，让 <0.2s 的 token 同步、未知结果来源守卫与快速合同先于较慢检查执行。
        early = FAST_CONTRACTS | {"portable:desktop", "portable:ui"}
        selected.sort(
            key=lambda item: (
                item["id"] != "push-nsh-token-sync",
                item["id"] != "push-host-unknown-outcome-sources",
                item["id"] != "desktop-ipc-freeze",
                item["id"] not in early,
            )
        )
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
        shadow = ShadowReceipts(ROOT, plan, selected, mode=receipt_mode)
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
    if receipt_mode == "reuse" and identity and report["status"] in {"passed", "not-applicable"}:
        passed = {result["id"] for result in report["results"] if result["status"] == "passed"}
        try:
            if required <= passed and identity == push_identity(ROOT, plan):
                save_push_receipt(path, identity, args.base, passed)
        except OSError as error:
            print(f"Push receipt unavailable: {error}", file=sys.stderr)
    notify_report(output / "report.json")
    return 0 if report["status"] in {"passed", "not-applicable"} else 1


if __name__ == "__main__":
    try:
        preflight.bootstrap_local_runtime(ROOT)
        raise SystemExit(main())
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
