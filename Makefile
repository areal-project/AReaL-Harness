.DEFAULT_GOAL := help
SHELL := /bin/sh

# 传给 server 和 tui 子命令的附加参数；模型凭据沿用环境变量。
PREFIX ?= /usr/local
DESTDIR ?=

ARGS ?=
CI_BASE ?=
LOCAL_CARGO := python3 scripts/local-cargo.py
export RUST_TEST_THREADS ?= 4
test_args = $(CARGO_TEST_ARGS) $(if $(filter --,$(CARGO_TEST_ARGS)),,--) $(1)
PYTHON_SOURCES := scripts tests
WORKGROUP_ENV = AREAL_WORKGROUP_RUNTIME="$(CURDIR)/target/debug/areal-runtime" AREAL_WORKGROUP_HELPER="$(CURDIR)/target/debug/areal-runtime-fs"

# Make 将 -- 后的单词视为目标；附加参数统一通过 ARGS 传递。
ifneq (,$(filter --%,$(MAKECMDGOALS)))
$(error Make 不透传 -- 后的参数。请使用 make tui ARGS='--prompt hello' 或直接运行 target/debug/areal --prompt hello)
endif

.PHONY: help fetch build release release-local check fmt fmt-check lint test test-core \
	test-protocol test-concurrency verify smoke server tui schemas docs clean \
	capacity capacity-primitives capacity-core perf runtime test-runtime runtime-smoke verify-runtime git-auth-smoke \
	cordis-pin update-cordis sdk-test harness harness-smoke harness-smoke-core harness-smoke-extended macos-native-smoke native-macos-tools-smoke verify-harness \
	setup setup-node sdk-build script-test launcher-test workgroup-smoke unified-execution-smoke delegation-permissions-smoke capacity-workgroup local-service-smoke upgrade-smoke tui-upgrade-smoke \
	verify-native release-macos-checks integration-boundaries ci-preflight ci-gui-static ci-gui-health \
	ci-gui-portable ci-core-contracts workflow-lint hooks-install check-changed pre-review baseline-diff agent-setup check-refs check-transitional check-rust-size check-public-hygiene check-gate-delta fault-matrix check-fault-isolation-gates check-nsh-version nsh-typecheck release-acceptance-summary \
	training-export training-check training-smoke verification-evidence compare-journey-triage host-protocol-static core-cache-key verify-scripts-test verify-p0-scorecard

verification-evidence: ## 校验一份 ci-preflight 结构化 evidence 报告；REPORT=<report.json>
	@test -n "$(REPORT)" || { echo 'REPORT is required' >&2; exit 2; }
	python3 scripts/verification-evidence.py "$(REPORT)"

compare-journey-triage: ## 对最近相关提交生成旅程分流新旧流程对照；ARGS 可传 --limit/--output
	python3 scripts/compare-journey-triage.py $(ARGS)

help: ## 显示常用操作（默认目标）
	@printf '%s\n' '用法：make <target> [ARGS="..."]' ''
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z0-9_-]+:.*## / {printf "  %-22s %s\n", $$1, $$2}' $(MAKEFILE_LIST)
	@printf '%s\n' '' "参数示例：make tui ARGS='--resume THREAD_ID'" "交互式性能测试：make perf"

agent-setup: ## 云端 Agent 容器：固定工具链、系统依赖、预构建，写 target/agent-env.json
	bash scripts/agent-setup.sh

setup: fetch setup-node ## 安装锁定的格式工具和两套 SDK 开发依赖
	uv sync --locked --only-group dev

setup-node: ## 安装原生 smoke 和两套 SDK 所需的锁定 Node 依赖
	npm ci --ignore-scripts
	npm --prefix runtime/sdk-typescript ci --ignore-scripts
	npm --prefix core/sdk-typescript ci --ignore-scripts

fetch: ## 下载 Cargo.lock 中的依赖
	cargo fetch --locked

build: ## 构建整个 workspace（debug）
	python3 scripts/prepare-runtime-shell.py --profile debug
	$(LOCAL_CARGO) build --locked --workspace --timings
	python3 scripts/verification.py record-core --profile debug

release: ## 构建整个 workspace（release）
	python3 scripts/prepare-runtime-shell.py --profile release
	$(LOCAL_CARGO) build --locked --workspace --release --timings
	python3 scripts/verification.py record-core --profile release

release-local: ## 本地打包快速 release（关闭 ThinLTO，仅编译入包二进制）
	python3 scripts/prepare-runtime-shell.py --profile release-local
	$(LOCAL_CARGO) build --locked --profile release-local -p areal-cli -p areal-runtime -p areal-runtime-fs --timings
	python3 scripts/verification.py record-core --profile release-local

check: ## 类型检查整个 workspace 和测试目标
	$(LOCAL_CARGO) check --locked --workspace --all-targets

fmt: ## 格式化 Rust、TypeScript/JavaScript 和 Python
	cargo fmt --all
	uv run --locked --only-group dev ruff format $(PYTHON_SOURCES)
	npm run format

fmt-check: ## 检查各语言格式，不修改文件
	cargo fmt --all -- --check
	uv run --locked --only-group dev ruff format --check $(PYTHON_SOURCES)
	npm run format:check

lint: ## Rust / Python 静态检查
	$(LOCAL_CARGO) clippy --locked --workspace --all-targets -- -D warnings
	uv run --locked --only-group dev ruff check $(PYTHON_SOURCES)

test: build ## 构建匹配 Runtime 后运行 workspace 测试（不含显式容量测试）
	AREAL_TEST_BIN_DIR="$${AREAL_TEST_BIN_DIR:-$(CURDIR)/target/debug}" $(LOCAL_CARGO) test --locked --workspace --no-fail-fast $(CARGO_TEST_ARGS)

test-core: ## 运行 Core 模型、会话和并发测试
	$(LOCAL_CARGO) test --locked -p areal-engine $(CARGO_TEST_ARGS)

test-protocol: ## 运行 app-server 契约与连接测试
	$(LOCAL_CARGO) test --locked -p areal-app-server $(CARGO_TEST_ARGS)

test-concurrency: ## 运行并发原语行为测试
	$(LOCAL_CARGO) test --locked -p areal-engine --test concurrency $(CARGO_TEST_ARGS)

cordis-pin: ## 核对 Cordis 的 Git 来源、lockfile 和 pins.json
	python3 scripts/cordis-pin.py

update-cordis: ## 更新 Cordis main 并同步 pin；随后运行 verify 与 verify-runtime
	cargo update -p cordis-rs
	python3 scripts/cordis-pin.py --write

test-runtime: cordis-pin ## Runtime 组件、权限、去重、撤销竞态与私有传输测试
	python3 scripts/prepare-runtime-shell.py --profile debug
	cargo test --locked -p areal-runtime-protocol -p areal-runtime-client -p areal-runtime-fs -p areal-runtime-supervisor -p areal-runtime-exec-native -p areal-runtime $(CARGO_TEST_ARGS)

runtime: ## 启动私有 stdio Runtime；ARGS 指定 --workspace
	python3 scripts/prepare-runtime-shell.py --profile debug
	cargo build --locked -p areal-runtime-exec-native --bin areal-runtime-reaper
	cargo run --locked -p areal-runtime -- $(ARGS)

# CI 已校验并还原同提交 Linux Core 产物时设置 AREAL_PREBUILT_CORE=1，避免下游集成 job 重复编译 workspace。
CORE_BUILD_DEP := $(if $(AREAL_PREBUILT_CORE),,build)

runtime-smoke: cordis-pin $(CORE_BUILD_DEP) ## 构建 Runtime 并验证原生执行后端
	python3 scripts/runtime-smoke.py $(ARGS)
	python3 scripts/runtime-fs-smoke.py $(ARGS)

verify-runtime: ## 顺序运行 Runtime 行为测试和真实 sandbox 验收
	$(MAKE) test-runtime
	$(MAKE) runtime-smoke

verify: ## 常规验收：格式、静态检查、Rust/SDK/Python 测试与 TUI 冒烟
	$(MAKE) cordis-pin
	$(MAKE) -j2 fmt-check sdk-test script-test
	$(MAKE) lint desktop-schema-check
	$(MAKE) test
	$(MAKE) launcher-test smoke

workflow-lint: ## 校验 GitHub Actions workflow
	python3 scripts/check-workflows.py

hooks-install: ## 显式安装仓库的推送前门禁
	python3 scripts/git-hooks.py install --base "$(CI_BASE)"

baseline-diff: ## 基准与当前各跑一遍 CMD，只报状态变化；BASE=<提交> CMD='<测试命令>' [PREPARE='<基准准备命令>']
	@test -n "$(BASE)" -a -n "$(CMD)" || { echo "用法：make baseline-diff BASE=<提交> CMD='<测试命令>'" >&2; exit 2; }
	python3 scripts/baseline-diff.py --base "$(BASE)" --command "$(CMD)" --prepare "$(PREPARE)"

check-refs: ## 脚本、测试清单、CI、文档之间的名字一致性；无入口脚本只减不增
	python3 scripts/check-references.py

check-transitional: ## 名字带 legacy/compat 的代码要写“过渡：到 <版本> 删”，到期报错；存量只减不增
	python3 scripts/check-transitional.py

check-rust-size: ## 输出 Rust 文件体积优化信号（不作为失败门禁）
	python3 scripts/check-rust-size.py

check-public-hygiene: ## 检查全仓不含内部域名/词汇、本机路径与高置信密钥
	python3 scripts/check-public-hygiene.py

check-gate-delta: ## 比对测试禁用与 GUI 预算变化，CI_BASE 指定基准提交
	python3 scripts/check-gate-delta.py --base "$(CI_BASE)" $(ARGS)

fault-matrix: $(CORE_BUILD_DEP) ## 五类故障隔离回归，需先安装根目录 Node 依赖
	node scripts/fault-matrix.mjs

check-fault-isolation-gates: ## 定向静态门禁：拦截裸 read_dir、无界 HTTP 读取、Host 主循环同步凭据调用、裸 localStorage 与空壳 ErrorBoundary
	python3 scripts/check-fault-isolation-gates.py

check-nsh-version: ## 核对全仓 NSH 固定版本与校验和（workflow、脚本、补丁与独立 Cargo.toml/Cargo.lock）与唯一真源一致
	python3 scripts/check-nsh-version.py

.PHONY: nsh-smoke
nsh-smoke: ## 显式运行完整 NSH 冒烟和 macOS 视觉矩阵
	bash clients/nsh/scripts/smoke.sh --require-nsh

nsh-typecheck: ## 使用已提交的 NSH 声明快照执行零编译 TypeScript 类型检查与非空洞反例校验
	python3 scripts/sync-nsh-types.py --typecheck
	python3 -m unittest scripts/tests/nsh_typecheck_negative.py

.PHONY: gui-manifest-fast
gui-manifest-fast: ## 核对真实脚本依赖和 GUI 测试的 CI 平台归属
	node clients/gui/scripts/test-manifest.mjs
	python3 -m unittest \
		scripts.tests.test_ci_contracts.CiContracts.test_qualified_linux_web_core_suites_move_out_of_macos_smoke_into_required_linux_gate \
		scripts.tests.test_architecture_journeys.ArchitectureAndJourneys.test_linux_web_core_matrix_selects_headless_real_core_web_journeys_only

pre-review: ## 发审前按本次改动面一键快检（公开卫生、格式、clippy、vp check、copy-budget、ui-honesty、协议与文档）
	@python3 scripts/pre-review.py $(ARGS)

release-acceptance-summary: ## 汇总同一候选版本的发布验收矩阵（区分已验证、过期与未验证项）
	python3 scripts/release-acceptance-summary.py $(ARGS)

# push 把这四项纳入可核验的计划，只有完整回执命中时才能复用。
ifneq ($(strip $(ARGS)),--phase push)
check-changed: check-refs check-transitional check-rust-size check-public-hygiene
endif
check-changed: ## 受影响快检加失败专项；显式 CI_BASE，ARGS=--plan 仅输出计划
	python3 scripts/check-changed.py --base "$(CI_BASE)" $(ARGS)

ci-gui-static: ## 共享计划的 GUI 提交前静态、类型、生产构建与预算检查
	@test -n "$(CI_BASE)" || { echo 'CI_BASE is required' >&2; exit 1; }
	python3 scripts/ci-preflight.py --base "$(CI_BASE)" --groups gui-portable-build,gui-portable --phase commit

ci-gui-health: ## GUI 健康合同与基线检查（使用已安装的固定格式化器）
	node clients/gui/scripts/test-manifest.mjs --build-graph
	@set -eu; \
	test -n "$(CI_BASE)" || { echo 'CI_BASE is required' >&2; exit 1; }; \
	base="$$(git merge-base "$(CI_BASE)" HEAD)"; \
	node clients/gui/scripts/check-test-module-boundary.mts "$$base"; \
	unset AREAL_DESIGN_BASE; \
	mkdir -p target/ci/gui; \
	node --test clients/gui/scripts/gui-health.test.mjs clients/gui/scripts/design-system-maturity.test.mjs clients/gui/scripts/unknown-outcome-sources.test.mjs clients/gui/scripts/check-test-module-boundary.test.mjs clients/gui/scripts/ui-honesty-lint.test.mjs; \
	node clients/gui/scripts/copy-budget.mjs; \
	node clients/gui/scripts/ui-honesty-lint.mjs; \
	if git cat-file -e "$$base:clients/gui/health-baseline.json" 2>/dev/null; then \
		node clients/gui/scripts/gui-health.mjs --check --base="$$base"; \
	else \
		node clients/gui/scripts/gui-health.mjs --check; \
	fi; \
	node clients/gui/scripts/gui-health.mjs > target/ci/gui/health.json

ci-gui-portable: ## 共享计划的 portable 全集；缺能力明确阻塞
	@test -n "$(CI_BASE)" || { echo 'CI_BASE is required' >&2; exit 1; }
	python3 scripts/ci-preflight.py --base "$(CI_BASE)" --groups gui-portable-build,gui-portable

ci-core-contracts: ## 构建匹配输入并执行全部 Core 合同；固定 Core 必须哈希匹配
	@test -n "$(CI_BASE)" || { echo 'CI_BASE is required' >&2; exit 1; }
	python3 scripts/ci-preflight.py --base "$(CI_BASE)" --groups linux-core-contracts,core-contracts --with-dependencies

release-macos-checks: ## 在干净的 arm64 Mac 候选检出上运行全部原生检查
	python3 scripts/release-macos-checks.py --sha "$(SHA)"

ci-preflight: ## 按需完整本机验收与逐阶段报告；显式 CI_BASE，不替代完整 CI
	@test -n "$(CI_BASE)" || { echo 'CI_BASE is required' >&2; exit 1; }
	python3 scripts/ci-preflight.py --base "$(CI_BASE)"

sdk-build: ## 编译两套 TypeScript SDK
	npm --prefix runtime/sdk-typescript run build
	npm --prefix core/sdk-typescript run build

sdk-test: ## 编译两套 SDK 并验证 Runtime 与插件行为
	npm --prefix runtime/sdk-typescript test
	npm --prefix core/sdk-typescript test

integration-boundaries: ## 检查独立构建、发行与产品代码不依赖可选平台适配器
	python3 scripts/check-integration-boundaries.py

launcher-test: $(CORE_BUILD_DEP) ## 构建后验证真实 Rust launcher；缺二进制必须失败
	python3 -m unittest discover -s scripts/launcher-tests

script-test: host-release-soak-test host-canary-sweep-test verify-scripts-test integration-boundaries check-public-hygiene ## 无需产品二进制的脚本、perf 与文档离线回归
	python3 scripts/check-docs.py
	node --test scripts/local-service-wait.test.mjs
	node --test scripts/persisted-state-fixture.test.mjs
	node --test clients/gui/scripts/smoke-deadline.test.mjs
	node --test clients/gui/scripts/host-protocol-conformance-manifest.test.mjs
	python3 -m unittest discover -s scripts/tests
	python3 tests/perf/perf.py self-test

training-export: ## 离线导出逐请求候选或 AReaL token SFT 样本；ARGS 指定来源与新输出目录
	python3 scripts/export-training-data.py $(ARGS)

training-check: ## 使用现有 AReaL Python 环境检查 SFT 数据集；PYTHON 指定解释器
	$(or $(PYTHON),python3) scripts/train-trajectory-sft.py --check-only $(ARGS)

training-smoke: ## CPU 验证 AReaL concat、导出、collator 与反向传播；PYTHON 指定训练环境
	$(or $(PYTHON),python3) scripts/training-data-smoke.py $(ARGS)

harness: ## 通过可信独立启动器启动工具 Harness；ARGS 指定工作区与数据目录
	python3 scripts/launch.py $(ARGS)

harness-smoke: build sdk-build ## 原生 SDK 与完整读改测试/强杀恢复
	$(MAKE) harness-smoke-core
	$(MAKE) harness-smoke-extended
	python3 scripts/native-rust-smoke.py --bin-dir target/debug

harness-smoke-core: $(CORE_BUILD_DEP) sdk-build ## 原生工具、SDK、权限与统一委派分片（CI 并行用）
	python3 scripts/native-tools-smoke.py --bin-dir target/debug
	python3 scripts/navigation-read-scope-smoke.py --bin-dir target/debug
	python3 scripts/native-python-smoke.py --bin-dir target/debug
	python3 scripts/runtime-sdk-smoke.py
	node scripts/harness-smoke.mjs
	node scripts/workgroup-smoke.mjs
	node scripts/unified-execution-smoke.mjs
	node scripts/delegation-permissions-smoke.mjs

harness-smoke-extended: $(CORE_BUILD_DEP) sdk-build ## 插件、权限模式、Git 认证、TUI 与共享服务分片（CI 并行用）
	node scripts/plugin-smoke.mjs
	node scripts/permissions-smoke.mjs
	node scripts/permission-modes-smoke.mjs
	node scripts/permission-presets-smoke.mjs
	node scripts/git-auth-smoke.mjs
	python3 scripts/tui-local-smoke.py
	node scripts/local-service-smoke.mjs
	node scripts/runtime-rotation-smoke.mjs

native-macos-tools-smoke: $(CORE_BUILD_DEP) ## macOS 原生工具与 Apple 工具链编译验证
	python3 scripts/native-tools-smoke.py --bin-dir target/debug
	python3 scripts/native-rust-smoke.py --bin-dir target/debug

macos-native-smoke: build ## macOS 原生差异验证（Seatbelt、私有 Bash 与 Apple 工具链编译；通用共享服务与 Git 认证由 Linux 集成门禁覆盖）
	$(MAKE) -k -j2 AREAL_PREBUILT_CORE=1 runtime-smoke native-macos-tools-smoke

unified-execution-smoke: build ## 真实 Runtime 的统一委派、组合交付、取消和恢复回归
	node scripts/unified-execution-smoke.mjs

delegation-permissions-smoke: build ## 验证只读强约束、不可用准入与继承权限的读取协作
	node scripts/delegation-permissions-smoke.mjs

credential-diagnostics-smoke: build ## 验证隔离 Host、选中模型凭据错误与历史准入
	node scripts/credential-diagnostics-smoke.mjs

local-service-smoke: build ## 验证共享服务、多个窗口与宿主故障恢复
	node scripts/local-service-smoke.mjs
	node scripts/runtime-rotation-smoke.mjs

git-auth-smoke: build ## 验证共享服务的 Git 身份、SSH agent 与 HTTPS 认证及失败保护
	node scripts/git-auth-smoke.mjs

upgrade-smoke: ## 构建真实 CLI 并隔离验证升级、旧版本保留与 Homebrew 保护
	cargo build --locked -p areal-cli
	uv run --locked --only-group dev python scripts/upgrade-smoke.py $(ARGS)

tui-upgrade-smoke: ## 用两套固定真实产物验证新旧 TUI 共存与后台换代保护
	uv run --locked --only-group dev python scripts/tui-upgrade-smoke.py $(ARGS)

ifneq ($(strip $(AREAL_WORKGROUP_TEST_BIN)),)
WORKGROUP_TEST_RUN = "$(AREAL_WORKGROUP_TEST_BIN)"
WORKGROUP_TEST_ARGS = --ignored --exact
else
WORKGROUP_TEST_RUN = cargo test --locked -p areal-engine --test workgroup
WORKGROUP_TEST_ARGS = $(call test_args,--ignored --exact)
endif

workgroup-smoke: $(CORE_BUILD_DEP) ## 真实 Runtime 的 Workgroup 写入、组合、期限与故障结算回归
	$(WORKGROUP_ENV) $(WORKGROUP_TEST_RUN) real_core_workers_use_private_runtimes_and_final_combination_is_verified $(WORKGROUP_TEST_ARGS)
	$(WORKGROUP_ENV) $(WORKGROUP_TEST_RUN) real_verification_inherits_the_configured_runtime_command_deadline $(WORKGROUP_TEST_ARGS)
	$(WORKGROUP_ENV) $(WORKGROUP_TEST_RUN) real_runtime_checkpoint_settles_writers_and_requires_independent_checks $(WORKGROUP_TEST_ARGS)

verify-harness: ## 全部常规与原生集成验收（容量测试单独运行）
	$(MAKE) verify
	$(MAKE) runtime-smoke harness-smoke release-soak packaged-workgroup-smoke workgroup-smoke

verify-native: build ## macOS 原生后端与 Harness 集成验收（通用回归由 Linux CI 执行）
	AREAL_TEST_BIN_DIR="$(CURDIR)/target/debug" cargo test --locked -p areal-engine --features native-tests --test provider_replay $(CARGO_TEST_ARGS)
	cargo test --locked -p areal-app-server --test side_workspace_read $(call test_args,--ignored)
	cargo test --locked -p areal-client-transport --no-default-features --features uds $(CARGO_TEST_ARGS)
	cargo test --locked -p areal-runtime-exec-native $(CARGO_TEST_ARGS)
	cargo test --locked -p areal-runtime --features native-tests --test integration native_transport:: $(CARGO_TEST_ARGS)
	$(MAKE) -j4 launcher-test runtime-smoke harness-smoke release-soak packaged-workgroup-smoke workgroup-smoke

smoke: $(CORE_BUILD_DEP) ## 构建后验证 TUI、HTTP/SSE、持久化、强杀恢复和异步轨迹补传
	node scripts/smoke.mjs
	node scripts/trajectory-smoke.mjs
	node scripts/trajectory-semantics-smoke.mjs

server: ## 构建并启动 Core；读取用户 TOML、环境变量和显式 ARGS
	cargo run --locked -p areal-cli -- app-server $(ARGS)

tui: ## 启动本地 Core + Runtime + TUI；--endpoint/--remote 连接已有服务
	python3 scripts/prepare-runtime-shell.py --profile debug
	cargo build --locked -p areal-runtime -p areal-runtime-fs -p areal-runtime-exec-native -p areal-cli
	cargo run --locked -p areal-cli -- $(ARGS)

schemas: ## 使用 codex-cli 0.145.0 重新生成协议 schema
	node scripts/generate-schemas.mjs

docs: ## 生成 Rust API 文档至 target/doc
	cargo doc --locked --workspace --no-deps

clean: ## 清理 debug/release 构建产物，保留会话数据与 perf 报告
	cargo clean --profile dev
	cargo clean --profile release

# 单独分步调用，保证 make -j capacity 仍按顺序测量容量负载。
capacity: ## 顺序运行原语、Core 与多 Runtime 容量测试（可能耗时数分钟）
	$(MAKE) capacity-primitives
	$(MAKE) capacity-core
	$(MAKE) capacity-workgroup

capacity-primitives: ## 运行 20000 个异步任务的容量测试
	cargo test --locked -p areal-engine --test concurrency $(call test_args,--ignored --nocapture)

capacity-core: ## 运行 10000 个子 Agent 的持久化容量测试
	cargo test --locked -p areal-engine --test capacity $(call test_args,--ignored --nocapture)

capacity-workgroup: build ## 32 个真实 Runtime 的隔离写入与资源回收容量测试
	$(WORKGROUP_ENV) cargo test --locked -p areal-engine --test workgroup thirty_two_real_runtimes_isolate_writes_and_settle_before_final_publication $(call test_args,--ignored --exact)

perf: ## 交互式运行 Docker E2E/perf 工作流
	./scripts/perf interactive

.PHONY: host-canary-sweep host-canary-sweep-test host-release-soak host-release-soak-test
host-canary-sweep: $(CORE_BUILD_DEP) host-canary-sweep-test ## 验证隔离 Host 只读查询与密钥脱敏
	node scripts/host-canary-sweep.mjs

host-canary-sweep-test:
	node --test scripts/tests/test_host_canary_sweep.mjs

host-release-soak: $(CORE_BUILD_DEP) ## 隔离独立 Host 多代浸泡，参数通过 ARGS 传递
	node scripts/host-release-soak.mjs $(ARGS)

host-release-soak-test:
	node --test scripts/tests/test_host_release_soak.mjs

verify-scripts-test: ## 离线单测 scripts/verify/*.test.mjs
	node --test scripts/verify/*.test.mjs

verify-p0-scorecard: ## 运行隔离 P0 对话与 Composer UX Scorecard（ARGS 透传参数）
	node scripts/verify/p0-ux-scorecard.mjs $(ARGS)

.PHONY: packaged-terminal-smoke
packaged-terminal-smoke: ## 在指定的 macOS 发行目录验证 CLI 会话的 NSH 窗口终端
	node --experimental-transform-types scripts/packaged-terminal.mjs "$(APP)"

# make nsh-package-local [OUT=新目录]，AREAL_PREBUILT_CORE=1 复用同提交 release，
# NSH_HELPER_IDENTITY 指定本机签名身份。需安装 NSH、GUI 依赖与 Playwright Chromium。
.PHONY: nsh-package-local package-nsh-local-test
nsh-package-local: ## 组装并校验本机 macOS NSH .app，不公证
	node scripts/package-nsh-local.mjs --build --out-dir "$(or $(OUT),target/nsh-local)" $(ARGS)

package-nsh-local-test:
	node --test scripts/tests/test_package_nsh_local.mjs

.PHONY: nsh-release-test
nsh-release-test:
	node --test scripts/tests/test_assemble_nsh_release.mjs

.PHONY: release-soak packaged-workgroup-smoke desktop-schemas desktop-schema-check package
release-soak: $(CORE_BUILD_DEP) ## 搬迁打包产物与多代运行时的真实发版浸泡验收
	node scripts/release-soak.mjs

packaged-workgroup-smoke: $(CORE_BUILD_DEP) ## 源码、搬迁发行包与显式辅助程序覆盖的 Workgroup 验收
	node scripts/suites/packaged-workgroup.suite.mjs

desktop-schemas: ## 从 Rust 类型导出 AReaL 桌面契约
	python3 scripts/generate-desktop-schemas.py

desktop-schema-check: ## 临时生成并规范化比较三份桌面 schema，不修改已提交文件
	python3 scripts/desktop-schemas.py

.PHONY: host-protocol-fast host-protocol-check
host-protocol-fast: ## 秒级检查 A0 协议生成物一致性与桌面契约类型/运行时校验
	diff -qr core/host/assets/builtin-skills clients/gui/packages/workbench/assets/builtin-skills
	test -f core/host/assets/desktop-profile.json
	python3 scripts/generate-host-protocol.py --check
	python3 clients/gui/scripts/generate-management-contracts.py --check
	python3 -m unittest \
		scripts.tests.test_host_protocol_schema.HostProtocolSchemaTests.test_rust_output_is_the_host_protocol_crate_root \
		scripts.tests.test_host_protocol_schema.HostProtocolSchemaTests.test_opacity_redaction_and_exclusions_negative_vectors
	node --test clients/client-ts/src/host-protocol/receipts.test.ts
	cd clients/gui && node scripts/desktop-contract-types.test.cjs

host-protocol-static: ## 检查 A0 协议生成物、TS 类型与桌面 IPC 冻结反例（不重编 Rust，CI 复用 Rust 单测分片）
	python3 scripts/generate-host-protocol.py --check
	python3 -m unittest scripts.tests.test_host_protocol_schema
	python3 -m unittest scripts/tests/host_protocol_typescript.py
	node --test clients/gui/scripts/desktop-ipc-freeze.test.cjs
	pnpm --dir clients/gui exec vp run desktop-build

host-protocol-check: host-protocol-static ## 检查 A0 协议生成物、桌面 IPC 冻结反例和要 GUI 依赖的用例（先装 clients/gui 依赖）
	cargo test --locked -p areal-host local_send_and_steer_dispatch_without_node $(CARGO_TEST_ARGS)

package: release ## 生成 macOS arm64 / Linux x86_64 发行产物及完整性清单；ARGS 指定 --output
	python3 scripts/package.py $(ARGS)

.PHONY: install
install: release ## 构建并安装完整运行时；PREFIX 指定前缀，DESTDIR 指定打包暂存根
	python3 scripts/install-local.py --prefix "$(PREFIX)" --destdir "$(DESTDIR)"

.PHONY: gui-install gui-build gui gui-package gui-package-local gui-smoke
gui-install: ## 安装 GUI 的公开锁定依赖（需 pnpm）
	pnpm --dir clients/gui install --frozen-lockfile
	pnpm --dir clients/gui --filter @areal/gui-desktop exec install-electron
gui-build: ## 同步锁定依赖并构建 GUI renderer
	pnpm --dir clients/gui install --frozen-lockfile
	pnpm --dir clients/gui build
.PHONY: desktop-lifecycle-smoke
desktop-lifecycle-smoke: build gui-build ## 验证带旧文件的桌面启动、关窗、退出与重开
	AREAL_CORE_BIN="$(CURDIR)/target/debug/areal" pnpm --dir clients/gui run test:host-quit

gui: gui-build ## 启动桌面 GUI（先 make build）
	pnpm --dir clients/gui start
gui-package: ## 构建 macOS arm64 ad-hoc 本地安装包
	pnpm --dir clients/gui dist
gui-package-local: ## 本地快速打包 .app（release-local 无 LTO、跳过 DMG、复用未变 Core）
	pnpm --dir clients/gui run dist:local
gui-smoke: ## 隔离目录中验证真实 Electron/Core 和本地模型
	pnpm --dir clients/gui test:e2e

.PHONY: artifact-cleanup
artifact-cleanup: ## 预览旧 GUI/Rust 产物和中间缓存；默认保留最近 5 轮
	python3 scripts/artifact-cleanup.py $(ARGS)

core-cache-key: ## 计算规范预编译 Core 缓存键；ARGS 可传 --target-os/--target-arch
	python3 scripts/core-cache.py key $(ARGS)
