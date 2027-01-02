"""每个 PR 运行稳定门禁；只对适用路径执行昂贵矩阵。"""

import fnmatch
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import tomllib

ROOT = Path(__file__).resolve().parents[1]
JOURNEY_MANIFEST = ROOT / "clients/gui/scripts/journey-manifest.json"
spec = importlib.util.spec_from_file_location(
    "journey_registry", ROOT / "scripts/check-journeys.py"
)
journey_registry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(journey_registry)
_ORACLE_MOD = None
CARGO_FILES = {"Cargo.toml", "Cargo.lock"}
GUI_WORKSPACE_PREFIXES = (
    "clients/gui/",
    "clients/client-ts/",
    "packages/ui-tokens/",
    "packages/browser-automation/",
)
SCOPES = {
    "gui": [
        "design/**",
        "services/remote-relay/**",
        "services/workbench/**",
        "clients/gui/**",
        "clients/client-ts/**",
        "clients/cli/**",
        "clients/tui/**",
        "clients/client-transport/**",
        "packages/browser-automation/**",
        "packages/ui-tokens/**",
        "core/**",
        "runtime/**",
        "schemas/**",
        "examples/plugin-marketplace/**",
        "Cargo.*",
        "rust-toolchain.toml",
        "Makefile",
        "scripts/**",
        ".github/workflows/**",
        ".githooks/**",
        ".node-version",
        "pyproject.toml",
        "uv.lock",
    ],
    "verify": [
        "clients/cli/**",
        "skills/**",
        "tests/e2e/**",
        "tests/perf/**",
        "tests/support/**",
        "examples/telemetry/**",
        "examples/tool-profiles/**",
        ".dockerignore",
    ],
    "nsh": [
        "clients/nsh/**",
    ],
    "release": [
        "design/tokens/**",
        "services/workbench/**",
        "clients/gui/**",
        "clients/client-ts/**",
        "clients/cli/**",
        "clients/tui/**",
        "clients/client-transport/**",
        "clients/nsh/**",
        "packages/browser-automation/**",
        "packages/ui-tokens/**",
        "core/**",
        "runtime/**",
        "schemas/**",
        "skills/**",
        "Cargo.*",
        "rust-toolchain.toml",
        "Makefile",
        "scripts/**",
        "tests/fixtures/**",
        "package*.json",
        "upstream/**",
        ".github/workflows/**",
        ".node-version",
        "pyproject.toml",
        "uv.lock",
    ],
}


WORKFLOW_GROUPS = {
    "gui": {
        "gui-health",
        "gui-portable-build",
        "gui-portable",
        "gui-unit",
        "gui-browser",
        "gui-web-core-build",
        "gui-web-core",
        "linux-core-contracts",
        "relay",
        "gui-build",
        "core-contracts",
        "gui-native-checks",
        "smoke",
    },
    "verify": {
        "early",
        "host-protocol",
        "nsh-typecheck",
        "verify",
        "verify-build",
        "verify-native-schema",
        "verify-doc-tests",
        "verify-tests",
        "verify-integration",
        "relay-domains",
        "native",
        "container",
        "audit",
    },
}
JOB_GROUPS = {
    "gui": {
        "scope": None,
        "gui-health": {"gui-health"},
        "gui-linux-build": {"gui-portable-build"},
        "gui-portable": {"gui-portable"},
        "gui-unit": {"gui-unit"},
        "gui-browser": {"gui-browser"},
        "gui-linux-core-build": {"gui-web-core-build"},
        "gui-web-core": {"gui-web-core"},
        "linux-core-contracts": {"linux-core-contracts"},
        "relay-contracts": {"relay"},
        "gui": {"gui-build"},
        "core-contracts": {"core-contracts", "gui-native-checks"},
        "smoke": {"smoke", "core-contracts", "gui-native-checks"},
    },
    "verify": {
        "plan": None,
        "host-protocol": {"host-protocol"},
        "nsh-typecheck": {"nsh-typecheck"},
        "host": {"early", "verify"},
        "linux-rust-build": {"verify-build", "gui-web-core-build"},
        "linux-nextest-build": {"verify-tests", "verify-doc-tests"},
        "linux-native-schema-build": {"verify-native-schema"},
        "rust-tests": {"verify-tests"},
        "linux-integration": {"verify-integration"},
        "linux-integration-extended": {"verify-integration"},
        "domain-relay-contracts": {"relay-domains"},
        "native-macos": {"native"},
        "container": {"container"},
        "container-full": {"container"},
        "dependencies": {"audit"},
    },
}
# ci.yml 统一执行自动化 Verify 与 Linux GUI 时的 GUI gate 作业表：
# 共享 plan 与唯一 Linux Core 生产者 linux-rust-build，不含仅限 gui.yml workflow_dispatch 的 macOS 作业。
UNIFIED_GUI_JOB_GROUPS = {
    "plan": None,
    "gui-health": {"gui-health"},
    "gui-linux-build": {"gui-portable-build"},
    "gui-portable": {"gui-portable"},
    "gui-unit": {"gui-unit"},
    "gui-browser": {"gui-browser"},
    "linux-rust-build": {"verify-build", "gui-web-core-build"},
    "gui-web-core": {"gui-web-core"},
    "linux-core-contracts": {"linux-core-contracts"},
    "relay-contracts": {"relay"},
}
# 经 main 分支 workflow_dispatch qualification=linux-web-core（run 46993138264 与 47046691776）
# 连续 10/10 通过，正式从 macOS smoke 分片迁入 Linux 必选门禁的零 Electron 真实 Host/Core 旅程。
QUALIFIED_LINUX_WEB_CORE_SCRIPTS = frozenset(
    {
        "test:queue",
        "test:conversation-derivation",
        "test:model-selection-core",
        "test:model-selection-defaults",
        "test:ux-journeys",
        "test:connection-recovery",
        "test:web-journeys",
    }
)
CI_PLATFORMS = {
    group: (
        "darwin"
        if group in {"native", "gui-build", "core-contracts", "gui-native-checks", "smoke"}
        else "linux"
    )
    for group in set().union(*WORKFLOW_GROUPS.values())
}

# 按金丝雀实测结果拆分按二进制过滤的三份 nextest 归档（engine / host / runtime），
# 对 areal-engine 采用 hash:1/4..4/4、对 host 组采用 hash:1/2..2/2 均匀打散慢测试，
# 覆盖除 areal-runtime-exec-native 外的全部可移植 crate。
RUST_TEST_SHARDS = [
    {
        "shard": "engine-1",
        "id": "rust-tests:engine-1",
        "packages": ["areal-engine"],
        "partition": "hash:1/4",
        "archive": "engine",
        "archive_file": "target/ci/engine-tests.tar.zst",
    },
    {
        "shard": "engine-2",
        "id": "rust-tests:engine-2",
        "packages": ["areal-engine"],
        "partition": "hash:2/4",
        "archive": "engine",
        "archive_file": "target/ci/engine-tests.tar.zst",
    },
    {
        "shard": "engine-3",
        "id": "rust-tests:engine-3",
        "packages": ["areal-engine"],
        "partition": "hash:3/4",
        "archive": "engine",
        "archive_file": "target/ci/engine-tests.tar.zst",
    },
    {
        "shard": "engine-4",
        "id": "rust-tests:engine-4",
        "packages": ["areal-engine"],
        "partition": "hash:4/4",
        "archive": "engine",
        "archive_file": "target/ci/engine-tests.tar.zst",
    },
    {
        "shard": "host-1",
        "id": "rust-tests:host-1",
        "packages": ["areal-host", "areal-app-server", "areal-server", "areal-cli", "areal-tui"],
        "partition": "hash:1/2",
        "archive": "host",
        "archive_file": "target/ci/host-tests.tar.zst",
    },
    {
        "shard": "host-2",
        "id": "rust-tests:host-2",
        "packages": ["areal-host", "areal-app-server", "areal-server", "areal-cli", "areal-tui"],
        "partition": "hash:2/2",
        "archive": "host",
        "archive_file": "target/ci/host-tests.tar.zst",
    },
    {
        "shard": "runtime",
        "id": "rust-tests:runtime",
        "packages": [
            "areal-config",
            "areal-protocol",
            "areal-host-protocol",
            "areal-client-transport",
            "areal-plugins",
            "areal-mcp",
            "areal-trajectory",
            "areal-http",
            "areal-local-service",
            "areal-runtime-protocol",
            "areal-runtime-host-tools",
            "areal-runtime-client",
            "areal-runtime-supervisor",
            "areal-runtime",
            "areal-runtime-fs",
        ],
        "archive": "runtime",
        "archive_file": "target/ci/runtime-tests.tar.zst",
    },
]
PORTABLE_RUST_PACKAGES = frozenset(
    package for shard in RUST_TEST_SHARDS for package in shard["packages"]
)
ALL_RUST_TEST_SHARD_NAMES = frozenset(shard["shard"] for shard in RUST_TEST_SHARDS)
NEXTEST_ARCHIVE_ORDER = ("engine", "host", "runtime")
NEXTEST_ARCHIVE_FILES = {
    "engine": "target/ci/engine-tests.tar.zst",
    "host": "target/ci/host-tests.tar.zst",
    "runtime": "target/ci/runtime-tests.tar.zst",
}
NEXTEST_ARCHIVE_DEFAULT_PACKAGES = {
    archive: tuple(
        dict.fromkeys(
            pkg
            for shard in RUST_TEST_SHARDS
            if shard["archive"] == archive
            for pkg in shard["packages"]
        )
    )
    for archive in NEXTEST_ARCHIVE_ORDER
}
_NEXTEST_FILTER_PACKAGE_RE = re.compile(r"package\(([^)]+)\)")

# 跨平台 Harness / Desktop API / Workgroup / Replay 集成拆为三片在 Linux 原生 bwrap 环境并行执行。
LINUX_INTEGRATION_SHARDS = [
    {
        "shard": "core",
        "id": "linux-integration:core",
        "command": ["make", "-k", "-j2", "harness-smoke-core", "workgroup-smoke"],
        "items": ["launcher", "core-smoke", "linux-integration:core"],
    },
    {
        "shard": "extended",
        "id": "linux-integration:extended",
        "command": [
            "make",
            "-k",
            "-j2",
            "harness-smoke-extended",
            "release-soak",
            "packaged-workgroup-smoke",
        ],
        "items": ["linux-integration:extended"],
    },
    {
        "shard": "native-replay",
        "items": ["native-replay", "legacy-native-access"],
    },
]

# 纯 Chromium 前端验收按实测时长分片在 Linux 并行执行，不占用 macOS 配额，也不等待 Rust 编译。
BROWSER_SHARDS = [
    {
        "shard": "reading-audit",
        "items": [
            "smoke:test:conversation-reading:cold",
            "smoke:test:reading-checkpoint",
            "smoke:test:resize-observer",
            "smoke:test:ui-audit",
        ],
    },
    {
        "shard": "reading-virtual",
        "items": ["smoke:test:reading-virtual"],
    },
    {
        "shard": "reading-render",
        "items": [
            "smoke:test:reading-ownership-cache",
            "smoke:test:rich-render",
            "smoke:test:reading-long-active-turn",
        ],
    },
    {
        "shard": "design",
        "items": [
            "smoke:test:design",
            "design-conversation",
            "design-popups",
            "smoke:test:cockpit-layout",
            "smoke:test:browser-runtime-ux",
        ],
    },
]

# 最近 30 个 PR 首轮成功脚本的 P50 秒数。原生合同共享一次安装与恢复，按整组净耗时计。
SMOKE_DURATION_ESTIMATES_S = {
    "smoke:test:side-chat-parity": 120,
    "smoke:test:history-compat": 19,
    "smoke:test:composer": 70,
    "smoke:test:browser-navigation": 100,
    "smoke:test:composer-files": 79,
    "smoke:test:e2e": 128,
    "smoke:test:service-reopen": 52,
    "smoke:test:stop-reopen": 33,
    "smoke:test:conversation-continue": 132,
}
MACOS_CONTRACTS_S = 53

# 6 次连续运行均值（秒），用于 LPT 装桶将 7 套 Linux Web+Core 必选旅程均衡压缩为 3 片：
# web-core-1: model-selection-core + connection-recovery
# web-core-2: model-selection-defaults + conversation-derivation
# web-core-3: web-journeys + queue + ux-journeys
WEB_CORE_DURATION_ESTIMATES_S = {
    "smoke:test:model-selection-core": 77.8,
    "smoke:test:model-selection-defaults": 67.5,
    "smoke:test:web-journeys": 48.2,
    "smoke:test:queue": 39.8,
    "smoke:test:conversation-derivation": 35.5,
    "smoke:test:connection-recovery": 35.4,
    "smoke:test:ux-journeys": 26.8,
}


REQUIREMENT_HINTS = {
    "python3": "Python >=3.11 with tomllib and tar extraction filtering; activate the repository .venv",
    "native-runtime": "macOS Seatbelt, or /usr/bin/bwrap with usable user namespaces on Linux",
    "container-runtime": "a running Docker daemon and current-source labeled areal-ci:runtime-tests image",
    "container-profile": "the supported areal-ci:runtime image labeled for this source and input hash",
    "macos-tools": "codesign and hdiutil on macOS",
    "xcode": "Xcode with a Swift compiler selected through xcrun",
    "node-24.22.1": "use the pinned Node 24.22.1 runtime",
    "electron": "install the locked GUI Electron dependency",
    "browser": "install Google Chrome for the browser acceptance checks",
    "playwright-chromium": "install the locked playwright-core Chromium browser",
    "playwright-webkit": "install the locked playwright-core WebKit browser",
}


AUDIT_MANIFEST_BASENAMES = frozenset(
    {
        "Cargo.toml",
        "Cargo.lock",
        "package.json",
        "package-lock.json",
        "pnpm-lock.yaml",
        "uv.lock",
        "pyproject.toml",
    }
)
AUDIT_EXACT_PATHS = frozenset(
    {
        "scripts/dependency-audit.py",
        ".github/workflows/dependency-audit.yml",
    }
)
# 覆盖 scripts/generate-host-protocol.py 输入/全部生成产物、Makefile host-protocol-static 依赖
# （含 clients/gui/vite.config.mts desktop-build 的 browser-automation / browser-data 前置）与冻结/健康基线。
HOST_PROTOCOL_PREFIXES = (
    "core/host/",
    "core/protocol/",
    "core/host-protocol/",
    "services/workbench/",
    "clients/gui/app/",
    "clients/gui/packages/client/",
    "clients/gui/packages/workbench/",
    "packages/browser-automation/",
    "clients/gui/packages/browser-data/",
)
HOST_PROTOCOL_EXACT_PATHS = frozenset(
    {
        "schemas/areal-host-protocol-v1.json",
        "schemas/areal-core-v1.json",
        "clients/gui/packages/client/generated/host-protocol.d.ts",
        "clients/client-ts/generated/host-protocol.ts",
        "scripts/generate-host-protocol.py",
        "clients/gui/scripts/generate-management-contracts.py",
        "scripts/tests/test_host_protocol_schema.py",
        "scripts/tests/host_protocol_typescript.py",
        "clients/gui/scripts/check-desktop-ipc-freeze.cjs",
        "clients/gui/scripts/desktop-ipc-freeze.test.cjs",
        "clients/gui/scripts/desktop-contract-types.test.cjs",
        "clients/gui/scripts/space-bootstrap.test.cjs",
        "clients/cli/src/host.rs",
        "clients/gui/scripts/host-protocol-schema-registry.cjs",
        "clients/gui/scripts/gui-health.mjs",
        "clients/gui/health-baseline.json",
        "clients/gui/scripts/build-snapshots.mjs",
        "clients/gui/vite.config.mts",
        "clients/gui/package.json",
        "clients/gui/pnpm-lock.yaml",
        "package.json",
        "package-lock.json",
        "Makefile",
        ".node-version",
        ".github/workflows/ci.yml",
    }
)
NSH_TYPECHECK_PREFIXES = (
    "clients/nsh/",
    "clients/client-ts/",
    "clients/gui/packages/client/",
    "clients/gui/packages/runtime-client/",
    "clients/gui/packages/workbench/client/desktop-contract/generated/",
    "clients/gui/packages/ui-tokens/",
    "packages/ui-tokens/",
)
NSH_TYPECHECK_EXACT_PATHS = frozenset(
    {
        "schemas/areal-host-protocol-v1.json",
        "schemas/surface-v2-contract-vectors.json",
        "scripts/sync-nsh-types.py",
        "scripts/sync-nsh-tokens.mjs",
        "clients/gui/scripts/sync-nsh-tokens.mjs",
        "clients/gui/package.json",
        "clients/gui/pnpm-lock.yaml",
        ".node-version",
        "Makefile",
        ".github/workflows/ci.yml",
    }
)
RELAY_DOMAINS_PREFIXES = (
    "services/remote-relay/",
    "clients/gui/packages/remote/",
    "clients/nsh/generated/domains/",
)
RELAY_DOMAINS_EXACT_PATHS = frozenset(
    {
        "clients/nsh/shared/domainTransport.ts",
        "scripts/verify-domain-contract.mjs",
        "scripts/tests/test_verify_domain_contract.mjs",
    }
)
# test:unit 已拆入独立并行 job gui-unit，test:regressions 已由 gui-regressions 在 commit phase 单独执行。
# 两项 Relay 测试还需要单独安装服务依赖，不能按共享 Node 版本筛选。
PORTABLE_SPLIT_SCRIPTS = frozenset(
    {"test:unit", "test:regressions", "test:remote-relay", "test:relay-service"}
)
# 原有 renderer 白名单只推迟 GUI 原生组。扩展策略另含 Verify 的原生 Harness。
DEFERRED_MACOS_GROUPS = frozenset({"gui-build", "core-contracts", "gui-native-checks", "smoke"})
ALL_MACOS_GROUPS = DEFERRED_MACOS_GROUPS | {"native"}
# Linux PR/MQ 分层：可信同仓 PR 保留快速静态/类型/单测门禁，将重型编译/nextest/集成/容器/浏览器/Web+Core 推迟到 merge_group。
DEFERRED_LINUX_GROUPS = frozenset(
    {
        "verify-build",
        "verify-doc-tests",
        "verify-tests",
        "verify-native-schema",
        "verify-integration",
        "relay-domains",
        "container",
        "gui-browser",
        "gui-web-core-build",
        "gui-web-core",
        "linux-core-contracts",
        "relay",
    }
)
# gui-portable 组保留 static 契约分片在 PR 快速门禁执行，仅将便携测试运行器（tests 分片）推迟到 merge_group。
DEFERRED_LINUX_ITEM_IDS = frozenset({"gui-portable"})
# 未触及 GUI/设计工作区或根 npm 锁文件的纯 Rust/Core/脚本 PR 在 pr-linux 阶段将前端构建、单测、静态健康与便携契约一并推迟到 merge_group，
# 同时在 PR 保留快速 host-protocol（若触及 core/host/ 或 core/protocol/）与 GUI gate 规则复核。
GUI_PR_FAST_PREFIXES = (
    *GUI_WORKSPACE_PREFIXES,
    "design/",
)
GUI_PR_FAST_EXACT_PATHS = frozenset({"package-lock.json"})
DEFERRED_LINUX_NON_GUI_GROUPS = frozenset(
    {
        "gui-health",
        "gui-portable-build",
        "gui-portable",
        "gui-unit",
    }
)
# push(main) 瘦身缓存预热模式：仅保留受影响的主干缓存写入生产者，跳过已在 merge_group 验过的全部消费测试。
MAIN_CACHE_WARM_GROUPS = frozenset({"verify-build", "verify-doc-tests", "gui-portable-build"})
MAIN_CACHE_WARM_ITEM_IDS = frozenset({"rust-lint"})
TRUSTED_ADMIN_ROLE_ID = 5
QUEUE_GROUPING_STRATEGIES = frozenset({"ALLGREEN", "HEADGREEN"})
QUEUE_REQUIRED_CHECKS = frozenset(
    {
        "Linux checks and container Runtime",
        "GUI gate",
        "Release gate",
        "Validate workflow definitions",
    }
)
# 规划、验收、门禁与工作流定义的改动必须先跑完整验证，不能用新策略给自己减项。
# 仅精确枚举参与 CI 治理、规划、门禁校验与容器构建的文件，避免本地开发/macOS/NSH 脚本将 PR 逐出 pr-linux。
GATE_PREFIXES = (
    ".github/",
    ".githooks/",
    ".cargo/",
    "tests/e2e/docker/",
    "clients/gui/oxlint-plugin-areal/",
    "packages/ui-tokens/scripts/",
)
GATE_FILES = frozenset(
    {
        "Makefile",
        ".node-version",
        "pyproject.toml",
        "uv.lock",
        "package.json",
        "clients/gui/package.json",
        "clients/gui/vite.config.mts",
        "clients/gui/oxlint.renderer-boundary.json",
        "clients/gui/bundle-budget.json",
        "clients/gui/health-baseline.json",
        "clients/gui/design-system-baseline.json",
        "clients/gui/scripts/unknown-outcome-baseline.json",
        "scripts/fault-isolation-gates-baseline.json",
        "scripts/ci-scope.py",
        "scripts/ci-gate.py",
        "scripts/ci-preflight.py",
        "scripts/ci-rust-tools.py",
        "scripts/ci-fingerprint.py",
        "scripts/ci-bwrap-install.sh",
        "scripts/core-cache.py",
        "scripts/package.py",
        "scripts/verification.py",
        "scripts/verification-evidence.py",
        "scripts/check-workflows.py",
        "scripts/check-gate-delta.py",
        "scripts/check-oracle-escalation.py",
        "scripts/check-public-hygiene.py",
        "scripts/check-architecture.py",
        "scripts/check-journeys.py",
        "scripts/check-docs.py",
        "scripts/check-fault-isolation-gates.py",
        "scripts/check-integration-boundaries.py",
        "scripts/check-nsh-version.py",
        "scripts/check-references.py",
        "scripts/check-references-baseline.json",
        "scripts/check-transitional.py",
        "scripts/check-transitional-baseline.json",
        "scripts/cordis-pin.py",
        "scripts/desktop-schemas.py",
        "scripts/dependency-audit.py",
        "scripts/generate-host-protocol.py",
        "scripts/host-protocol-schema-registry.cjs",
        "scripts/sync-nsh-types.py",
        "scripts/sync-nsh-tokens.mjs",
        "scripts/verify-domain-contract.mjs",
        "scripts/classify-fast-lane.py",
        "scripts/prepare-fast-container.py",
        "scripts/prepare-runtime-shell.py",
        "scripts/fault-matrix.mjs",
        "scripts/fault-process.mjs",
        "clients/nsh/scripts/check-ui-copy.mjs",
        "clients/gui/scripts/test-manifest.json",
        "clients/gui/scripts/test-manifest.mjs",
        "clients/gui/scripts/run-portable-tests.mjs",
        "clients/gui/scripts/gui-health.mjs",
        "clients/gui/scripts/check.mjs",
        "clients/gui/scripts/check-desktop-ipc-freeze.cjs",
        "clients/gui/scripts/check-test-module-boundary.mts",
        "clients/gui/scripts/workbench-boundary.mjs",
        "clients/gui/scripts/bundle-budget.mjs",
        "clients/gui/scripts/copy-budget.mjs",
        "clients/gui/scripts/ui-honesty-lint.mjs",
        "clients/gui/scripts/unknown-outcome-sources.test.mjs",
        "clients/gui/scripts/build-snapshots.mjs",
        "clients/gui/scripts/generate-management-contracts.py",
        "clients/gui/scripts/host-protocol-schema-registry.cjs",
        "clients/gui/scripts/verify-public.mjs",
        "clients/gui/scripts/verify-i18n.mjs",
        "clients/gui/scripts/ui-documents.mts",
        "clients/gui/scripts/sync-nsh-tokens.mjs",
        "clients/gui/scripts/design-system-audit.mjs",
        "clients/gui/scripts/design-system-catalog.mjs",
        "clients/gui/scripts/design-system-rules.mjs",
        "clients/gui/scripts/design-system-changes.mjs",
        "clients/gui/scripts/design-system-baseline.mjs",
        "clients/gui/scripts/design-system-maturity.mjs",
        "clients/gui/scripts/a11y-lint.mjs",
        "clients/gui/scripts/restyle-lint.mjs",
        "clients/gui/scripts/ui-guardrails-lint.mjs",
        "clients/gui/scripts/popup-anchor-lint.mjs",
        "clients/gui/scripts/motion-lint.mjs",
        "clients/gui/scripts/layers-lint.mjs",
        "clients/gui/scripts/terms-lint.mjs",
        "clients/gui/scripts/design-rules.mjs",
        "clients/gui/scripts/design-generated.mjs",
        "clients/gui/scripts/design-verified.mjs",
    }
)
# 旧版 macOS 延期模式（默认关闭）仍保守阻断全部 scripts/ 与 clients/gui/scripts/ 路径及根 npm 锁文件；
# pr-linux 仅由窄化的 GATE_PREFIXES + GATE_FILES 拦截，在 PR 保留 journey-registry / host-protocol / gui-linux-build / gui-unit 并在 merge_group 执行全量验证。
MACOS_ONLY_GATE_PREFIXES = (
    "scripts/",
    "clients/gui/scripts/",
)
MACOS_ONLY_GATE_FILES = frozenset({"package-lock.json"})
# 仅纯前端/设计系统/渲染基线路径可命中 pr-fast-renderer；其余任意改动（含 app/、非 ui 包、脚本、锁文件、Core 等）闭环回落 full-native。
FAST_RENDERER_PREFIXES = (
    "clients/gui/renderer/",
    "clients/gui/packages/ui-web/",
    "clients/gui/packages/harness-ui/",
    "clients/gui/packages/ui-contracts/",
    "packages/ui-tokens/",
    "clients/gui/design-system/",
)
FAST_RENDERER_EXACT_PATHS = frozenset(
    {
        "clients/gui/bundle-budget.json",
        "clients/gui/health-baseline.json",
        "clients/gui/design-system-baseline.json",
    }
)
# 只豁免与导航及 Electron Preview 无关的精确路径。新增文件、混合改动默认运行。
NAVIGATION_UNRELATED = frozenset(
    {
        "clients/gui/renderer/src/messages/useReadingLayout.ts",
        "clients/gui/renderer/src/messages/useReadingLayout.test.ts",
        "clients/gui/renderer/src/messages/useReadingLayout.interleaving.test.ts",
        "clients/gui/renderer/src/prompt-editor/ChatPromptEditor.tsx",
        "clients/gui/renderer/src/prompt-editor/ChatPromptEditor.test.tsx",
    }
)
_UNSET = object()


def _normalize_posix_path(path):
    if not isinstance(path, str):
        return ""
    normalized = path.replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    return normalized


def requires_immediate_navigation(path):
    # 两种可选队列策略都不能推迟浏览器链路依赖。
    return (
        path.startswith(
            (
                "core/host/",
                "runtime/",
                "clients/gui/app/",
                "clients/gui/packages/client/",
                "clients/gui/packages/workbench/",
                "clients/gui/renderer/src/host-",
            )
        )
        or Path(path).name in {"Cargo.lock", "pnpm-lock.yaml", "App.tsx", "workbench.css"}
        or (
            path.startswith(
                ("clients/gui/renderer/", "clients/gui/packages/", "packages/browser-automation/")
            )
            and any(
                name in path.lower() for name in ("browser", "preview", "shell", "workspacepanel")
            )
        )
    )


def is_fast_renderer_path(path):
    normalized = _normalize_posix_path(path)
    if not normalized or normalized.startswith("/") or ".." in Path(normalized).parts:
        return False
    return not requires_immediate_navigation(normalized) and (
        normalized in FAST_RENDERER_EXACT_PATHS or normalized.startswith(FAST_RENDERER_PREFIXES)
    )


BUNDLE_BUDGET = "clients/gui/bundle-budget.json"
READING_P0 = "clients/gui/scripts/reading-stream-p0.test.mjs"
REFERENCES_BASELINE = "scripts/check-references-baseline.json"


def gate_delta_paths(paths):
    return [
        path
        for path in map(_normalize_posix_path, paths)
        if path.endswith(".rs") or path in (BUNDLE_BUDGET, READING_P0, REFERENCES_BASELINE)
    ]


def oracle_escalation_paths(root, paths, base=None):
    global _ORACLE_MOD
    path = ROOT / "scripts/check-oracle-escalation.py"
    if not path.is_file():
        return []
    if _ORACLE_MOD is None:
        ms = importlib.util.spec_from_file_location("oracle_escalation", path)
        _ORACLE_MOD = importlib.util.module_from_spec(ms)
        ms.loader.exec_module(_ORACLE_MOD)
    norm = [_normalize_posix_path(p) for p in paths]
    opts = {"base": base, "allow_missing": True, "fallback_to_base": True}
    oracles = _ORACLE_MOD.load_effective_oracles(root, **opts)
    hits = {m["path"] for m in _ORACLE_MOD.evaluate_paths(norm, oracles)["matched"]}
    return sorted(hits | ({_ORACLE_MOD.MANIFEST_REL} & set(norm)))


def select_journeys(paths, registry=None):
    return sorted(journey_registry.affected(paths, registry))


def needs_gui_manifest_fast(paths):
    return any(
        path.startswith("clients/gui/scripts/")
        or path
        in {
            "clients/gui/package.json",
            "scripts/ci-scope.py",
            "scripts/check-journeys.py",
            "scripts/tests/test_ci_contracts.py",
            "scripts/tests/test_architecture_journeys.py",
        }
        for path in map(_normalize_posix_path, paths)
    )


# 仅限已审计的纯 Python 治理/校验/运维脚本与独立单测：不参与 Rust/GUI/NSH 构建、运行时或发行打包，
# 改动时只跑轻量静态、架构与脚本回归，不拉起全仓 80+ 项 Rust/GUI/容器门禁。
PURE_SCRIPT_EXACT_PATHS = frozenset(
    {
        "scripts/artifact-cleanup.py",
        "scripts/baseline-diff.py",
        "scripts/cache-report.py",
        "scripts/check-architecture.py",
        "scripts/check-docs.py",
        "scripts/check-fault-isolation-gates.py",
        "scripts/check-gate-delta.py",
        "scripts/check-integration-boundaries.py",
        "scripts/check-nsh-version.py",
        "scripts/check-oracle-escalation.py",
        "scripts/check-public-hygiene.py",
        "scripts/check-references.py",
        "scripts/check-references-baseline.json",
        "scripts/check-rust-size.py",
        "scripts/check-rust-size-baseline.json",
        "scripts/check-transitional.py",
        "scripts/check-transitional-baseline.json",
        "scripts/check-workflows.py",
        "scripts/ci-timing.py",
        "scripts/classify-fast-lane.py",
        "scripts/compare-journey-triage.py",
        "scripts/disk-gc.py",
        "scripts/fault-isolation-gates-baseline.json",
        "scripts/git-hooks.py",
        "scripts/nsh-premerge-check.py",
        "scripts/pr-create.py",
        "scripts/pre-review.py",
        "scripts/release-acceptance-summary.py",
    }
)
PURE_SCRIPT_TEST_EXCLUDED = frozenset(
    {
        "scripts/tests/host_protocol_typescript.py",
        "scripts/tests/nsh_typecheck_negative.py",
        "scripts/tests/test_architecture_journeys.py",
        "scripts/tests/test_ci_contracts.py",
        "scripts/tests/test_core_cache.py",
        "scripts/tests/test_desktop_schemas.py",
        "scripts/tests/test_host_protocol_schema.py",
    }
)


def is_pure_script_path(path):
    normalized = _normalize_posix_path(path)
    if not normalized or normalized.startswith("/") or ".." in Path(normalized).parts:
        return False
    if normalized in PURE_SCRIPT_EXACT_PATHS:
        return True
    if normalized.startswith("scripts/tests/test_") and normalized.endswith(".py"):
        rel = normalized.removeprefix("scripts/tests/")
        return "/" not in rel and normalized not in PURE_SCRIPT_TEST_EXCLUDED
    return False


def impact(paths):
    code = [
        path
        for path in paths
        # 仅明确的说明文档、开发态 Agent 技能/本地工具配置、格式化配置与独立站点可跳过；
        # 内置 SKILL.md、设计合同与测试夹具仍是产品或门禁输入。
        if not (
            path.startswith(
                (
                    "docs/",
                    "website/",
                    ".github/ISSUE_TEMPLATE/",
                    ".agents/",
                    ".claude/",
                    ".codex/",
                    ".mobilebuildmcp/",
                )
            )
            or (Path(path).parent == Path(".github") and path.endswith(".md"))
            or path.startswith("tests/guides/")
            and path.endswith(".md")
            or path
            in {
                ".editorconfig",
                ".gitattributes",
                ".gitignore",
                ".mbx.toml",
                ".prettierignore",
                ".prettierrc.json",
                ".worktreeinclude",
                "AGENTS.md",
                "CLAUDE.md",
                "CHANGELOG.en.md",
                "CHANGELOG.md",
                "CONTRIBUTING.en.md",
                "CONTRIBUTING.md",
                "DESIGN.md",
                "GLOSSARY.en.md",
                "GLOSSARY.md",
                "LEGAL.md",
                "LICENSE",
                "PRODUCT.en.md",
                "PRODUCT.md",
                "README.en.md",
                "README.md",
                "REVIEW.md",
                "SECURITY.en.md",
                "SECURITY.md",
                "clients/gui/AGENTS.md",
                "clients/nsh/AGENTS.md",
                "core/AGENTS.md",
            }
            or path.endswith(".md")
            and path.startswith(("design/", "clients/gui/design-system/"))
        )
    ]
    unknown = [
        path
        for path in code
        if not any(
            fnmatch.fnmatchcase(path, pattern)
            for patterns in SCOPES.values()
            for pattern in patterns
        )
    ]
    shared = bool(unknown) or any(
        path.startswith(
            (
                "core/",
                "runtime/",
                "schemas/",
                "services/workbench/",
                ".github/",
                ".githooks/",
                "clients/cli/",
                "clients/tui/",
                "clients/client-transport/",
                "upstream/",
                "design/tokens/",
            )
        )
        or (path.startswith("scripts/") and not is_pure_script_path(path))
        # NSH 的独立 Cargo workspace（clients/nsh/ext、clients/nsh/verification）不由根目录 verify/GUI 编译。
        or (
            path.endswith((".rs", "/Cargo.toml"))
            and not path.startswith(("tests/", "clients/nsh/"))
        )
        or path
        in (
            "Cargo.toml",
            "Cargo.lock",
            "Makefile",
            "rust-toolchain.toml",
            ".node-version",
            "package.json",
            "package-lock.json",
            "uv.lock",
            "pyproject.toml",
        )
        for path in code
    )
    verify = shared or any(
        fnmatch.fnmatchcase(path, pattern) for path in code for pattern in SCOPES["verify"]
    )
    gui = shared or any(
        fnmatch.fnmatchcase(path, pattern)
        for path in code
        if not is_pure_script_path(path)
        for pattern in SCOPES["gui"]
    )
    script_tests = any(is_pure_script_path(path) for path in code)
    health = gui or any(
        path.endswith(".md") and path.startswith(("design/", "clients/gui/design-system/"))
        for path in paths
    )
    audit = bool(unknown) or any(
        Path(path).name in AUDIT_MANIFEST_BASENAMES or path in AUDIT_EXACT_PATHS for path in code
    )
    host_protocol = bool(unknown) or any(
        path in HOST_PROTOCOL_EXACT_PATHS or path.startswith(HOST_PROTOCOL_PREFIXES)
        for path in code
    )
    nsh_typecheck = bool(unknown) or any(
        path in NSH_TYPECHECK_EXACT_PATHS or path.startswith(NSH_TYPECHECK_PREFIXES)
        for path in code
    )
    relay_domains = shared or any(
        path in RELAY_DOMAINS_EXACT_PATHS or path.startswith(RELAY_DOMAINS_PREFIXES)
        for path in code
    )
    return {
        "shared": shared,
        "verify": verify,
        "gui": gui,
        "script_tests": script_tests,
        "health": health,
        "relay": gui,
        "relay_domains": relay_domains,
        "audit": audit,
        "host_protocol": host_protocol,
        "nsh_typecheck": nsh_typecheck,
        "unknown": unknown,
        "code": code,
    }


def applicable(scope, paths):
    return bool(impact(paths)["unknown"]) or any(
        fnmatch.fnmatchcase(path, pattern)
        for path in impact(paths)["code"]
        if not (scope in {"gui", "release"} and is_pure_script_path(path))
        for pattern in SCOPES[scope]
    )


def git(root, *args):
    return subprocess.check_output(["git", "--no-optional-locks", *args], cwd=root)


def changed_paths(root, base):
    tracked = git(root, "diff", "--name-only", "--no-renames", "-z", base, "--")
    staged = git(root, "diff", "--cached", "--name-only", "--no-renames", "-z", base, "--")
    untracked = git(root, "ls-files", "--others", "--exclude-standard", "-z")
    return sorted(
        {os.fsdecode(path) for path in (tracked + staged + untracked).split(b"\0") if path}
    )


def input_key(root, base, pr_comparison=None):
    digest = hashlib.sha256(base.encode())
    if pr_comparison:
        digest.update(json.dumps(pr_comparison, sort_keys=True).encode())
    digest.update(git(root, "rev-parse", "HEAD"))
    digest.update(git(root, "diff", "--binary", "--no-ext-diff", "--no-textconv", base, "--"))
    digest.update(
        git(root, "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", base, "--")
    )
    for name in changed_paths(root, base):
        digest.update(os.fsencode(name) + b"\0")
        path = root / name
        if path.is_symlink():
            digest.update(os.fsencode(os.readlink(path)))
        elif path.is_file():
            digest.update(path.read_bytes())
    return digest.hexdigest()


def canonical_plan_hash(plan):
    payload = {key: value for key, value in plan.items() if key != "planHash"}
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def all_tracked_paths(root):
    return [os.fsdecode(path) for path in git(root, "ls-files", "-z").split(b"\0") if path]


def is_zero_sha(value):
    return not value or (len(value) >= 7 and set(value) == {"0"})


def commit_exists(root, ref):
    return (
        subprocess.run(
            ["git", "--no-optional-locks", "cat-file", "-e", f"{ref}^{{commit}}"],
            cwd=root,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        ).returncode
        == 0
    )


def is_ancestor(root, ancestor, descendant="HEAD"):
    return (
        subprocess.run(
            ["git", "--no-optional-locks", "merge-base", "--is-ancestor", ancestor, descendant],
            cwd=root,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        ).returncode
        == 0
    )


def resolve_commit(root, ref):
    candidate = ref
    try:
        return git(root, "rev-parse", "--verify", f"{candidate}^{{commit}}").decode().strip()
    except subprocess.CalledProcessError:
        if candidate and not candidate.startswith("origin/"):
            return (
                git(root, "rev-parse", "--verify", f"origin/{candidate}^{{commit}}")
                .decode()
                .strip()
            )
        raise


def resolve_trusted_ancestor(root, revision):
    """在无显式基点的全量巡检（如 workflow_dispatch/schedule）中寻找唯一严格祖先基点。"""
    if commit_exists(root, "origin/main"):
        try:
            merged = git(root, "merge-base", "origin/main", "HEAD").decode().strip()
            if merged != revision and is_ancestor(root, merged, revision):
                return merged
        except subprocess.CalledProcessError:
            pass
    if commit_exists(root, "HEAD^"):
        try:
            parent = git(root, "rev-parse", "--verify", "HEAD^^{commit}").decode().strip()
            if parent != revision and is_ancestor(root, parent, revision):
                return parent
        except subprocess.CalledProcessError:
            pass
    return None


def _is_trusted_bypass_actor(actor):
    return (
        isinstance(actor, dict)
        and actor.get("actor_type") == "RepositoryRole"
        and type(actor.get("actor_id")) is int
        and actor.get("actor_id") == TRUSTED_ADMIN_ROLE_ID
    )


def _has_untrusted_bypass_actors(actors):
    if not isinstance(actors, list):
        return True
    return any(not _is_trusted_bypass_actor(actor) for actor in actors)


def _queue_rules(repository, raw):
    try:
        rules = json.loads(raw)
    except (TypeError, ValueError):
        return None, {}
    if not repository or not isinstance(rules, list) or len(rules) >= 100:
        return None, {}
    groups = {}
    for rule in rules:
        if not isinstance(rule, dict):
            return None, {}
        if (
            rule.get("ruleset_source_type") != "Repository"
            or rule.get("ruleset_source") != repository
        ):
            continue
        key, kind = rule.get("ruleset_id"), rule.get("type")
        params = rule.get("parameters", {})
        rule_bypass = rule.get("bypass_actors")
        if (
            type(key) is not int
            or key <= 0
            or not isinstance(kind, str)
            or not isinstance(params, dict)
            or rule.get("enforcement", "active") != "active"
            or (rule_bypass is not None and _has_untrusted_bypass_actors(rule_bypass))
            or kind in groups.get(key, {})
        ):
            return None, {}
        groups.setdefault(key, {})[kind] = params
    candidates = [key for key, group in groups.items() if "merge_queue" in group]
    if len(candidates) != 1:
        return None, {}
    key = candidates[0]
    return key, groups[key]


def queue_proof(repository, raw, detail):
    key, group = _queue_rules(repository, raw)
    try:
        data = json.loads(detail)
    except (TypeError, ValueError):
        data = None
    if not isinstance(data, dict):
        data = {}
    actors = data.get("bypass_actors")
    visible = isinstance(actors, list)
    untrusted_bypass = _has_untrusted_bypass_actors(actors) if visible else None
    admin_only_bypass = bool(actors) and not untrusted_bypass if visible else False
    exact = data.get("conditions") == {"ref_name": {"include": ["refs/heads/main"], "exclude": []}}
    proof = {
        "repository": repository,
        "baseRef": "main",
        "rulesetId": key,
        "exactMainRef": exact,
        "bypassVisibility": "visible" if visible else "unknown",
        "bypassActorsPresent": bool(actors) if visible else None,
        "trustedAdminBypassOnly": admin_only_bypass if visible else None,
    }
    checks = group.get("required_status_checks", {}).get("required_status_checks")
    actions = {
        check["context"]
        for check in (checks if isinstance(checks, list) else [])
        if isinstance(check, dict)
        and isinstance(check.get("context"), str)
        and check.get("integration_id") == 15368
    }
    # 两次 API 读取之间规则也可能变化。只接受同一规则集且两边的门禁参数一致。
    rules = data.get("rules")
    declared = {
        rule["type"]: rule.get("parameters", {})
        for rule in (rules if isinstance(rules, list) else [])
        if isinstance(rule, dict) and isinstance(rule.get("type"), str)
    }
    if not key:
        reason = "queue-rules-unavailable"
    elif (
        not {"pull_request", "deletion", "non_fast_forward"} <= group.keys()
        or group["merge_queue"].get("grouping_strategy") not in QUEUE_GROUPING_STRATEGIES
        or not QUEUE_REQUIRED_CHECKS <= actions
    ):
        reason = "required-rules-missing"
    elif not data:
        reason = "ruleset-unavailable"
    elif (
        type(data.get("id")) is not int
        or data.get("id") != key
        or data.get("source_type") != "Repository"
        or data.get("source") != repository
        or data.get("target") != "branch"
        or data.get("enforcement") != "active"
        or declared != group
        or len(rules) != len(declared)
    ):
        reason = "ruleset-mismatch"
    elif not exact:
        reason = "not-exact-main"
    elif not visible:
        reason = "bypass-not-visible"
        proof["rulesHash"] = hashlib.sha256(json.dumps(group, sort_keys=True).encode()).hexdigest()
    elif untrusted_bypass:
        reason = "bypass-actors-present"
    else:
        reason = "verified"
        proof["rulesHash"] = hashlib.sha256(json.dumps(group, sort_keys=True).encode()).hexdigest()
    return {**proof, "reason": reason}


def verified_queue(proof, *, allow_unknown_bypass=False):
    if not (
        proof
        and proof.get("repository")
        and proof.get("baseRef") == "main"
        and proof.get("rulesetId")
        and proof.get("exactMainRef") is True
        and proof.get("rulesHash")
    ):
        return False
    if proof.get("reason") == "verified":
        return proof.get("bypassVisibility") == "visible" and (
            proof.get("bypassActorsPresent") is False or proof.get("trustedAdminBypassOnly") is True
        )
    if allow_unknown_bypass and proof.get("reason") == "bypass-not-visible":
        return (
            proof.get("bypassVisibility") == "unknown" and proof.get("bypassActorsPresent") is None
        )
    return False


def queue_ruleset(repository, raw, detail=None, *, allow_unknown_bypass=False):
    proof = queue_proof(repository, raw, detail)
    return (
        proof["rulesetId"]
        if verified_queue(proof, allow_unknown_bypass=allow_unknown_bypass)
        else None
    )


def pr_same_repository_head(pr, repository=None):
    """确认 pull_request.head.repo 归属目标仓库且非 fork，避免外部或未知来源缩小 clippy 范围。"""
    if not isinstance(pr, dict):
        return False
    target = os.environ.get("GITHUB_REPOSITORY") if repository is None else repository
    if not isinstance(target, str) or not target:
        return False
    base = pr.get("base")
    head = pr.get("head")
    if not isinstance(base, dict) or not isinstance(head, dict):
        return False
    base_repo = base.get("repo")
    head_repo = head.get("repo")
    if not isinstance(base_repo, dict) or not isinstance(head_repo, dict):
        return False
    if base_repo.get("full_name") != target or head_repo.get("full_name") != target:
        return False
    if head_repo.get("fork") not in (None, False):
        return False
    base_id = base_repo.get("id")
    head_id = head_repo.get("id")
    if base_id is not None or head_id is not None:
        if (
            type(base_id) is not int
            or type(head_id) is not int
            or base_id <= 0
            or base_id != head_id
        ):
            return False
    return True


def pr_comparison(root, pr, revision, comparison):
    base = pr.get("base") or {}
    event_base = base.get("sha")
    head = (pr.get("head") or {}).get("sha")
    repository = os.environ.get("GITHUB_REPOSITORY")
    number = pr.get("number")
    parents = git(root, "show", "-s", "--format=%P", revision).decode().split()
    first = parents[0] if parents else None
    result = {
        "eventBase": event_base,
        "firstParent": first,
        "parents": parents,
        "sameRepoHead": pr_same_repository_head(pr, repository),
    }
    if not comparison:
        reason = "comparison-unavailable"
    elif (
        not repository
        or base.get("ref") != "main"
        or (base.get("repo") or {}).get("full_name") != repository
        or type(number) is not int
        or number <= 0
        or os.environ.get("GITHUB_REF") != f"refs/pull/{number}/merge"
    ):
        reason = "pr-ref-mismatch"
    elif os.environ.get("GITHUB_SHA") != revision:
        reason = "checkout-mismatch"
    elif (
        len(parents) != 2
        or not first
        or parents[1] != head
        or first == head
        or not commit_exists(root, first)
        or not commit_exists(root, head)
    ):
        reason = "pr-parents-mismatch"
    elif changed_paths(root, revision):
        reason = "dirty-checkout"
    elif event_base != comparison or not is_ancestor(root, event_base, first):
        reason = "event-base-not-ancestor"
    elif first == event_base:
        reason = None
    else:
        # 全历史 checkout 把目标仓库分支取到 origin/*，PR 合并引用另存于 refs/remotes/pull/*。
        # main 后续前进不改变本次比较基点，禁止通过 PR 自带的引用或同名标签证明祖先关系。
        server = os.environ.get("GITHUB_SERVER_URL", "https://github.com")
        try:
            origin = git(root, "remote", "get-url", "origin").decode().strip().removesuffix(".git")
            tip = (
                git(root, "show-ref", "--verify", "--hash", "refs/remotes/origin/main")
                .decode()
                .strip()
            )
            trusted = origin == f"{server}/{repository}" and is_ancestor(root, first, tip)
        except subprocess.CalledProcessError:
            trusted = False
        reason = None if trusted else "untrusted-main"
    return {**result, "fallbackReason": reason}


def macos_blocker(paths, affected):
    if not affected["code"]:
        return "no-code"
    if affected["unknown"]:
        return "unknown-path"
    for path in paths:
        if _normalize_posix_path(path) != path or path.startswith("/") or ".." in Path(path).parts:
            return "invalid-path"
        if (
            path.startswith(GATE_PREFIXES)
            or path.startswith(MACOS_ONLY_GATE_PREFIXES)
            or path in GATE_FILES
            or path in MACOS_ONLY_GATE_FILES
        ):
            return "gate-change"
        if requires_immediate_navigation(path):
            return "immediate-navigation"
    return None


def eligible_for_all_macos(paths, affected):
    return macos_blocker(paths, affected) is None


def linux_tiering_blocker(paths, affected):
    """判定 PR 是否允许启用 Linux 两层门禁；门禁/工作流自改与未知路径一律闭环回落全量。"""
    if not affected["code"]:
        return "no-code"
    if affected["unknown"]:
        return "unknown-path"
    for path in paths:
        if _normalize_posix_path(path) != path or path.startswith("/") or ".." in Path(path).parts:
            return "invalid-path"
        if path.startswith(GATE_PREFIXES) or path in GATE_FILES:
            return "gate-change"
    return None


def paths_touch_gui_surface(paths):
    """判断变更路径是否触及 GUI/设计工作区或根 npm 锁文件；未触及时纯 Rust PR 可将前端快检一并推迟到 merge_group。"""
    return any(
        normalized in GUI_PR_FAST_EXACT_PATHS or normalized.startswith(GUI_PR_FAST_PREFIXES)
        for normalized in map(_normalize_posix_path, paths)
    )


def is_linux_deferred_item(item, paths=None):
    if item["group"] in DEFERRED_LINUX_GROUPS or item["id"] in DEFERRED_LINUX_ITEM_IDS:
        return True
    if (
        paths is not None
        and not paths_touch_gui_surface(paths)
        and item["group"] in DEFERRED_LINUX_NON_GUI_GROUPS
    ):
        return True
    return False


def is_main_cache_warm_item(item):
    return item["group"] in MAIN_CACHE_WARM_GROUPS or item["id"] in MAIN_CACHE_WARM_ITEM_IDS


def merge_group_active_items(
    paths,
    source,
    manifest,
    *,
    selection_mode="diff",
    comparison_base=_UNSET,
    root=ROOT,
):
    """计算相同差异在 merge_group（local_macos=True）下必然活跃执行的检查映射。"""
    mg_source = {key: value for key, value in source.items() if key != "prComparison"}
    mg_plan = build_plan(
        sorted(set(paths)),
        mg_source,
        manifest,
        selection_mode=selection_mode,
        comparison_base=comparison_base,
        merge_queue_tiering=False,
        queue_governance=None,
        root=root,
        trusted_pr=False,
        same_repo_pr=False,
        require_native=False,
        safety_paths=None,
    )
    omitted = set(ALL_MACOS_GROUPS) | {"audit"}
    return {item["id"]: item for item in mg_plan["items"] if item["group"] not in omitted}


def deferred_items_covered_by_merge_group(
    deferrable,
    paths,
    source,
    manifest,
    *,
    selection_mode="diff",
    comparison_base=_UNSET,
    root=ROOT,
):
    """证明每个推迟的 PR 检查及其 Linux 预期子测试都必然在同差异 merge_group 中活跃执行。"""
    mg_items = merge_group_active_items(
        paths,
        source,
        manifest,
        selection_mode=selection_mode,
        comparison_base=comparison_base,
        root=root,
    )
    for item in deferrable:
        mg_item = mg_items.get(item["id"])
        if mg_item is None:
            return False
        expected_linux = item.get("expectedTests", {}).get("linux")
        if expected_linux is not None:
            mg_expected_linux = mg_item.get("expectedTests", {}).get("linux", [])
            if not (set(expected_linux) <= set(mg_expected_linux)):
                return False
    return True


def cargo_local_inputs(root):
    """读取本地路径依赖，含重命名、构建、开发及条件依赖，不下载外部包。"""
    metadata = json.loads(
        subprocess.check_output(
            ["cargo", "metadata", "--format-version", "1", "--no-deps", "--locked"], cwd=root
        )
    )
    packages = {Path(pkg["manifest_path"]).parent.resolve(): pkg for pkg in metadata["packages"]}
    closures = {}
    for directory, package in packages.items():
        pending = [directory]
        seen = set()
        while pending:
            path = pending.pop()
            if path in seen:
                continue
            seen.add(path)
            if path not in packages:
                raise ValueError(f"unresolved local dependency: {path}")
            pending.extend(
                Path(dep["path"]).resolve()
                for dep in packages[path]["dependencies"]
                if dep.get("path")
            )
        closures[package["name"]] = {
            path.relative_to(root.resolve()).as_posix() + "/" for path in seen
        }
    return closures


def rust_workspace_graph(root):
    """计划和门禁直接读取同一检出的清单，避免 rustup 下载或超时影响计划哈希。"""
    workspace = tomllib.loads((root / "Cargo.toml").read_text(encoding="utf-8"))["workspace"]
    shared = workspace.get("dependencies", {})
    owners = {}
    dependencies = {}
    for pattern in workspace["members"]:
        if ".." in Path(pattern).parts or Path(pattern).is_absolute():
            raise ValueError("workspace member outside repository")
        directories = root.glob(pattern) if any(c in pattern for c in "*?[") else [root / pattern]
        for directory in directories:
            relative = directory.relative_to(root)
            if relative in owners:
                continue
            manifest = tomllib.loads((directory / "Cargo.toml").read_text(encoding="utf-8"))
            name = manifest["package"]["name"]
            if name in dependencies:
                raise ValueError("duplicate workspace package")
            owners[relative] = name
            dependencies[name] = set()
            # 所有目标及可选依赖都计入，避免在规划机上按当前平台漏选测试。
            for table in (manifest, *manifest.get("target", {}).values()):
                for kind in ("dependencies", "dev-dependencies", "build-dependencies"):
                    for alias, spec in table.get(kind, {}).items():
                        if isinstance(spec, dict) and spec.get("workspace"):
                            spec = shared[alias]
                        dependency = spec.get("package", alias) if isinstance(spec, dict) else alias
                        dependencies[name].add(dependency)
    reverse = {name: set() for name in dependencies}
    for name, required in dependencies.items():
        for dependency in required & reverse.keys():
            reverse[dependency].add(name)
    return owners, reverse


def integration_test_crates(root, paths):
    if not paths:
        return set()
    roots = set()
    for path in paths:
        directory, sep, relative = path.partition("/tests/")
        if not sep or not relative or ".." in Path(path).parts or Path(path).name in CARGO_FILES:
            return set()
        roots.add(Path(directory))
    # 只承认可移植工作区成员自己的 tests/，共享夹具和无法确认归属的路径保持原选检。
    try:
        owners, _ = rust_workspace_graph(root)
        packages = {owners[directory] for directory in roots}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return set()
    portable = {name for shard in RUST_TEST_SHARDS for name in shard["packages"]}
    return packages if packages <= portable else set()


# 只排除已核对不参与构建和夹具的配套说明。其他 Markdown 可能被 include_str! 嵌入。
PR_COMPANION_DOCS = frozenset(
    f"docs/{name}{suffix}.md"
    for name in ("api/host", "design/backend-lifecycle", "guides/runtime")
    for suffix in ("", ".en")
)


def rust_reverse_dependencies(root, paths):
    """只有所有输入都能归属已分片的工作区成员时，才缩小测试范围。"""
    if not paths or any(not p.startswith(("core/", "runtime/", "clients/")) for p in paths):
        return None
    try:
        owners, reverse = rust_workspace_graph(root)
        portable = {name for shard in RUST_TEST_SHARDS for name in shard["packages"]}
        if set(owners.values()) != portable | {"areal-runtime-exec-native"}:
            return None
        selected = set()
        for path in paths:
            matches = [
                name for directory, name in owners.items() if Path(path).is_relative_to(directory)
            ]
            if len(matches) != 1 or ".." in Path(path).parts or matches[0] not in portable:
                return None
            selected.add(matches[0])
        pending = list(selected)
        while pending:
            for dependent in reverse[pending.pop()] - selected:
                selected.add(dependent)
                pending.append(dependent)
        return selected & portable
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None


def rust_clippy_packages(root, paths):
    """仅当全部输入为已知工作区 crate 内的 .rs 文件且无跨 crate/全局配置变更时，返回反向依赖闭包。"""
    if not paths or any(
        not p.startswith(("core/", "runtime/", "clients/")) or not p.endswith(".rs") for p in paths
    ):
        return None
    try:
        owners, reverse = rust_workspace_graph(root)
        portable = {name for shard in RUST_TEST_SHARDS for name in shard["packages"]}
        if set(owners.values()) != portable | {"areal-runtime-exec-native"}:
            return None
        selected = set()
        for path in paths:
            if _normalize_posix_path(path) != path or ".." in Path(path).parts:
                return None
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
        return selected if 0 < len(selected) < len(owners) else None
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None


def repository_plan(
    root,
    base=None,
    *,
    merge_queue_tiering=False,
    merge_queue_all_macos=False,
    merge_queue_linux_tiering=False,
    slim_main_push=False,
    local_macos=False,
    macos_verify_only=False,
):
    event_path = os.environ.get("GITHUB_EVENT_PATH")
    event = json.loads(Path(event_path).read_text()) if event_path else {}
    event_name = os.environ.get("GITHUB_EVENT_NAME") or ""
    # 另一个独立检出显式指定本地基点并清空事件路径时，不继承外层工作流的事件名。
    if base and not event_path and Path(root).resolve() != ROOT:
        event_name = ""
    pr = event.get("pull_request") or {}
    merge_group = event.get("merge_group") or {}
    dispatch_inputs = event.get("inputs") or {}
    revision = git(root, "rev-parse", "HEAD").decode().strip()
    head_revision = pr.get("head", {}).get("sha") or merge_group.get("head_sha") or revision

    selection_mode = "diff"
    fallback = False
    comparison = revision
    comparison_base = None
    pr_info = None
    safety_paths = None

    if merge_group or event_name == "merge_group":
        # 候选必须精确绑定事件中的两个端点，不接受 --base、HEAD^ 或另算的共同祖先。
        head_revision = merge_group.get("head_sha")
        comparison = merge_group.get("base_sha")
        if head_revision != revision:
            raise ValueError(
                f"merge_group.head_sha ({head_revision}) does not match HEAD ({revision})"
            )
        if (
            not isinstance(comparison, str)
            or len(comparison) != len(revision)
            or any(c not in "0123456789abcdef" for c in comparison)
            or comparison == revision
            or not is_ancestor(root, comparison, revision)
        ):
            raise ValueError("merge_group.base_sha must be a strict ancestor of the candidate")
        if changed_paths(root, revision):
            raise ValueError("merge_group requires a clean candidate checkout")
        comparison_base = comparison
        paths = changed_paths(root, comparison)
        if impact(paths)["unknown"]:
            selection_mode = "conservative-full"
            paths = sorted(set(paths) | set(all_tracked_paths(root)))
    elif base:
        try:
            resolved = resolve_commit(root, base)
            comparison = git(root, "merge-base", resolved, "HEAD").decode().strip()
            comparison_base = comparison
            paths = changed_paths(root, comparison)
        except subprocess.CalledProcessError:
            selection_mode, fallback = "error-fallback", True
            comparison, comparison_base = revision, None
            paths = all_tracked_paths(root)
    elif pr or event_name == "pull_request":
        pr_base = pr.get("base", {}).get("sha")
        try:
            if not pr_base:
                raise subprocess.CalledProcessError(1, ["git", "merge-base"])
            resolved = resolve_commit(root, pr_base)
            comparison = git(root, "merge-base", resolved, "HEAD").decode().strip()
            comparison_base = comparison
            paths = changed_paths(root, comparison)
        except subprocess.CalledProcessError:
            selection_mode, fallback = "error-fallback", True
            comparison, comparison_base = revision, None
            paths = all_tracked_paths(root)
        if event_name == "pull_request":
            pr_info = pr_comparison(root, pr, revision, comparison_base)
            if pr_info["fallbackReason"]:
                # 错误的事件基线甚至可能与 PR head 相同，空差异不能证明无需检查。
                if not fallback and pr.get("base", {}).get("ref") == "main":
                    selection_mode = "conservative-full"
                    paths = sorted(set(paths) | set(all_tracked_paths(root)))
            elif comparison != pr_info["firstParent"]:
                # 已通过 pr_comparison 校验第一父属于 origin/main 且 eventBase 为其祖先；
                # 仅以 firstParent..HEAD 作为本 PR 的影响路径，避免 main 上已合并提交膨胀 PR 计划。
                try:
                    comparison = comparison_base = pr_info["firstParent"]
                    paths = changed_paths(root, comparison)
                except subprocess.CalledProcessError:
                    selection_mode, fallback = "error-fallback", True
                    comparison, comparison_base = revision, None
                    paths = all_tracked_paths(root)
                    pr_info = {**pr_info, "fallbackReason": "comparison-unavailable"}
    elif event_name == "push" or ("before" in event and not pr):
        event_after = event.get("after")
        if event_after and event_after != revision:
            raise ValueError(f"push event.after ({event_after}) does not match HEAD ({revision})")
        before = event.get("before") or ""
        if (
            not is_zero_sha(before)
            and commit_exists(root, before)
            and is_ancestor(root, before, revision)
        ):
            # 净树差异：对多父合并提交与批量推送按 before..HEAD 计算净变更，推送内回滚的改动相互抵消。
            resolved = git(root, "rev-parse", "--verify", f"{before}^{{commit}}").decode().strip()
            selection_mode = "diff"
            comparison = resolved
            comparison_base = resolved
            paths = changed_paths(root, comparison)
        else:
            # 初始分支推送（before=000...）或强推/历史改写时，绝不回退 HEAD^ 或 HEAD 自比；
            # 全量执行与基点无关的检查，强依赖基点的差异检查由 preflight 显式标记 blocked。
            selection_mode = "conservative-full"
            comparison = revision
            comparison_base = None
            paths = all_tracked_paths(root)
    else:
        dispatch_base = dispatch_inputs.get("comparison_base")
        if dispatch_base:
            try:
                resolved = resolve_commit(root, dispatch_base)
                comparison = git(root, "merge-base", resolved, "HEAD").decode().strip()
                comparison_base = comparison
                paths = changed_paths(root, comparison)
            except subprocess.CalledProcessError:
                selection_mode, fallback = "error-fallback", True
                comparison, comparison_base = revision, None
                paths = all_tracked_paths(root)
        else:
            selection_mode = "conservative-full"
            comparison_base = resolve_trusted_ancestor(root, revision)
            comparison = comparison_base or revision
            paths = all_tracked_paths(root)

    source = {
        "baseRevision": comparison,
        "sourceRevision": revision,
        "headRevision": head_revision,
        "inputHash": input_key(root, comparison, pr_info),
    }
    if pr_info:
        source["prComparison"] = pr_info
    manifest = json.loads((root / "clients/gui/scripts/test-manifest.json").read_text())
    trusted_pr = bool(pr_info and not pr_info["fallbackReason"])
    same_repo_pr = bool(trusted_pr and pr_info.get("sameRepoHead"))
    is_main_push = event_name == "push" and os.environ.get("GITHUB_REF") == "refs/heads/main"
    governance = None
    if pr_info or (local_macos and is_main_push):
        governance = queue_proof(
            os.environ.get("GITHUB_REPOSITORY"),
            os.environ.get("MERGE_QUEUE_RULES"),
            os.environ.get("MERGE_QUEUE_RULESET"),
        )
    verified = not local_macos and trusted_pr and verified_queue(governance)
    routine_pr = (
        local_macos
        and event_name == "pull_request"
        and not any(label["name"] == "run-macos" for label in pr.get("labels", []))
    )
    # 两个开关都需要可信 PR 与相同治理证明，扩展策略失败不能退回旧白名单。
    plan = build_plan(
        sorted(set(paths)),
        source,
        manifest,
        selection_mode=selection_mode,
        comparison_base=comparison_base,
        merge_queue_tiering=(
            merge_queue_tiering
            and verified
            and not merge_queue_all_macos
            and eligible_for_all_macos(paths, impact(paths))
        ),
        queue_governance=governance if verified and merge_queue_all_macos else None,
        root=root,
        trusted_pr=trusted_pr,
        same_repo_pr=same_repo_pr,
        require_native=local_macos
        and not routine_pr
        and (
            event_name == "pull_request"
            or (event_name in {"schedule", "workflow_dispatch"} and selection_mode != "diff")
        ),
        safety_paths=safety_paths,
    )
    if pr_info and not local_macos:
        tiering = plan["tiering"]
        blocker = pr_info["fallbackReason"] or macos_blocker(paths, impact(paths))
        if plan["fallbackPaths"]:
            blocker = blocker or "unknown-path"
        if not blocker and not verified:
            blocker = governance["reason"]
        if not blocker and tiering["enabled"] and not tiering["deferredGroups"]:
            blocker = "outside-renderer-allowlist"
        tiering["fallbackReason"] = (
            None if tiering["deferredGroups"] else blocker or "tiering-disabled"
        )
        tiering["reason"] = tiering["fallbackReason"] or tiering["tier"]
        tiering["governanceProof"] = governance
        plan["planHash"] = canonical_plan_hash(plan)
    diagnostic = event_name == "workflow_dispatch" and (
        dispatch_inputs.get("macos_diagnostic") == "true"
        or dispatch_inputs.get("qualification") == "macos-baseline"
    )
    if local_macos and (not diagnostic or macos_verify_only):
        verify_only_diag = bool(diagnostic and macos_verify_only)
        omitted_macos = DEFERRED_MACOS_GROUPS if verify_only_diag else ALL_MACOS_GROUPS
        # 保留原本由 macOS 冒烟清单派生的 Linux 影子样本，以及带标签 PR 的 Linux 扩展范围。
        shadow_matrix = linux_web_core_matrix(plan, manifest) if not routine_pr else None
        omitted = set(omitted_macos)
        if event_name in {"pull_request", "merge_group", "push"}:
            omitted.add("audit")
            plan["advisoryAudit"] = any(item["group"] == "audit" for item in plan["items"])
        plan["localMacOS"] = [
            item["id"] for item in plan["items"] if item["group"] in omitted_macos
        ]
        plan["items"] = [item for item in plan["items"] if item["group"] not in omitted]
        for item in plan["items"]:
            item["executionTier"] = "pr-push"
        plan["tiering"] = {
            "enabled": False,
            "tier": "macos-verify-diagnostic" if verify_only_diag else "local-macos",
            "deferredGroups": [],
            "reason": "pre-release",
            "fallbackReason": None,
        }
        if event_name == "pull_request" and pr_info:
            blocker = pr_info["fallbackReason"]
            if not blocker and not same_repo_pr:
                blocker = "fork-pr"
            if not blocker and not routine_pr:
                blocker = "pr-expanded-checks"
            if not blocker and (selection_mode != "diff" or fallback):
                blocker = "non-diff-selection"
            if not blocker:
                blocker = linux_tiering_blocker(paths, impact(paths))
            if not blocker and plan["fallbackPaths"]:
                blocker = "unknown-path"
            deferrable = [item for item in plan["items"] if is_linux_deferred_item(item, paths)]
            if not blocker and not deferrable:
                blocker = "no-deferrable-linux-checks"
            if not blocker and not deferred_items_covered_by_merge_group(
                deferrable,
                paths,
                source,
                manifest,
                selection_mode=selection_mode,
                comparison_base=comparison_base,
                root=root,
            ):
                blocker = "pr-only-deferred-checks"
            if not blocker and not verified_queue(governance, allow_unknown_bypass=True):
                blocker = governance["reason"]
            if merge_queue_linux_tiering and not blocker:
                for item in deferrable:
                    item["executionTier"] = "merge-queue"
                deferred_groups = sorted({item["group"] for item in deferrable})
                deferred_item_ids = sorted(
                    item["id"] for item in deferrable if item["id"] in DEFERRED_LINUX_ITEM_IDS
                )
                plan["tiering"] = {
                    "enabled": True,
                    "tier": "pr-linux",
                    "deferredGroups": deferred_groups,
                    **({"deferredItems": deferred_item_ids} if deferred_item_ids else {}),
                    "reason": "pr-linux",
                    "fallbackReason": None,
                    "governanceProof": governance,
                }
            else:
                if shadow_matrix is not None:
                    plan["linuxShadow"] = shadow_matrix
                plan["tiering"] = {
                    "enabled": False,
                    "tier": "local-macos",
                    "deferredGroups": [],
                    "reason": blocker or "pre-release",
                    "fallbackReason": blocker
                    or ("tiering-disabled" if not merge_queue_linux_tiering else None),
                    "governanceProof": governance,
                }
        elif is_main_push:
            push_blocker = None
            if selection_mode != "diff" or fallback:
                push_blocker = "non-diff-selection"
            elif plan["fallbackPaths"] or impact(paths)["unknown"]:
                push_blocker = "unknown-path"
            elif not verified_queue(governance, allow_unknown_bypass=True):
                push_blocker = governance["reason"]
            if slim_main_push and not push_blocker:
                for item in plan["items"]:
                    item["executionTier"] = (
                        "pr-push" if is_main_cache_warm_item(item) else "verified-by-merge-queue"
                    )
                plan["tiering"] = {
                    "enabled": True,
                    "tier": "main-cache-warm",
                    "ref": "refs/heads/main",
                    "deferredGroups": [],
                    "reason": "main-cache-warm",
                    "fallbackReason": None,
                    "governanceProof": governance,
                }
            else:
                if shadow_matrix is not None:
                    plan["linuxShadow"] = shadow_matrix
                plan["tiering"] = {
                    "enabled": False,
                    "tier": "local-macos",
                    "deferredGroups": [],
                    "reason": push_blocker or "pre-release",
                    "fallbackReason": push_blocker
                    or ("tiering-disabled" if not slim_main_push else None),
                    "governanceProof": governance,
                }
        elif shadow_matrix is not None:
            plan["linuxShadow"] = shadow_matrix
        plan["planHash"] = canonical_plan_hash(plan)
    if fallback:
        plan["selectionFallback"] = "comparison unavailable; every tracked input selected"
        plan["planHash"] = canonical_plan_hash(plan)
    return plan


def build_plan(
    paths,
    source,
    manifest,
    *,
    selection_mode="diff",
    comparison_base=_UNSET,
    merge_queue_tiering=False,
    queue_governance=None,
    root=ROOT,
    trusted_pr=False,
    same_repo_pr=False,
    rust_packages=None,
    require_native=False,
    safety_paths=None,
):
    """计划不接收环境能力；缺少前提只能产生 blocked，不能删项。"""
    if comparison_base is _UNSET:
        comparison_base = source.get("baseRevision")
    selection = safety_paths if safety_paths is not None else paths
    affected = impact(selection)
    if require_native:
        affected.update(verify=True, gui=True, relay_domains=True)
    items = []
    registry = journey_registry.load_manifest(JOURNEY_MANIFEST)
    journeys = registry["journeys"]
    affected_journeys = select_journeys(selection, registry)
    # GUI 与共享 client-ts 目录内的改动均属于前端工作区输入，不能借用纯文档或 crate 测试的例外。
    if (trusted_pr or source.get("prComparison")) and any(
        p.startswith(GUI_WORKSPACE_PREFIXES) for p in selection
    ):
        affected.update(gui=True, health=True, relay=True)
    test_inputs = selection
    if trusted_pr and selection_mode == "diff" and not affected["unknown"]:
        # 保留原始差异并集用于协议、旅程、文档和证据校验，仅缩小测试归属计算。
        if not require_native:
            test_inputs = [p for p in selection if p not in PR_COMPANION_DOCS]
        if rust_packages is None:
            rust_packages = rust_reverse_dependencies(root, test_inputs)
    relay_only = False
    if (
        trusted_pr
        and selection_mode == "diff"
        and selection
        and not require_native
        and not affected_journeys
        and not affected["unknown"]
        and all(
            _normalize_posix_path(p) == p
            and Path(p).as_posix() == p
            and ".." not in Path(p).parts
            and Path(p).name not in CARGO_FILES
            for p in selection
        )
    ):
        relay_only = all(p.startswith("services/remote-relay/") for p in selection)
        if all(
            p.startswith(("core/", "clients/"))
            and not p.startswith(GUI_WORKSPACE_PREFIXES)
            and "/src/" not in p
            for p in test_inputs
        ) and integration_test_crates(root, test_inputs):
            affected.update(gui=False, health=False, relay=False, relay_domains=False)
    journey_authorities = {
        journey["id"]: journey["authorities"]
        for journey in journeys
        if journey["id"] in affected_journeys
    }
    journey_checks = {
        journey["id"]: journey["checks"]
        for journey in journeys
        if journey["id"] in affected_journeys
    }
    required_journey_checks = {check for checks in journey_checks.values() for check in checks}
    journey_evidence = {
        journey["id"]: {
            "journeyId": journey["id"],
            "check": journey["evidenceCheck"],
            "terminalFacts": journey["terminalFacts"],
        }
        for journey in journeys
        if journey["id"] in affected_journeys and "evidenceCheck" in journey
    }

    seen_ids: set[str] = set()

    def add(
        name,
        command,
        group,
        dependencies=(),
        requires=(),
        phase="full",
        platforms=("darwin", "linux"),
        expected=None,
        requires_comparison_base=False,
    ):
        if name in seen_ids:
            return
        seen_ids.add(name)
        if command[0] in {"make", "python3"}:
            requires = (*requires, "python3")
        item = {
            "id": name,
            "command": command,
            "group": group,
            "dependsOn": list(dependencies),
            "requires": sorted(set(requires)),
            "phase": phase,
            "platforms": list(platforms),
            "reasons": selection,
        }
        if expected is not None:
            item["expectedTests"] = expected
        if requires_comparison_base:
            item["requiresComparisonBase"] = True
        items.append(item)

    def gui_builds(prefix, group, platforms=("darwin", "linux"), phase="full"):
        desktop, ui, renderer = (prefix + suffix for suffix in ("desktop", "ui", "renderer"))
        add(
            desktop,
            ["pnpm", "--dir", "clients/gui", "build:desktop"],
            group,
            requires=("node-24.22.1",),
            phase=phase,
            platforms=platforms,
        )
        add(
            ui,
            ["pnpm", "--dir", "clients/gui", "exec", "vp", "run", "ui-build"],
            group,
            requires=("node-24.22.1",),
            phase=phase,
            platforms=platforms,
        )
        add(
            renderer,
            ["pnpm", "--dir", "clients/gui", "--filter", "@areal/gui-renderer", "build"],
            group,
            (desktop, ui),
            ("node-24.22.1",),
            phase=phase,
            platforms=platforms,
        )
        add(
            prefix + "bundle",
            ["node", "clients/gui/scripts/bundle-budget.mjs", "--check"],
            group,
            (renderer,),
            phase=phase,
            platforms=platforms,
        )
        return desktop, ui, renderer

    if selection:
        add("format", ["make", "fmt-check"], "early", phase="commit")
        add("workflow", ["make", "workflow-lint"], "early", phase="commit")
        add(
            "architecture-boundary",
            ["python3", "scripts/check-architecture.py"],
            "early",
            phase="commit",
        )
        add(
            "journey-registry",
            ["python3", "scripts/check-journeys.py"],
            "early",
            phase="commit",
        )
        add(
            "plan-contracts",
            [
                "python3",
                "-m",
                "unittest",
                "scripts.tests.test_ci_contracts",
                "scripts.tests.test_check_changed",
                "scripts.tests.test_git_hooks",
                "scripts.tests.test_architecture_journeys",
            ],
            "early",
            phase="commit",
        )
        add("docs", ["python3", "scripts/check-docs.py"], "early", phase="commit")
        add("fault-isolation", ["python3", "scripts/check-fault-isolation-gates.py"], "early")
        add("nsh-version", ["python3", "scripts/check-nsh-version.py"], "early", phase="commit")
    has_oracle = bool(oracle_escalation_paths(root, selection, base=comparison_base))
    if gate_delta_paths(selection):
        gate_cmd = ["python3", "scripts/check-gate-delta.py", "--base", comparison_base or ""]
        add(
            "gate-delta",
            [*gate_cmd, *(["--no-oracle"] if has_oracle else [])],
            "early",
            phase="commit",
            requires_comparison_base=True,
        )
    if has_oracle:
        cmd = [
            *"python3 scripts/check-oracle-escalation.py --validate-manifest --base".split(),
            comparison_base or "",
        ]
        add("oracle-escalation", cmd, "early", phase="commit", requires_comparison_base=True)
    if affected["audit"]:
        add(
            "dependency-audit",
            ["python3", "scripts/dependency-audit.py"],
            "audit",
            platforms=("linux",),
        )
    if affected["host_protocol"]:
        add(
            "host-protocol",
            ["make", "host-protocol-static"],
            "host-protocol",
            requires=("node-24.22.1",),
            phase="commit",
        )
        base_arg = comparison_base or ""
        add(
            "desktop-ipc-freeze",
            ["node", "clients/gui/scripts/check-desktop-ipc-freeze.cjs", "--base", base_arg],
            "host-protocol",
            requires=("node-24.22.1",),
            requires_comparison_base=True,
        )
        add(
            "host-protocol-main-business-lines",
            [
                "node",
                "clients/gui/scripts/gui-health.mjs",
                "--check",
                "--metric=mainBusinessLines",
                "--base=" + base_arg,
            ],
            "host-protocol",
            requires=("node-24.22.1",),
            requires_comparison_base=True,
        )
        add(
            "host-protocol-main-source-lines",
            [
                "node",
                "clients/gui/scripts/gui-health.mjs",
                "--check",
                "--metric=mainSourceLines",
                "--base=" + base_arg,
            ],
            "host-protocol",
            requires=("node-24.22.1",),
            requires_comparison_base=True,
        )
    if affected["nsh_typecheck"]:
        add(
            "nsh-typecheck",
            ["make", "nsh-typecheck"],
            "nsh-typecheck",
            requires=("node-24.22.1",),
            phase="commit",
        )
    if affected["verify"]:
        # CI 中由并行生产者 linux-native-schema-build 复用预编译 desktop-schema / service-schema 二进制执行（AREAL_SCHEMA_BIN_DIR），
        # 避免阻塞 linux-rust-build 关键路径；本地 push 检查仍通过默认 make desktop-schema-check 编译校验。
        add("schema", ["make", "desktop-schema-check"], "verify-native-schema", phase="commit")
        add(
            "schema-rejection",
            ["python3", "scripts/desktop-schemas.py", "--counterexample"],
            "verify-native-schema",
            ("schema",),
        )
    if affected["health"]:
        add(
            "gui-health",
            ["make", "ci-gui-health", "CI_BASE=" + (comparison_base or "")],
            "gui-health",
            phase="commit",
            requires_comparison_base=True,
        )
    if affected["gui"]:
        add(
            "client-ts-unit",
            ["node", "--test", "clients/client-ts/src/**/*.test.ts"],
            "gui-portable",
            requires=("node-24.22.1",),
            phase="commit",
        )
        add(
            "workbench-core-boundary",
            ["node", "clients/gui/scripts/workbench-boundary.mjs"],
            "gui-portable",
            phase="commit",
        )
        add(
            "manifest",
            ["node", "--test", "clients/gui/scripts/test-manifest.test.mjs"],
            "gui-portable",
            phase="commit",
        )
        if needs_gui_manifest_fast(selection):
            add(
                "gui-manifest-fast",
                ["make", "gui-manifest-fast"],
                "gui-portable",
                requires=("node-24.22.1",),
                phase="commit",
            )
        add(
            "gui-renderer-boundary",
            [
                "sh",
                "-eu",
                "-c",
                "pnpm --dir clients/gui exec vp test run oxlint-plugin-areal/rules.test.ts && "
                "pnpm --dir clients/gui exec vp lint --config oxlint.renderer-boundary.json "
                'renderer packages/client packages/remote packages/remote-client packages/ui-web packages/harness-ui packages/ui-contracts "$PWD/packages/ui-tokens"',
            ],
            "gui-portable",
            requires=("node-24.22.1",),
            phase="commit",
        )
        desktop, ui, renderer = gui_builds("portable:", "gui-portable-build", phase="commit")
        # preflight 已按摘要校验 desktop 和 ui。design-build 与消费端没有生产端的任务缓存，
        # 直接执行目标任务，避免 Vite+ 递归重建并覆盖后续检查或归档要复用的产物。
        suite = ["exec", "vp", "run", "--ignore-depends-on"]
        portable_design = "portable:design-build"
        add(
            portable_design,
            ["pnpm", "--dir", "clients/gui", *suite, "design-build"],
            "gui-portable-build",
            (desktop, ui),
            ("node-24.22.1",),
            phase="full",
        )
        for name, command, needs_base in (
            ("gui-check", ["run", "check"], True),
            ("gui-design-contracts", [*suite, "design-suite"], True),
            ("gui-types", [*suite, "types-suite"], False),
            ("gui-public", [*suite, "verify-ci-suite"], True),
            ("gui-regressions", ["run", "test:regressions"], False),
        ):
            add(
                name,
                ["pnpm", "--dir", "clients/gui", *command],
                "gui-portable",
                (desktop, ui),
                phase="commit",
                requires_comparison_base=needs_base,
            )
        add(
            "gui-unit",
            ["pnpm", "--dir", "clients/gui", "run", "test:unit"],
            "gui-unit",
            (desktop, ui),
            ("node-24.22.1",),
            phase="full",
        )
        portable = {
            platform: [
                entry["script"]
                for entry in manifest
                if platform in entry["platforms"]
                and entry["layer"] != "e2e"
                and entry["script"] not in PORTABLE_SPLIT_SCRIPTS
                and "core-binary" not in entry["requires"]
                and "macos-tools" not in entry["requires"]
            ]
            for platform in ("darwin", "linux")
        }
        add(
            "gui-portable",
            ["node", "clients/gui/scripts/run-portable-tests.mjs", "--concurrency=4"],
            "gui-portable",
            (renderer,),
            ("node-24.22.1", "python3", "git"),
            expected=portable,
        )
        # clients/gui 的锁文件漏洞扫描由统一的 Dependency advisories（scripts/dependency-audit.py）承担，
        # 所有代码改动都会触发 audit 组，这里不再重复请求实时 npm 审计端点。
    if affected["relay"]:
        add(
            "relay-install",
            ["npm", "ci", "--prefix", "services/remote-relay"],
            "relay",
            requires=("node-24.22.1",),
        )
        add(
            "relay-contracts",
            ["pnpm", "--dir", "clients/gui", "test:remote-relay"],
            "relay",
            ("relay-install", "portable:renderer", "gui-linux-core-build"),
            ("node-24.22.1", "openssl"),
        )
    if affected["relay_domains"]:
        if "verify-core-build" not in seen_ids:
            add(
                "verify-core-build",
                [
                    "python3",
                    "scripts/core-cache.py",
                    "restore-or-build",
                    "--target-os",
                    "Linux",
                    "--target-arch",
                    "X64",
                    "--cache-dir",
                    "target/ci/core-prebuilt",
                    "--manifest-out",
                    "target/ci/linux-core-manifest.json",
                    "--pack-out",
                    "target/ci/core-prebuilt-pack",
                ],
                "verify-build",
                platforms=("linux",),
            )
        add(
            "domain-relay-install",
            ["npm", "ci", "--prefix", "services/remote-relay", "--ignore-scripts"],
            "relay-domains",
            requires=("node-24.22.1",),
            platforms=("linux",),
        )
        add(
            "domain-relay-contracts",
            [
                "node",
                "--test",
                "scripts/tests/test_verify_domain_contract.mjs",
            ],
            "relay-domains",
            ("domain-relay-install", "verify-core-build"),
            ("node-24.22.1", "openssl"),
            platforms=("linux",),
        )
    if affected["script_tests"] and not affected["verify"]:
        add("scripts", ["make", "script-test"], "verify", phase="commit")
    if affected["verify"]:
        # 受信任且确认同仓 head 归属的 PR 仅改已知工作区 crate 内的 .rs 文件时，按反向依赖闭包执行定向 clippy，
        # 避免 clippy-driver 重复扫描未受影响 crate；fork/缺失 head.repo、全局配置、非 .rs 文件及 merge_group/main 保守跑全量 make lint。
        clippy_packages = (
            rust_clippy_packages(root, test_inputs)
            if trusted_pr
            and same_repo_pr
            and selection_mode == "diff"
            and not affected["unknown"]
            and not require_native
            else None
        )
        rust_lint_cmd = (
            [
                "cargo",
                "clippy",
                "--locked",
                *[arg for package in sorted(clippy_packages) for arg in ("-p", package)],
                "--all-targets",
                "--",
                "-D",
                "warnings",
            ]
            if clippy_packages
            else ["make", "lint"]
        )
        # rust-lint 的 cargo clippy --all-targets 已包含类型检查，不再单独重复跑 cargo check。
        add("rust-lint", rust_lint_cmd, "verify", phase="commit")
        for name, target in (
            ("sdk", "sdk-test"),
            ("scripts", "script-test"),
            ("cordis", "cordis-pin"),
        ):
            add(
                name,
                ["make", target],
                "verify",
                phase="full",
            )
        if "verify-core-build" not in seen_ids:
            add(
                "verify-core-build",
                [
                    "python3",
                    "scripts/core-cache.py",
                    "restore-or-build",
                    "--target-os",
                    "Linux",
                    "--target-arch",
                    "X64",
                    "--cache-dir",
                    "target/ci/core-prebuilt",
                    "--manifest-out",
                    "target/ci/linux-core-manifest.json",
                    "--pack-out",
                    "target/ci/core-prebuilt-pack",
                ],
                "verify-build",
                platforms=("linux",),
            )
        add(
            "rust-doc-tests",
            [
                "cargo",
                "test",
                "--doc",
                "--locked",
                "--workspace",
                "--exclude",
                "areal-runtime-exec-native",
            ],
            "verify-doc-tests",
            platforms=("linux",),
        )
        for name, target in (
            ("launcher", "launcher-test"),
            ("core-smoke", "smoke"),
        ):
            add(
                name,
                ["make", target],
                "verify-integration",
                ("verify-core-build",),
                platforms=("linux",),
            )
        for shard in RUST_TEST_SHARDS:
            packages = [
                name for name in shard["packages"] if rust_packages is None or name in rust_packages
            ]
            if not packages:
                continue
            filter_expr = " | ".join(f"package({package})" for package in packages)
            command = [
                "cargo",
                "nextest",
                "run",
                "--profile",
                "ci",
                "--archive-file",
                shard["archive_file"],
                "--workspace-remap",
                ".",
                "--no-fail-fast",
                "-E",
                filter_expr,
            ]
            if "partition" in shard:
                command.extend(["--partition", shard["partition"]])
            add(
                shard["id"],
                command,
                "verify-tests",
                ("verify-core-build",),
                platforms=("linux",),
            )
        for shard in LINUX_INTEGRATION_SHARDS:
            if "command" in shard:
                add(
                    shard["id"],
                    shard["command"],
                    "verify-integration",
                    ("verify-core-build",),
                    ("native-runtime",),
                    platforms=("linux",),
                )
        for name, command in (
            (
                "native-replay",
                [
                    "cargo",
                    "test",
                    "--locked",
                    "-p",
                    "areal-engine",
                    "--features",
                    "native-tests",
                    "--test",
                    "provider_replay",
                ],
            ),
            (
                "legacy-native-access",
                [
                    "cargo",
                    "test",
                    "--locked",
                    "-p",
                    "areal-app-server",
                    "--test",
                    "side_workspace_read",
                    "--",
                    "--ignored",
                ],
            ),
        ):
            add(
                name,
                command,
                "verify-integration",
                ("verify-core-build",),
                ("native-runtime",),
                platforms=("linux",),
            )
        add("native-core-build", ["make", "build"], "native", platforms=("darwin",))
        add(
            "native-client-uds",
            "cargo test --locked -p areal-client-transport --no-default-features --features uds".split(),
            "native",
            platforms=("darwin",),
        )
        for name, command in (
            ("native-backend", ["cargo", "test", "--locked", "-p", "areal-runtime-exec-native"]),
            (
                "native-transport",
                [
                    "cargo",
                    "test",
                    "--locked",
                    "-p",
                    "areal-runtime",
                    "--features",
                    "native-tests",
                    "--test",
                    "integration",
                    "native_transport::",
                ],
            ),
            (
                "native-macos-smoke",
                ["make", "macos-native-smoke"],
            ),
        ):
            add(
                name,
                command,
                "native",
                ("native-core-build",),
                ("native-runtime",),
                platforms=("darwin",),
            )
        security = [
            "--security-opt",
            "seccomp=unconfined",
            "--security-opt",
            "systempaths=unconfined",
            "--security-opt",
            "apparmor=unconfined",
        ]
        profile = ["docker", "run", "--rm", "--network", "none", *security]
        add(
            "container-native",
            [*profile, "areal-ci:runtime-tests"],
            "container",
            requires=("container-runtime",),
            platforms=("linux",),
        )
        add(
            "container-sandbox",
            [
                "python3",
                "-c",
                "import sys; sys.path.insert(0, 'tests/perf'); from perf import smoke_runtime_profile; raise SystemExit(smoke_runtime_profile('areal-ci:runtime'))",
            ],
            "container",
            requires=("container-profile",),
            platforms=("linux",),
        )
        add(
            "container-tools",
            [
                *profile,
                "-e",
                "IS_SANDBOX=1",
                "--mount",
                "type=bind,source={root},target=/repo,readonly",
                "-w",
                "/repo",
                "--entrypoint",
                "python3",
                "areal-ci:runtime",
                "scripts/native-tools-smoke.py",
                "--bin-dir",
                "/usr/local/bin",
                "--sandbox-profile",
                "outer-container-perf",
            ],
            "container",
            requires=("container-profile",),
            platforms=("linux",),
        )
        add(
            "container-js-dependencies",
            ["npm", "ci", "--ignore-scripts"],
            "container",
            requires=("node-24.22.1",),
            platforms=("linux",),
        )
        add(
            "container-unified",
            [
                *profile,
                "--mount",
                "type=bind,source={root},target=/repo,readonly",
                "--mount",
                "type=bind,source={root}/target/ci/unified,target=/evidence",
                "-w",
                "/repo",
                "-e",
                "AREAL_UNIFIED_BIN_DIR=/usr/local/bin",
                "-e",
                "AREAL_UNIFIED_EVIDENCE_DIR=/evidence",
                "--entrypoint",
                "node",
                "areal-ci:runtime",
                "scripts/unified-execution-smoke.mjs",
            ],
            "container",
            ("container-js-dependencies",),
            ("container-profile",),
            platforms=("linux",),
        )
        add(
            "container-ownership",
            [
                "docker",
                "run",
                "--rm",
                "--network",
                "none",
                "--entrypoint",
                "python3",
                "--mount",
                "type=bind,source={root},target=/repo,readonly",
                "-w",
                "/repo",
                "areal-ci:runtime",
                "tests/perf/perf.py",
                "self-test",
            ],
            "container",
            requires=("container-profile",),
            platforms=("linux",),
        )

    if affected["gui"]:
        # JS/TS 生产产物统一由 Linux gui-linux-build（portable:*）单次构建并跨平台复用，
        # macOS 生产者仅负责 Core/Runtime 二进制恢复或构建，不再重复编译前端与桌面脚本。
        add(
            "gui-core-build",
            [
                "python3",
                "scripts/core-cache.py",
                "restore-or-build",
                "--target-os",
                "macOS",
                "--target-arch",
                "ARM64",
                "--cache-dir",
                "target/ci/core-prebuilt",
                "--manifest-out",
                "target/ci/gui/macos-core-manifest.json",
                "--pack-out",
                "target/ci/core-prebuilt-pack",
            ],
            "gui-build",
            platforms=("darwin",),
        )
        for entry in manifest:
            if (
                entry["layer"] != "e2e"
                and "macos-tools" in entry["requires"]
                and "core-binary" not in entry["requires"]
            ):
                add(
                    "native-contract:" + entry["script"],
                    ["pnpm", "--dir", "clients/gui", "run", entry["script"]],
                    "gui-native-checks",
                    ("gui-core-build", "portable:renderer", "portable:desktop"),
                    tuple(sorted(set(entry["requires"]) - {"gui-build"})),
                    platforms=("darwin",),
                )
        # test:browser-contracts 已在 Linux GUI portable contracts 全量执行；macOS 仅保留含 darwin 专用握手分支的 test:core-process。
        add(
            "macos-process",
            ["pnpm", "--dir", "clients/gui", "test:core-process"],
            "gui-native-checks",
            ("gui-core-build", "portable:renderer", "portable:desktop"),
            platforms=("darwin",),
        )
        for name, command in (
            (
                "design-conversation",
                ["pnpm", "--dir", "clients/gui", "test:design", "--", "--conversation-system"],
            ),
            (
                "design-popups",
                ["pnpm", "--dir", "clients/gui", "test:design", "--", "--popup-anchors"],
            ),
        ):
            add(
                name,
                command,
                "gui-browser",
                ("portable:renderer", "portable:design-build"),
                ("browser", "node-24.22.1"),
                platforms=("darwin", "linux"),
            )
        add(
            "gui-linux-core-build",
            [
                "python3",
                "scripts/core-cache.py",
                "restore-or-build",
                "--target-os",
                "Linux",
                "--target-arch",
                "X64",
                "--cache-dir",
                "target/ci/core-prebuilt",
                "--manifest-out",
                "target/ci/gui/linux-core-manifest.json",
            ],
            "gui-web-core-build",
            platforms=("linux",),
        )
        linux_core_tests = [
            entry["script"]
            for entry in manifest
            if "linux" in entry["platforms"]
            and entry["layer"] != "e2e"
            and "core-binary" in entry["requires"]
            and (not relay_only or "remote" in entry["areas"])
        ]
        darwin_only_core_tests = [
            entry["script"]
            for entry in manifest
            if "darwin" in entry["platforms"]
            and "linux" not in entry["platforms"]
            and entry["layer"] != "e2e"
            and "core-binary" in entry["requires"]
        ]
        if linux_core_tests:
            add(
                "linux-core-contracts",
                ["node", "clients/gui/scripts/run-portable-tests.mjs", "--core-contracts"],
                "linux-core-contracts",
                ("gui-linux-core-build", "portable:renderer", "portable:desktop"),
                ("node-24.22.1", "native-runtime"),
                platforms=("linux",),
                expected={"linux": linux_core_tests},
            )
        if darwin_only_core_tests:
            add(
                "core-contracts",
                ["node", "clients/gui/scripts/run-portable-tests.mjs", "--core-contracts"],
                "core-contracts",
                ("gui-core-build", "portable:renderer", "portable:desktop"),
                ("node-24.22.1", "native-runtime"),
                platforms=("darwin",),
                expected={"darwin": darwin_only_core_tests},
            )
        for entry in manifest:
            if entry.get("ciSmoke") or "smoke:" + entry["script"] in required_journey_checks:
                if (
                    entry["script"] == "test:browser-navigation"
                    and trusted_pr
                    and selection_mode == "diff"
                    and paths
                    and NAVIGATION_UNRELATED.issuperset(selection)
                    and "smoke:test:browser-navigation" not in required_journey_checks
                ):
                    continue
                reqs = set(entry["requires"])
                browser_only = (
                    "browser" in reqs and "electron" not in reqs and "core-binary" not in reqs
                )
                linux_web_core = (
                    "linux" in entry["platforms"]
                    and "core-binary" in reqs
                    and "electron" not in reqs
                    and bool(reqs & {"browser", "chrome"})
                    and entry["script"] in QUALIFIED_LINUX_WEB_CORE_SCRIPTS
                )
                if browser_only:
                    add(
                        "smoke:" + entry["script"],
                        ["pnpm", "--dir", "clients/gui", "run", entry["script"]],
                        "gui-browser",
                        ("portable:renderer", "portable:design-build"),
                        tuple(sorted(reqs - {"gui-build"})) + ("node-24.22.1",),
                        platforms=tuple(p for p in entry["platforms"] if p in ("darwin", "linux")),
                    )
                elif linux_web_core:
                    add(
                        "smoke:" + entry["script"],
                        ["pnpm", "--dir", "clients/gui", "run", entry["script"]],
                        "gui-web-core",
                        ("gui-linux-core-build", "portable:renderer", "portable:desktop"),
                        tuple(sorted(reqs - {"core-binary", "gui-build"}))
                        + ("node-24.22.1", "native-runtime"),
                        platforms=("linux",),
                    )
                else:
                    add(
                        "smoke:" + entry["script"],
                        ["pnpm", "--dir", "clients/gui", "run", entry["script"]],
                        "smoke",
                        ("gui-core-build", "portable:renderer", "portable:desktop"),
                        tuple(sorted(reqs - {"core-binary", "gui-build"})) + ("node-24.22.1",),
                        platforms=tuple(p for p in entry["platforms"] if p == "darwin"),
                    )
    if relay_only:
        # 传输测试读取 renderer 产物并启动 Host。协议一致性测试也经真实中继连接，
        # 保留两组检查及同次构建的完整产物校验，其他 GUI 旅程不消费中继服务。
        required = {"gui-portable-build", "gui-web-core-build", "relay", "linux-core-contracts"}
        items = [item for item in items if item["group"] not in WORKFLOW_GROUPS["gui"] - required]
    # clients/cli 生成 GUI 用来启动 Host 的 areal。只有新旧差异并集也限于 CLI
    # 和文档时，才能移除独立前端检查与使用夹具的原生合同。
    if (
        selection_mode == "diff"
        and affected["gui"]
        and not require_native
        and not affected["audit"]
        and not affected_journeys
        and all(
            path.startswith(("clients/cli/", "docs/"))
            and _normalize_posix_path(path) == path
            and ".." not in Path(path).parts
            for path in selection
        )
    ):
        unrelated = {"gui-health", "gui-portable", "gui-unit", "gui-browser", "gui-native-checks"}
        items = [item for item in items if item["group"] not in unrelated]
    journey_registry.validate_checks(registry, items, affected_journeys)
    for contract in journey_evidence.values():
        item = next(item for item in items if item["id"] == contract["check"])
        if "journeyEvidence" in item:
            raise ValueError("a business evidence runner must belong to one journey")
        item["journeyEvidence"] = {
            "journeyId": contract["journeyId"],
            "terminalFacts": contract["terminalFacts"],
        }
    production_tasks = {
        "portable:desktop": "desktop-build",
        "portable:ui": "ui-build",
        "portable:renderer": "build-suite",
    }
    for item in items:
        if item["id"] in production_tasks:
            item["productionTask"] = production_tasks[item["id"]]
    selected_tier = "full-native"
    deferred_groups = frozenset()
    owned = impact(paths) if safety_paths is not None else affected
    if selection_mode == "diff" and owned["code"] and not affected["unknown"]:
        if verified_queue(queue_governance) and eligible_for_all_macos(paths, owned):
            selected_tier = "pr-all-macos"
            deferred_groups = ALL_MACOS_GROUPS
        elif (
            merge_queue_tiering
            and not queue_governance
            and all(is_fast_renderer_path(path) for path in owned["code"])
        ):
            selected_tier = "pr-fast-renderer"
            deferred_groups = DEFERRED_MACOS_GROUPS
    tiering = {
        "enabled": bool(merge_queue_tiering or deferred_groups),
        "tier": selected_tier,
        "deferredGroups": sorted(deferred_groups),
    }
    if selected_tier == "pr-all-macos":
        tiering["governanceProof"] = queue_governance
    for item in items:
        item["executionTier"] = "merge-queue" if item["group"] in deferred_groups else "pr-push"
    items.sort(
        key=lambda item: 1 if item["id"] == "schema" else 0 if item["phase"] == "commit" else 2
    )
    plan = {
        "schemaVersion": 1,
        "source": source,
        "selectionMode": selection_mode,
        "comparisonBase": comparison_base,
        "tiering": tiering,
        "paths": paths,
        "fallbackPaths": affected["unknown"],
        "affectedJourneys": affected_journeys,
        "journeyAuthorities": journey_authorities,
        "journeyChecks": journey_checks,
        "journeyEvidence": journey_evidence,
        "items": items,
    }
    if safety_paths is not None:
        plan["safetyPaths"] = safety_paths
    plan["planHash"] = canonical_plan_hash(plan)
    return plan


def smoke_matrix(plan, manifest):
    entries = {entry["script"]: entry for entry in manifest}
    return {
        "include": [
            {
                "scenario": entries[item["command"][-1]].get("ciSmoke")
                or item["command"][-1].removeprefix("test:"),
                "script": item["command"][-1],
            }
            for item in plan["items"]
            if item["group"] == "smoke"
        ]
    }


def macos_partitions(plan):
    """同机合同不可拆分，先把最长任务分给当前负载最轻的分片。"""
    items = [item for item in plan["items"] if item.get("executionTier", "pr-push") == "pr-push"]
    contracts = [item for item in items if item["group"] in {"core-contracts", "gui-native-checks"}]
    tasks = [
        (SMOKE_DURATION_ESTIMATES_S.get(item["id"], 120), [item])
        for item in items
        if item["group"] == "smoke"
    ]
    if contracts:
        tasks.append((MACOS_CONTRACTS_S, contracts))
    cap = 3 if any(item["group"] == "native" for item in items) else 2
    bins = [[] for _ in range(min(cap, len(tasks)))]
    weights = [0] * len(bins)
    for weight, batch in sorted(tasks, key=lambda task: (-task[0], task[1][0]["id"])):
        index = min(range(len(bins)), key=weights.__getitem__)
        weights[index] += weight
        bins[index].extend(batch)
    return bins


def smoke_shards(plan, manifest):
    entries = {entry["script"]: entry for entry in manifest}
    rows = []
    for index, batch in enumerate(macos_partitions(plan), start=1):
        groups = {item["group"] for item in batch}
        smoke = [item for item in batch if item["group"] == "smoke"]
        scripts = [item["command"][-1] for item in smoke]
        rows.append(
            {
                "shard": f"shard-{index}",
                "items": ",".join(item["id"] for item in smoke),
                "scenarios": ",".join(
                    entries[script].get("ciSmoke") or script.removeprefix("test:")
                    for script in scripts
                ),
                "core": "core-contracts" in groups,
                "native": "gui-native-checks" in groups,
            }
        )
    return {"include": rows}


def web_core_shards(plan, manifest, buckets=3):
    """按实测时长 LPT 装桶，将 Linux 必选 Web+Core 旅程均衡装入 3 片，降低安装税与并发占用。"""
    entries = {entry["script"]: entry for entry in manifest}
    web_core_items = [
        item
        for item in plan["items"]
        if item["group"] == "gui-web-core"
        and item["id"].startswith("smoke:")
        and item.get("executionTier", "pr-push") == "pr-push"
    ]
    if not web_core_items:
        return {"include": []}
    count = max(1, min(buckets, len(web_core_items)))
    ordered = sorted(
        web_core_items,
        key=lambda item: (-WEB_CORE_DURATION_ESTIMATES_S.get(item["id"], 45.0), item["id"]),
    )
    bins = [{"weight": 0.0, "items": [], "scenarios": []} for _ in range(count)]
    for item in ordered:
        target = min(bins, key=lambda bucket: (bucket["weight"], len(bucket["items"])))
        target["weight"] += WEB_CORE_DURATION_ESTIMATES_S.get(item["id"], 45.0)
        target["items"].append(item["id"])
        script = item["id"].removeprefix("smoke:")
        entry = entries.get(script, {})
        target["scenarios"].append(entry.get("ciSmoke") or script.removeprefix("test:"))
    return {
        "include": [
            {
                "shard": f"web-core-{index + 1}",
                "items": ",".join(bucket["items"]),
                "scenarios": ",".join(bucket["scenarios"]),
            }
            for index, bucket in enumerate(bins)
            if bucket["items"]
        ]
    }


def linux_web_core_required_matrix(plan, manifest):
    """选出已达 10/10 准入资格并迁入 Linux 必选门禁的零 Electron Web+Core 旅程。"""
    entries = {entry["script"]: entry for entry in manifest}
    include = []
    for item in plan["items"]:
        if (
            item["group"] != "gui-web-core"
            or not item["id"].startswith("smoke:")
            or item.get("executionTier", "pr-push") != "pr-push"
        ):
            continue
        script = item["id"].removeprefix("smoke:")
        entry = entries.get(script)
        if not entry:
            continue
        include.append(
            {
                "scenario": entry.get("ciSmoke") or script.removeprefix("test:"),
                "script": script,
                "item": item["id"],
            }
        )
    return {"include": include}


def linux_web_core_matrix(plan, manifest):
    """选出无 Electron 依赖、但带真实 Core 的 Linux 浏览器旅程，供影子运行与后续分流消费。"""
    if "linuxShadow" in plan:
        return plan["linuxShadow"]
    entries = {entry["script"]: entry for entry in manifest}
    include = []
    for item in plan["items"]:
        if item["group"] != "smoke" or not item["id"].startswith("smoke:"):
            continue
        script = item["id"].removeprefix("smoke:")
        entry = entries.get(script)
        if not entry:
            continue
        reqs = set(entry.get("requires", []))
        if (
            "linux" in entry.get("platforms", [])
            and "core-binary" in reqs
            and "electron" not in reqs
            and bool(reqs & {"browser", "chrome"})
        ):
            include.append(
                {
                    "scenario": entry.get("ciSmoke") or script.removeprefix("test:"),
                    "script": script,
                    "item": item["id"],
                    "requires": sorted(reqs),
                }
            )
    return {"include": include}


def portable_matrix(plan):
    # 便携测试运行器与静态合同各占约一半时间，共用同一个已验证的构建产物。
    planned = [
        item["id"]
        for item in plan["items"]
        if item["group"] == "gui-portable" and item.get("executionTier", "pr-push") == "pr-push"
    ]
    include = []
    for shard in ("static", "tests"):
        items = [name for name in planned if (name == "gui-portable") == (shard == "tests")]
        if items:
            include.append({"shard": shard, "items": ",".join(items)})
    return {"include": include}


def rust_test_matrix(plan):
    planned_ids = {
        item["id"] for item in plan["items"] if item.get("executionTier", "pr-push") == "pr-push"
    }
    selected = [shard for shard in RUST_TEST_SHARDS if shard["id"] in planned_ids]
    selected_shards = {shard["shard"] for shard in selected}
    host_fault_owner = None
    if selected_shards & {"host-1", "host-2"}:
        # runtime 分片仅需 ~32s（总计 ~53s），承载 fault-matrix (host) 后与 host-1/host-2 齐平且低于 engine-3，
        # 将 fault-matrix 移出 Verify 关键路径；仅当窄范围 PR 未调度 runtime 时回落到 host-1 保持完整覆盖。
        if "runtime" in selected_shards:
            host_fault_owner = "runtime"
        elif "host-1" in selected_shards:
            host_fault_owner = "host-1"
        else:
            host_fault_owner = "host-2"
    include = []
    for shard in selected:
        fault_matrix = ""
        if shard["shard"] == "engine-1":
            fault_matrix = "engine"
        elif shard["shard"] == host_fault_owner:
            fault_matrix = "host"
        include.append(
            {
                "shard": shard["shard"],
                "item": shard["id"],
                "archive": shard["archive"],
                "archive_file": shard["archive_file"],
                "fault_matrix": fault_matrix,
            }
        )
    return {"include": include}


def _extract_nextest_filter_packages(command):
    if not isinstance(command, list):
        return []
    for idx, token in enumerate(command):
        if token == "-E" and idx + 1 < len(command):
            return _NEXTEST_FILTER_PACKAGE_RE.findall(str(command[idx + 1]))
    return []


def nextest_build_plan(plan):
    """根据共享计划推导 linux-nextest-build 的打包范围：窄范围按 -p 与活跃归档裁剪，全量/主干保底 --workspace。"""
    active_items = [
        item for item in plan["items"] if item.get("executionTier", "pr-push") == "pr-push"
    ]
    items_by_id = {item["id"]: item for item in active_items}
    matrix = rust_test_matrix(plan)["include"]
    if not matrix:
        return {
            "mode": "none",
            "archives": [],
            "packages": [],
            "selectedPackages": [],
            "archivePackages": {},
            "archiveFiles": {},
            "faultMatrixPackages": {},
            "shards": [],
            "needEngine": False,
            "needHost": False,
            "needRuntime": False,
        }

    shard_entries = []
    selected_packages: set[str] = set()
    archive_packages: dict[str, set[str]] = {}
    fault_matrix_packages: dict[str, str] = {}
    for entry in matrix:
        item = items_by_id.get(entry["item"])
        if item is None:
            raise ValueError(f"rust_test_matrix item missing from active plan: {entry['item']}")
        pkgs = _extract_nextest_filter_packages(item.get("command", []))
        if not pkgs:
            raise ValueError(f"cannot determine nextest packages for planned item: {entry['item']}")
        archive = entry["archive"]
        selected_packages.update(pkgs)
        archive_packages.setdefault(archive, set()).update(pkgs)
        shard_meta = next(shard for shard in RUST_TEST_SHARDS if shard["shard"] == entry["shard"])
        shard_entries.append(
            {
                "shard": entry["shard"],
                "item": entry["item"],
                "archive": archive,
                "archive_file": entry["archive_file"],
                "partition": shard_meta.get("partition"),
                "packages": pkgs,
                "fault_matrix": entry["fault_matrix"],
            }
        )
        if entry["fault_matrix"] == "host":
            archive_packages.setdefault("host", set()).add("areal-host")
            fault_matrix_packages["host"] = "areal-host"
        elif entry["fault_matrix"] == "engine":
            archive_packages.setdefault("engine", set()).add("areal-engine")
            fault_matrix_packages["engine"] = "areal-engine"

    active_shards = {entry["shard"] for entry in shard_entries}
    all_needed_packages = set().union(*archive_packages.values())
    is_scoped = (
        not plan.get("selectionFallback")
        and plan.get("selectionMode") == "diff"
        and plan.get("tiering", {}).get("tier") != "main-cache-warm"
        and active_shards < ALL_RUST_TEST_SHARD_NAMES
        and all_needed_packages < PORTABLE_RUST_PACKAGES
    )
    if is_scoped:
        mode = "scoped"
        active_archives = [name for name in NEXTEST_ARCHIVE_ORDER if name in archive_packages]
        ordered_archive_packages = {
            name: [
                pkg
                for pkg in NEXTEST_ARCHIVE_DEFAULT_PACKAGES[name]
                if pkg in archive_packages[name]
            ]
            for name in active_archives
        }
        ordered_packages = [
            pkg for name in active_archives for pkg in ordered_archive_packages[name]
        ]
    else:
        mode = "workspace"
        active_archives = list(NEXTEST_ARCHIVE_ORDER)
        ordered_archive_packages = {
            name: list(NEXTEST_ARCHIVE_DEFAULT_PACKAGES[name]) for name in active_archives
        }
        ordered_packages = [
            pkg for name in active_archives for pkg in ordered_archive_packages[name]
        ]

    return {
        "mode": mode,
        "archives": active_archives,
        "packages": ordered_packages,
        "selectedPackages": [
            pkg
            for name in NEXTEST_ARCHIVE_ORDER
            for pkg in NEXTEST_ARCHIVE_DEFAULT_PACKAGES[name]
            if pkg in selected_packages
        ],
        "archivePackages": ordered_archive_packages,
        "archiveFiles": {name: NEXTEST_ARCHIVE_FILES[name] for name in active_archives},
        "faultMatrixPackages": fault_matrix_packages,
        "shards": shard_entries,
        "needEngine": "engine" in active_archives,
        "needHost": "host" in active_archives,
        "needRuntime": "runtime" in active_archives,
    }


def browser_matrix(plan):
    planned = {
        item["id"]
        for item in plan["items"]
        if item["group"] == "gui-browser" and item.get("executionTier", "pr-push") == "pr-push"
    }
    assigned = set()
    include = []
    for shard in BROWSER_SHARDS:
        items = [name for name in shard["items"] if name in planned]
        if items:
            assigned.update(items)
            include.append({"shard": shard["shard"], "items": ",".join(items)})
    remainder = sorted(planned - assigned)
    if remainder:
        include.append({"shard": "extra", "items": ",".join(remainder)})
    return {"include": include}


FAST_CONTAINER_FILES = frozenset(
    {
        "tests/e2e/docker/Dockerfile.ci-fast",
        "tests/e2e/docker/Dockerfile.ci-fast.dockerignore",
    }
)


def full_container_required(paths, event_name=None, fallback=False, selection_mode=None):
    if (
        fallback
        or selection_mode in {"conservative-full", "error-fallback"}
        or event_name in {"workflow_dispatch", "schedule"}
    ):
        return True
    return any(
        path not in FAST_CONTAINER_FILES
        and path.startswith(("tests/e2e/docker/", "runtime/exec-native/"))
        for path in paths
    )


def plan_requires_full_container(plan, event_name):
    return full_container_required(
        plan.get("safetyPaths", plan["paths"]),
        event_name,
        bool(plan.get("selectionFallback")),
        selection_mode=plan.get("selectionMode"),
    )


def require_result(needed, result):
    # 不适用必须由成功的路径判定明确声明，取消和意外 skip 都失败。
    return result == ("success" if needed else "skipped")


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base")
    parser.add_argument("--local-macos", action="store_true")
    parser.add_argument("--output", type=Path, default=ROOT / "target/ci/plan.json")
    parser.add_argument(
        "--merge-queue-tiering",
        action="store_true",
        help="Enable opt-in pr-fast-renderer tiering on pull_request events",
    )
    parser.add_argument(
        "--merge-queue-all-macos",
        action="store_true",
        help="Defer native checks only on eligible PRs with verified main queue rules",
    )
    parser.add_argument(
        "--merge-queue-linux-tiering",
        action="store_true",
        help="Defer heavy Linux suites on eligible same-repo PRs when main merge queue is verified",
    )
    parser.add_argument(
        "--slim-main-push",
        action="store_true",
        help="Run cache-warmer producers only on verified refs/heads/main push events",
    )
    parser.add_argument(
        "--macos-verify-only",
        action="store_true",
        help="Keep Verify native macOS checks while omitting GUI macOS groups on Verify workflow_dispatch",
    )
    args = parser.parse_args()
    plan = repository_plan(
        ROOT,
        args.base,
        local_macos=args.local_macos,
        merge_queue_tiering=args.merge_queue_tiering,
        merge_queue_all_macos=args.merge_queue_all_macos,
        merge_queue_linux_tiering=args.merge_queue_linux_tiering,
        slim_main_push=args.slim_main_push,
        macos_verify_only=args.macos_verify_only,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(plan, indent=2, ensure_ascii=False) + "\n")
    active_items = [
        item for item in plan["items"] if item.get("executionTier", "pr-push") == "pr-push"
    ]
    active_groups = {item["group"] for item in active_items}
    manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())
    matrix = smoke_matrix(plan, manifest)
    shards = smoke_shards(plan, manifest)
    browsers = browser_matrix(plan)
    web_core_required = linux_web_core_required_matrix(plan, manifest)
    web_core_required_shards = web_core_shards(plan, manifest)
    web_core = linux_web_core_matrix(plan, manifest)
    rust_tests = rust_test_matrix(plan)
    nextest_plan = nextest_build_plan(plan)
    planned_ids = {item["id"] for item in active_items}
    linux_integration_matrix = {
        "include": [
            {
                "shard": shard["shard"],
                "items": ",".join(item_id for item_id in shard["items"] if item_id in planned_ids),
            }
            for shard in LINUX_INTEGRATION_SHARDS
            if shard["shard"] != "extended"
            and any(item_id in planned_ids for item_id in shard["items"])
        ]
    }
    lint_items = [
        item["id"]
        for item in active_items
        if item["group"] == "early" or item["id"] in {"rust-lint", "cordis"}
    ]
    script_items = [
        item["id"]
        for item in active_items
        if item["group"] == "verify" and item["id"] not in {"rust-lint", "cordis"}
    ]
    host = []
    if lint_items:
        has_early = any(item["group"] == "early" for item in active_items)
        has_verify_lint = any(item["id"] in {"rust-lint", "cordis"} for item in active_items)
        targets = [
            name for name, present in (("early", has_early), ("verify", has_verify_lint)) if present
        ]
        host.append(
            {
                "os": "ubuntu-24.04",
                "name": "Linux static and lint",
                "target": ",".join(targets),
                "items": ",".join(lint_items) if has_verify_lint or script_items else "",
                "setup": (
                    ("rust-lint" if has_early else "rust-lint-only")
                    if has_verify_lint
                    else "early-docs"
                ),
                "log": "lint" if has_verify_lint or script_items else "verify",
                "rust_cache": has_verify_lint,
            }
        )
    if script_items:
        host.append(
            {
                "os": "ubuntu-24.04",
                "name": "Linux SDK and scripts",
                "target": "verify",
                "items": ",".join(script_items),
                "setup": "setup-node",
                "log": "scripts",
                "rust_cache": False,
            }
        )
    container_full = plan_requires_full_container(plan, os.environ.get("GITHUB_EVENT_NAME"))
    outputs = {
        name.replace("-", "_"): str(name in active_groups).lower()
        for name in set().union(*WORKFLOW_GROUPS.values())
    }
    outputs.update(
        advisory_audit=str(plan.get("advisoryAudit", False)).lower(),
        gui=str(bool(active_groups & WORKFLOW_GROUPS["gui"])).lower(),
        release=str(applicable("release", plan.get("safetyPaths", plan["paths"]))).lower(),
        smoke_matrix=json.dumps(matrix, separators=(",", ":")),
        smoke_shards=json.dumps(shards, separators=(",", ":")),
        portable_matrix=json.dumps(portable_matrix(plan), separators=(",", ":")),
        browser_matrix=json.dumps(browsers, separators=(",", ":")),
        web_core_required_matrix=json.dumps(web_core_required, separators=(",", ":")),
        web_core_shards=json.dumps(web_core_required_shards, separators=(",", ":")),
        web_core_matrix=json.dumps(web_core, separators=(",", ":")),
        rust_test_matrix=json.dumps(rust_tests, separators=(",", ":")),
        nextest_build_mode=nextest_plan["mode"],
        nextest_need_engine=str(nextest_plan["needEngine"]).lower(),
        nextest_need_host=str(nextest_plan["needHost"]).lower(),
        nextest_need_runtime=str(nextest_plan["needRuntime"]).lower(),
        linux_integration_matrix=json.dumps(linux_integration_matrix, separators=(",", ":")),
        container_full=str(container_full).lower(),
        host_matrix=json.dumps({"include": host}, separators=(",", ":")),
        plan_hash=plan["planHash"],
        input_hash=plan["source"]["inputHash"],
        comparison_base=plan.get("comparisonBase") or "",
        selection_mode=plan.get("selectionMode", "diff"),
        tiering_enabled=str(bool(plan["tiering"]["enabled"])).lower(),
        selected_tier=plan["tiering"]["tier"],
        deferred_groups=",".join(plan["tiering"]["deferredGroups"]),
    )
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            for name, value in outputs.items():
                print(f"{name}={value}", file=output)
    print(
        json.dumps(
            {
                "source": plan["source"],
                "tiering": plan["tiering"],
                "required": [item["id"] for item in plan["items"]],
                "fallbackPaths": plan["fallbackPaths"],
            },
            ensure_ascii=False,
        )
    )
