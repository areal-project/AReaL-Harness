#!/usr/bin/env python3
"""发审前一键快检：按本次改动面自动路由格式化、静态门禁、公开卫生、协议与 GUI 校验。"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
scope = runpy.run_path(str(ROOT / "scripts/ci-scope.py"))
_CHECK_CHANGED_CACHE: dict[Path, object] = {}


def _load_check_changed(root: Path):
    script = (root / "scripts/check-changed.py").resolve()
    cached = _CHECK_CHANGED_CACHE.get(script)
    if cached is not None:
        return cached
    spec = importlib.util.spec_from_file_location("check_changed", script)
    if spec is None or spec.loader is None:
        raise OSError(f"unable to load {script}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    _CHECK_CHANGED_CACHE[script] = module
    return module


def push_covered_steps(root: Path, base: str | None) -> set[str]:
    """仅复用本机实际入选且命令完全匹配的推送检查。计划不可用时保留独立步骤。"""
    if not base or not (root / "scripts/check-changed.py").is_file():
        return set()
    try:
        check_changed = _load_check_changed(root)
        plan = check_changed.ci_scope.repository_plan(root, base)
        check_changed.prepare_push(root, plan)
        commands = {
            item["id"]: item["command"]
            for item in check_changed.select_checks(plan, "push", {})
            if sys.platform in item["platforms"]
        }
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError):
        return set()
    covered = set()
    if any(
        commands.get(key) == check_changed.nsh_push_command()
        for key in ("push-smoke:nsh", "push-smoke:nsh-visual")
    ):
        covered.add("nsh-smoke")
    # Make 目标本身变动时，同名命令不能证明仍覆盖独立检查。
    if "Makefile" in plan["paths"]:
        return covered
    rust_lint = commands.get("rust-lint")
    if rust_lint == ["make", "lint"]:
        covered.add("rust-clippy")
    elif rust_lint:
        rust_crates = {
            name
            for path in plan.get("paths", ())
            if (path.endswith(".rs") or path.endswith("Cargo.toml"))
            and (name := crate_name_for_path(root, path)) is not None
        }
        if rust_crates and check_changed.clippy_covers_test_targets(plan, rust_crates):
            covered.add("rust-clippy")
    if commands.get("format") == ["make", "fmt-check"]:
        covered.add("rust-fmt")
    if commands.get("docs") == ["python3", "scripts/check-docs.py"]:
        covered.add("docs-check")
    if commands.get("push-references") == ["python3", "scripts/check-references.py"]:
        covered.add("check-references")
    if commands.get("push-public-hygiene") == ["python3", "scripts/check-public-hygiene.py"]:
        covered.add("public-hygiene")
    if commands.get("push-guardrails") == [
        "make",
        "check-refs",
        "check-transitional",
        "check-rust-size",
        "check-public-hygiene",
    ]:
        covered.update({"check-references", "check-transitional", "rust-size", "public-hygiene"})
    return covered


PROTOCOL_TRIGGERS = (
    "core/host-protocol/",
    "scripts/generate-host-protocol.py",
    "schemas/areal-host-protocol-v1.json",
    "core/host/src/gateway/control.rs",
    "core/host/src/remote_commands.rs",
    "clients/gui/packages/workbench/client/desktop-contract.ts",
    "clients/gui/packages/workbench/client/desktop-contract/",
)

DOC_PREFIXES = ("docs/",)
# 与 scripts/check-docs.py 保持一致，覆盖仓库实际中英文根文档及任意 Markdown 文件。
DOC_FILES = frozenset(
    {
        "README.md",
        "README.en.md",
        "CONTRIBUTING.md",
        "CONTRIBUTING.en.md",
        "PRODUCT.md",
        "PRODUCT.en.md",
        "SECURITY.md",
        "SECURITY.en.md",
    }
)

CARGO_PKG_NAME_RE = re.compile(r'^\s*name\s*=\s*"([^"]+)"', re.MULTILINE)
NSH_EXTERNAL_VISUAL_PREFIXES = ("design/tokens/", "packages/ui-tokens/")
NSH_EXTERNAL_VISUAL_EXACT = frozenset(
    {"clients/gui/scripts/sync-nsh-tokens.mjs", "scripts/sync-nsh-tokens.mjs"}
)
NSH_NON_VISUAL_TEST_PREFIXES = ("clients/client-ts/", "clients/nsh/tests/unit/")
# 仅封闭白名单内已审计零可见文案的纯协议/状态文件与纯单测可跳过重型视觉矩阵；未知模块与含文案文件一律全量跑。
NSH_NON_VISUAL_EXACT = frozenset(
    (
        "clients/nsh/tests/localHostTransport.test.mjs clients/nsh/shared/commandIdentity.ts "
        "clients/nsh/shared/managementHost.ts clients/nsh/shared/scopedAsync.ts "
        "clients/nsh/shared/scopedOperationLedger.ts clients/nsh/shared/terminalDrain.ts "
        "clients/nsh/transports/hostStopMonitor.ts clients/client-ts/src/command-identity/index.ts "
        "clients/client-ts/src/composer-session/index.ts clients/client-ts/src/composer-session/outbox.ts "
        "clients/client-ts/src/composer-session/receipt.ts clients/client-ts/src/composer-session/recovery.ts "
        "clients/client-ts/src/composer-session/session.ts clients/client-ts/src/host-errors/index.ts "
        "clients/client-ts/src/host-errors/transport.ts clients/client-ts/src/model-catalog/index.ts "
        "clients/client-ts/src/model-selection/index.ts clients/client-ts/src/side-chat-session/side-chat-session.ts"
    ).split()
)


def _is_nsh_external_visual(path: str) -> bool:
    return path in NSH_EXTERNAL_VISUAL_EXACT or path.startswith(NSH_EXTERNAL_VISUAL_PREFIXES)


def needs_nsh_visual(changed: list[str]) -> bool:
    """仅封闭白名单内已证明零可见文案的纯协议/状态文件与单测可跳过视觉矩阵；未知文件、含文案辅助、共享 token 与空范围均默认完整视觉覆盖。"""
    if not changed:
        return True
    for p in changed:
        if _is_nsh_external_visual(p):
            return True
        if not p.startswith(("clients/nsh/", "clients/client-ts/")) or p.lower().endswith(".md"):
            continue
        is_unit = p.startswith(NSH_NON_VISUAL_TEST_PREFIXES) and p.lower().endswith(
            (".test.ts", ".spec.ts")
        )
        if p not in NSH_NON_VISUAL_EXACT and not is_unit:
            return True
    return False


def _verification_env(overrides: dict[str, str] | None = None) -> dict[str, str]:
    return {**os.environ, **(overrides or {}), "GIT_TRACE2_EVENT": "0"}


def _git_lines(root: Path, *args: str) -> list[str]:
    proc = subprocess.run(
        ["git", *args],
        cwd=root,
        env=_verification_env(),
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        detail = proc.stderr.strip() or proc.stdout.strip() or f"exit {proc.returncode}"
        raise RuntimeError(f"git {' '.join(args)} failed: {detail}")
    stdout = proc.stdout or ""
    if "-z" in args:
        return [path for path in stdout.split("\0") if path]
    return [line.strip() for line in stdout.splitlines() if line.strip()]


def detect_default_base(root: Path) -> str | None:
    env = _verification_env()
    configured = subprocess.run(
        ["git", "config", "--get", "areal.ciBase"],
        cwd=root,
        env=env,
        text=True,
        capture_output=True,
    )
    ci_base = (configured.stdout or "").strip() if configured.returncode == 0 else None
    for ref in (ci_base, "@{upstream}", "origin/main", "upstream-readonly/main", "main"):
        if not ref:
            continue
        proc = subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", "--end-of-options", f"{ref}^{{commit}}"],
            cwd=root,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if proc.returncode == 0:
            return ref
    return None


def resolve_design_base(root: Path, base: str | None = None) -> str | None:
    resolved_base = base if base is not None else detect_default_base(root)
    if not resolved_base:
        return None
    try:
        lines = _git_lines(root, "merge-base", resolved_base, "HEAD")
    except RuntimeError:
        return None
    return lines[0] if lines else None


def collect_changed_files(root: Path, base: str | None = None) -> list[str]:
    changed: set[str] = set()
    # 未暂存、已暂存与未跟踪的新文件
    changed.update(_git_lines(root, "diff", "--no-renames", "--name-only", "-z"))
    changed.update(_git_lines(root, "diff", "--cached", "--no-renames", "--name-only", "-z"))
    changed.update(_git_lines(root, "ls-files", "--others", "--exclude-standard", "-z"))
    resolved_base = base if base is not None else detect_default_base(root)
    if not resolved_base:
        raise RuntimeError(
            "unable to resolve default git base ref; pass --base <ref> or --files <paths>"
        )
    # 先校验基线提交可达，避免拼错 --base 或浅克隆缺少基线时静默退化为零变更。
    _git_lines(root, "rev-parse", "--verify", f"{resolved_base}^{{commit}}")
    changed.update(
        _git_lines(root, "diff", "--no-renames", "--name-only", "-z", f"{resolved_base}...HEAD")
    )
    return sorted(changed)


def production_source(path: str) -> bool:
    file = Path(path)
    return (
        path.startswith(("core/", "runtime/", "clients/", "scripts/"))
        and file.suffix
        in {".rs", ".py", ".sh", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".swift", ".css"}
        and {
            "test",
            "tests",
            "__tests__",
            "fixture",
            "fixtures",
            "__fixtures__",
            "docs",
            "generated",
        }.isdisjoint(file.parts)
        and not re.search(r"(?:^|[._-])(?:tests?|spec|fixtures?)(?:[._-]|$)", file.stem)
    )


def comment_violation(path: str, line: str) -> str | None:
    if not production_source(path):
        return None
    if path.endswith(".rs") and re.match(r"\s*#!?\[allow\(", line):
        if not re.search(r'\breason\s*=\s*"\s*[^"\s]', line):
            return "allow requires reason = ..."
        return None
    # Ignore quoted examples and URLs before looking for a trailing comment.
    code = re.sub(r""""(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`""", "_", line)
    marker = r"#" if path.endswith((".py", ".sh")) else r"//|/\*"
    match = re.search(marker, code)
    if not match:
        return None
    comment = code[match.end() :].removesuffix("*/").strip()
    if re.match(r"(?:={3,}|-{3,})", comment):
        return "section banner"
    if re.search(
        r"\b(?:PR-\d+|(?:Wave|Phase)\s+\d+)\b"
        r"|(?<![#\w-])(?=[a-f0-9]*[a-f])(?=[a-f0-9]*\d)[a-f0-9]{7,40}(?![\w-])",
        comment,
    ):
        return "describe the current constraint instead of change history"
    if re.match(r"(?:eslint|oxlint)-disable\b", comment) and not re.search(r"\s--\s+\S", comment):
        return "lint suppression requires -- reason"
    if re.fullmatch(r"@ts-ignore[\s:-]*", comment):
        return "@ts-ignore requires an explanation"
    if re.match(r"(?i)noqa\b(?!\s*:\s*[a-z]+\d+)", comment):
        return "noqa requires a rule code"
    return None


def review_comments(root: Path, base: str, changed: list[str]) -> list[str]:
    paths = {
        p
        for p in changed
        if production_source(p) and (root / p).is_file() and not (root / p).is_symlink()
    }
    if not paths:
        return []
    errors = []
    # Zero-context hunk ranges refer to the worktree, including staged edits.
    diff = _git_lines(
        root,
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--dst-prefix=b/",
        "-U0",
        base,
        "--",
        *sorted(paths),
    )
    untracked = _git_lines(root, "ls-files", "--others", "--exclude-standard", "-z", "--", *paths)
    additions: dict[str, list[int]] = {path: [] for path in untracked}
    path = ""
    for line in diff:
        if line.startswith("+++ b/"):
            path = line[6:]
        elif hunk := re.match(r"@@ -[0-9,]+ \+(\d+)(?:,(\d+))? @@", line):
            start = int(hunk[1])
            additions.setdefault(path, []).extend(range(start, start + int(hunk[2] or 1)))
    for path, numbers in additions.items():
        if path not in paths:
            continue
        lines = (root / path).read_text().splitlines()
        for number in range(1, len(lines) + 1) if path in untracked else numbers:
            line = lines[number - 1]
            if line.lstrip().startswith(("#[allow(", "#![allow(")) and ")]" not in line:
                line = " ".join(lines[number - 1 :]).partition(")]")[0]
            if issue := comment_violation(path, line):
                errors.append(f"{path}:{number}: {issue}")
    return errors


def crate_name_for_path(root: Path, rel_path: str) -> str | None:
    current = (root / rel_path).parent
    root_resolved = root.resolve()
    while True:
        manifest = current / "Cargo.toml"
        if manifest.is_file():
            text = manifest.read_text(encoding="utf-8", errors="ignore")
            # 独立声明 [workspace] 的子包（如实验性 NSH 扩展）不属于根目录 Cargo workspace，
            # 不能传给根目录 `cargo clippy -p`。
            if current.resolve() != root_resolved and re.search(
                r"^\s*\[workspace\]", text, re.MULTILINE
            ):
                return None
            if "[package]" in text:
                section = text.split("[package]", 1)[1].split("\n[", 1)[0]
                match = CARGO_PKG_NAME_RE.search(section)
                if match:
                    return match.group(1)
        if current.resolve() == root_resolved or current.parent == current:
            break
        current = current.parent
    return None


def build_steps(
    root: Path,
    changed: list[str],
    *,
    scoped_files: bool = False,
    base: str | None = None,
) -> list[dict[str, object]]:
    steps: list[dict[str, object]] = [
        {
            "id": "public-hygiene",
            "cmd": [sys.executable, "scripts/check-public-hygiene.py"],
        }
    ]
    base_cache: list[str | None] = []

    def comparison_base() -> str | None:
        if not base_cache:
            base_cache.append(resolve_design_base(root, base))
        return base_cache[0]

    soak = {"scripts/host-release-soak.mjs", "scripts/tests/test_host_release_soak.mjs"}
    if soak.intersection(changed):
        steps.append({"id": "host-release-soak-test", "cmd": ["make", "host-release-soak-test"]})

    canary = {"scripts/host-canary-sweep.mjs", "scripts/tests/test_host_canary_sweep.mjs"}
    if canary.intersection(changed):
        steps.append({"id": "host-canary-sweep-test", "cmd": ["make", "host-canary-sweep-test"]})

    local_package = {
        "scripts/package-nsh-local.mjs",
        "scripts/nsh-fast-pack.mjs",
        "scripts/nsh-local-cache.mjs",
        "scripts/nsh-pack-cargo.py",
        "scripts/nsh-pack-resources.mjs",
        "scripts/tests/test_package_nsh_local.mjs",
    }
    if local_package.intersection(changed):
        steps.append({"id": "package-nsh-local-test", "cmd": ["make", "package-nsh-local-test"]})

    assembly = {"scripts/assemble-nsh-release.mjs", "scripts/tests/test_assemble_nsh_release.mjs"}
    if assembly.intersection(changed):
        steps.append({"id": "nsh-release-test", "cmd": ["make", "nsh-release-test"]})

    sync_tokens = {"scripts/sync-nsh-tokens.mjs", "scripts/tests/test_sync_nsh_tokens.mjs"}
    if sync_tokens.intersection(changed):
        steps.append(
            {
                "id": "sync-nsh-tokens-test",
                "cmd": ["node", "--test", "scripts/tests/test_sync_nsh_tokens.mjs"],
            }
        )

    domain_contract = {
        "scripts/verify-domain-contract.mjs",
        "scripts/tests/test_verify_domain_contract.mjs",
    }
    if domain_contract.intersection(changed):
        steps.append(
            {
                "id": "verify-domain-contract-test",
                "cmd": ["node", "--test", "scripts/tests/test_verify_domain_contract.mjs"],
            }
        )

    rust_files = [p for p in changed if p.endswith(".rs") or p.endswith("Cargo.toml")]
    gui_files = [
        p
        for p in changed
        if p.startswith(("clients/gui/", "packages/ui-tokens/", "packages/browser-automation/"))
    ]
    nsh_files = [p for p in changed if p.startswith("clients/nsh/")]
    py_files = [
        p
        for p in changed
        if p.endswith(".py")
        and (p.startswith("scripts/") or p.startswith("tests/"))
        and (root / p).is_file()
    ]
    protocol_touched = any(
        p == trigger or (trigger.endswith("/") and p.startswith(trigger))
        for p in changed
        for trigger in PROTOCOL_TRIGGERS
    )
    docs_touched = any(
        p in DOC_FILES or p.endswith(".md") or any(p.startswith(prefix) for prefix in DOC_PREFIXES)
        for p in changed
    )

    if any(p in {"README.md", "README.en.md"} or p.startswith("website/") for p in changed):
        # check.mjs 同时读取 dist/client 和根 README，必须先构建当前源码。
        steps.append({"id": "website-build", "cmd": ["npm", "--prefix", "website", "run", "build"]})
        steps.append({"id": "website", "cmd": ["node", "website/scripts/check.mjs"]})

    freeze_inputs = {
        "clients/gui/health-baseline.json",
        "clients/gui/scripts/check-desktop-ipc-freeze.cjs",
    }
    if protocol_touched or any(
        p in freeze_inputs or p.startswith("clients/gui/packages/workbench/client/")
        for p in changed
    ):
        comparison = comparison_base()
        if not comparison:
            raise RuntimeError("desktop-ipc-freeze needs a comparison base; pass --base <ref>")
        steps.append(
            {
                "id": "desktop-ipc-freeze",
                "cmd": [
                    "node",
                    "clients/gui/scripts/check-desktop-ipc-freeze.cjs",
                    "--base",
                    comparison,
                ],
            }
        )

    if changed:
        for name in ("check-transitional", "check-references", "check-fault-isolation-gates"):
            steps.append({"id": name, "cmd": [sys.executable, f"scripts/{name}.py"]})

    if selected := scope["gate_delta_paths"](changed):
        comparison = comparison_base()
        if not comparison:
            raise RuntimeError("gate-delta needs a comparison base; pass --base <ref>")
        steps.append(
            {
                "id": "gate-delta",
                "cmd": [
                    sys.executable,
                    "scripts/check-gate-delta.py",
                    "--base",
                    comparison,
                    "--files",
                    *selected,
                ],
            }
        )

    if changed and (
        oracle_paths := scope["oracle_escalation_paths"](root, changed, base=comparison_base())
    ):
        for step in steps:
            if step["id"] == "gate-delta":
                step["cmd"].insert(2, "--no-oracle")
        cmd = [sys.executable, "scripts/check-oracle-escalation.py", "--validate-manifest"]
        if comparison := comparison_base():
            cmd.extend(["--base", comparison])
        steps.append({"id": "oracle-escalation", "cmd": [*cmd, "--files", *oracle_paths]})

    if protocol_touched:
        steps.append({"id": "host-protocol-fast", "cmd": ["make", "host-protocol-fast"]})

    if rust_files:
        existing_rs = [p for p in rust_files if p.endswith(".rs") and (root / p).is_file()]
        if scoped_files:
            if existing_rs:
                steps.append(
                    {
                        "id": "rust-fmt",
                        "cmd": ["rustfmt", "--edition", "2024", "--check", *existing_rs],
                    }
                )
        else:
            steps.append({"id": "rust-fmt", "cmd": ["cargo", "fmt", "--all", "--", "--check"]})
        crates = sorted(
            {name for p in rust_files if (name := crate_name_for_path(root, p)) is not None}
        )
        if crates:
            clippy_cmd = ["cargo", "clippy", "--locked"]
            for crate in crates:
                clippy_cmd.extend(["-p", crate])
            clippy_cmd.extend(["--tests", "--", "-D", "warnings"])
            steps.append({"id": "rust-clippy", "cmd": clippy_cmd})
        steps.append({"id": "rust-size", "cmd": [sys.executable, "scripts/check-rust-size.py"]})

    if sys.platform == "darwin" and any(p.startswith("clients/client-transport/") for p in changed):
        uds = "--locked -p areal-client-transport --no-default-features --features uds".split()
        lint = ["cargo", "clippy", *uds, "--tests", "--", "-D", "warnings"]
        steps.append({"id": "uds-clippy", "cmd": lint})
        steps.append({"id": "uds-test", "cmd": ["cargo", "test", *uds]})

    if scope["needs_gui_manifest_fast"](changed):
        steps.append({"id": "gui-manifest-fast", "cmd": ["make", "gui-manifest-fast"]})
    elif gui_files:
        steps.append(
            {
                "id": "gui-build-graph",
                "cmd": ["node", "clients/gui/scripts/test-manifest.mjs", "--build-graph"],
            }
        )

    journeys = scope["select_journeys"](gui_files) if gui_files else []
    if "reading-continuity" in journeys:
        steps.append(
            {
                "id": "reading-continuity",
                "cmd": ["node", "--test", "clients/gui/scripts/reading-stream-p0.test.mjs"],
            }
        )

    for journey, script in (
        ("layout-physics", "test:cockpit-layout"),
        ("shell-transitions", "test:navigation-cache"),
        ("plugin-detail-geometry", "test:plugin-detail-geometry"),
    ):
        if journey in journeys:
            steps.append({"id": journey, "cmd": ["pnpm", "--dir", "clients/gui", "run", script]})

    if gui_files:
        steps.append(
            {
                "id": "popup-anchor-lint",
                "cmd": ["node", "clients/gui/scripts/popup-anchor-lint.mjs"],
            }
        )
        # vp 不接受 ..，且工作区外不继承 generated 与 Markdown 格式豁免。生成文件由生成器逐字节核对。
        for package in ("ui-tokens", "browser-automation"):
            if not any(p.startswith(f"packages/{package}/") for p in gui_files):
                continue
            steps.append(
                {
                    "id": f"{package}-check",
                    "cmd": [
                        "pnpm",
                        "--dir",
                        "clients/gui",
                        "--filter",
                        f"@areal/{package}",
                        "check",
                    ],
                }
            )
        gui_rel = [
            str(root / p) if p.startswith("packages/") else p.removeprefix("clients/gui/")
            for p in gui_files
            if (root / p).is_file()
            and not p.startswith("packages/ui-tokens/src/generated/")
            and p != "packages/ui-tokens/token-reference.md"
        ]
        if gui_rel:
            steps.append(
                {
                    "id": "gui-vp-check",
                    "cmd": [
                        "pnpm",
                        "--dir",
                        "clients/gui",
                        "exec",
                        "vp",
                        "check",
                        "--no-error-on-unmatched-pattern",
                        *gui_rel,
                    ],
                }
            )
        steps.append(
            {"id": "gui-copy-budget", "cmd": ["node", "clients/gui/scripts/copy-budget.mjs"]}
        )
        steps.append(
            {"id": "gui-ui-honesty", "cmd": ["node", "clients/gui/scripts/ui-honesty-lint.mjs"]}
        )
        gui_ui_touched = any(
            p.startswith("clients/gui/renderer/src/")
            or p.startswith(
                (
                    "clients/gui/packages/ui-web/",
                    "clients/gui/packages/harness-ui/",
                    "clients/gui/packages/ui-contracts/",
                    "packages/ui-tokens/",
                )
            )
            for p in gui_files
        )
        if gui_ui_touched:
            steps.append(
                {
                    "id": "gui-verify-i18n",
                    "cmd": ["node", "clients/gui/scripts/verify-i18n.mjs"],
                }
            )
            design_audit_step: dict[str, object] = {
                "id": "gui-design-system-audit",
                "cmd": ["node", "clients/gui/scripts/design-system-audit.mjs"],
            }
            design_base = comparison_base()
            if design_base:
                design_audit_step["env"] = {"AREAL_DESIGN_BASE": design_base}
            steps.append(design_audit_step)
            steps.append(
                {
                    "id": "gui-terms-lint",
                    "cmd": ["node", "clients/gui/scripts/terms-lint.mjs"],
                }
            )

    nsh_version_touched = bool(nsh_files) or any(
        p
        in {
            "scripts/check-nsh-macos.sh",
            ".github/workflows/nsh.yml",
            "scripts/check-nsh-version.py",
        }
        for p in changed
    )
    if nsh_version_touched and (root / "scripts/check-nsh-version.py").is_file():
        steps.append(
            {"id": "check-nsh-version", "cmd": [sys.executable, "scripts/check-nsh-version.py"]}
        )

    nsh_force_full = os.environ.get("AREAL_NSH_FULL_VISUAL") == "1"
    if (
        nsh_files
        or any(p.startswith("clients/client-ts/") or _is_nsh_external_visual(p) for p in changed)
    ) and (root / "clients/nsh/scripts/smoke.sh").is_file():
        smoke_cmd = ["bash", "clients/nsh/scripts/smoke.sh"]
        if not nsh_force_full and not needs_nsh_visual(changed):
            smoke_cmd.append("--skip-visual")
        steps.append({"id": "nsh-smoke", "cmd": smoke_cmd})

    if py_files:
        steps.append(
            {
                "id": "python-ruff-check",
                "cmd": [
                    "uv",
                    "run",
                    "--locked",
                    "--only-group",
                    "dev",
                    "ruff",
                    "check",
                    "--extend-select",
                    "RUF100",
                    *py_files,
                ],
            }
        )
        steps.append(
            {
                "id": "python-ruff-format",
                "cmd": [
                    "uv",
                    "run",
                    "--locked",
                    "--only-group",
                    "dev",
                    "ruff",
                    "format",
                    "--check",
                    *py_files,
                ],
            }
        )

    if docs_touched:
        steps.append({"id": "docs-check", "cmd": [sys.executable, "scripts/check-docs.py"]})

    return steps


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", help="Base git ref used to compute branch diff.")
    parser.add_argument("--files", nargs="*", help="Explicit relative paths instead of git diff.")
    parser.add_argument(
        "--plan", action="store_true", help="Print selected steps as JSON without running them."
    )
    args = parser.parse_args(argv)

    try:
        base = args.base
        if args.files is None:
            base = base or detect_default_base(ROOT)
            changed = collect_changed_files(ROOT, base)
            if not changed:
                raise RuntimeError(
                    "no changed files detected against base ref; pass --base <ref> or --files <paths>"
                )
        else:
            raw_files = [p.strip() for p in args.files]
            if not raw_files or any(not p for p in raw_files):
                raise RuntimeError("--files requires non-empty relative paths")
            changed = sorted(raw_files)
        steps = build_steps(ROOT, changed, scoped_files=args.files is not None, base=base)
        if args.files is None:
            # 分支快检与直接推送共用冒烟范围，--files 定向验收保留按文件判定的视觉覆盖。
            if any(path.startswith("clients/nsh/") for path in changed):
                for step in steps:
                    if step["id"] == "nsh-smoke":
                        step["cmd"] = _load_check_changed(ROOT).nsh_push_command()
            # 仅完整、干净的分支验收可签发推送回执。未提交的调试保留快速合同。
            phase = (
                "contracts"
                if _git_lines(ROOT, "status", "--porcelain", "--untracked-files=normal")
                else "push"
            )
            steps = [step for step in steps if step["id"] != "gui-manifest-fast"]
            if phase == "push":
                covered = push_covered_steps(ROOT, base)
                steps = [step for step in steps if step["id"] not in covered]
            steps.append(
                {
                    "id": f"check-changed-{phase}",
                    "cmd": [
                        sys.executable,
                        "scripts/check-changed.py",
                        "--base",
                        base,
                        "--phase",
                        phase,
                    ],
                }
            )
    except RuntimeError as error:
        print(f"[pre-review] ERROR: {error}", file=sys.stderr)
        return 2

    if args.plan:
        print(json.dumps({"changed": changed, "steps": steps}, ensure_ascii=False, indent=2))
        return 0

    if comparison := resolve_design_base(ROOT, base):
        issues = review_comments(ROOT, comparison, changed)
        if issues:
            print(*issues, sep="\n", file=sys.stderr)
            return 1

    schemas_path = ROOT / "scripts/desktop-schemas.py"
    if schemas_path.is_file():
        runpy.run_path(str(schemas_path))["configure_local_sccache"](ROOT)

    for step in steps:
        cmd = [str(part) for part in step["cmd"]]
        env = _verification_env(step.get("env"))
        print(f"[pre-review] {step['id']}: {' '.join(cmd)}", flush=True)
        result = subprocess.run(cmd, cwd=ROOT, env=env, check=False)
        if result.returncode != 0:
            print(
                f"[pre-review] FAILED at {step['id']} (exit {result.returncode})", file=sys.stderr
            )
            return result.returncode

    print(f"[pre-review] passed ({len(steps)} checks for {len(changed)} changed files)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
