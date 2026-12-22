**中文** | [English](guardrails.en.md)

# 规则与强制检查对照表

维护规则时，凡重复出错且当前无自动拦截的条目，应优先在架构、类型、lint 或测试层补齐门禁，再更新下表。通用开发指引见 [AGENTS.md](../../AGENTS.md)，审查判断标准见 [REVIEW.md](../../REVIEW.md)。

各阶段按路径或旅程选检。本地钩子需先安装。同一行有多个检查时，各阶段可能只执行其中一部分。

| 规则（Rule） | 强制检查（Enforcer） | 生效阶段（Stage） |
| --- | --- | --- |
| 公开仓卫生（无内部术语、本机路径、高置信密钥） | `make check-public-hygiene` | pre-commit / pre-review / pre-push / CI |
| Verify、GUI checks 和 NSH 仅取消同一 PR 的旧运行。主干推送、合并候选、定时与手动运行按 run ID 隔离。 | `python3 -m unittest scripts.tests.test_ci_contracts` | CI |
| 常规 PR 只跑 Linux，主干推送和合并候选要求所有适用的原生检查。标签 `run-macos`、每日和手动全量运行要求原生覆盖。PR 依赖审计仅提示，定时和发布审计阻断失败。仅可信的工作区 crate 差异按反向依赖选 nextest 分片，缓存只在 main 写入。 | `scripts/ci-scope.py` + `scripts/ci-gate.py` · `python3 -m unittest scripts.tests.test_ci_contracts` | CI |
| macOS 消费矩阵逐项恰好执行一次，同片报告须来自同次执行。适用容器分支二选一。PR 与合并组分别计时。 | `scripts/ci-scope.py` + `scripts/ci-gate.py` + `scripts/ci-timing.py` · `python3 -m unittest scripts.tests.test_ci_contracts` | CI |
| 仅改 CLI（可含 `docs/`）时保留 Verify、真实 `areal` 消费者及其构建依赖。混合代码、依赖清单、旅程命中和回退计划保留完整 GUI 检查。 | `scripts/ci-scope.py` + `scripts/ci-gate.py` · `python3 -m unittest scripts.tests.test_ci_contracts -k test_cli_` | CI |
| 两种 macOS 分层都须验证 PR 比较基线及精确匹配 main 的强制队列，绕过名单须可见且为空，延期 ID 逐项显式记录，合并候选适用检查零延期 | `scripts/ci-scope.py` + `scripts/ci-gate.py` + `scripts/verification-evidence.py` · `python3 -m unittest scripts.tests.test_ci_contracts scripts.tests.test_verification` | CI |
| 层级依赖边界、纯 Rust `areal-client-core` 零 OS/IO 隔离（含 `std` 别名链与 Clippy 禁用）与 Renderer 禁止直连桌面桥接 | `scripts/check-architecture.py`、`clients/client-core/clippy.toml`、`vp check` `areal/no-renderer-desktop-bridge` | pre-commit / pre-review / pre-push / CI |
| Host 协议 schema（含 `ConversationItemPatch` 互斥 `oneOf`）、生成物与桌面契约同步 | `make host-protocol-fast` / `make host-protocol-static` | pre-commit / pre-review / pre-push / CI |
| Rust 异步状态机不超过 64 KiB（防 Linux 2 MiB debug 栈溢出） | `Cargo.toml` + `clippy.toml` `clippy::large_futures` | pre-review / pre-push / CI |
| Rust 禁止跨 `.await` 持有 `std` 锁或 `RefCell` 借用 | `Cargo.toml` `clippy::await_holding_lock` / `await_holding_refcell_ref` | pre-review / pre-push / CI |
| `core/host` 异步路径禁止新增同步 Vault/Subscription 读取 | `scripts/tests/test_sync_vault_in_async.py` | CI |
| Rust 测试故障注入 hook 必须按路径或 ID 分键 | `scripts/tests/test_rust_test_hooks.py` | CI |
| React Hooks 不可放在早返回或条件分支后 | `clients/gui/vite.config.mts` `react/rules-of-hooks` | pre-commit / pre-review / pre-push / CI |
| 禁止改写 `@areal/ui-web` 外观、原生 `title`、`transition-all`、裸 `ResizeObserver`、静默吞 IDB 事务中止、函数式 `*ErrorBoundary` 空壳、无原因禁用 lint | `clients/gui/vite.config.mts` `areal/no-restyle`、`areal/no-functional-error-boundary` 等规则 | pre-commit / pre-review / pre-push / CI |
| 独立控件抵抗宿主元素重置，渲染器工具类可覆盖默认样式 | `clients/gui/scripts/verify-ui-tarballs.mjs` (`pnpm test:ui-browser`) | CI |
| 验收脚本禁止 monkey-patch 传输原型、`async` `waitForFunction`、直接导入 `vite`/`vite-plus` `createServer` 与向 Vite `optimizeDeps` 抓取 `package.json` `exports` | `clients/gui/vite.config.mts` `areal/no-smoke-transport-patch`、`areal/no-async-wait-for-function`、`areal/no-direct-vite-smoke-server`、`areal/no-smoke-exports-scrape` | pre-commit / pre-review / pre-push / CI |
| GUI 脚本的 Chromium 启动统一经共享助手保留原生滚动条。 | `areal/no-raw-chromium-launch` · `vp check` · `test:script-units` | pre-commit / pre-review / pre-push / CI |
| 布局角色仅允许共享 UI 和指定外壳组件使用七种物理语义字面量。每个文件、角色、计数和理由登记在 `design-system/layout-roles-baseline.json`，修改须经设计系统审查签核。 | `areal/valid-layout-role` · `ui-guardrails-lint.mjs` · `gui-health.mjs --check --base=<commit>` | pre-commit / pre-review / pre-push / CI |
| Linux 浏览器任务安装 Noto CJK。布局违规或设置 `AREAL_LAYOUT_CONTACT_SHEET=1` 时生成带标签的 PNG 和 `report.json`。 | 在 GUI 目录将 `AREAL_LAYOUT_REPORT` 指向日志中的布局报告，向 ux-verifier 传入 `--journey scripts/support/contact-sheet.mjs --always-l3-fast`。CI 只生成证据，不调用模型。 | CI |
| GUI 自有 test/spec 禁止对从 `vitest` 或 `node:test` 导入的测试调用 `.skip()` 或 `.only()`，保留平台条件跳过。阅读 P0-A、P0-B 必须各自用默认参数检查实际采样 | `areal/no-disabled-test` | pre-commit / pre-review / pre-push / CI |
| 真实 Host 旅程核对流式增量、中断与续发、设置和定时任务的持久化结果。Cloud 源码验收须显式选择当前仓库的调试产物，并在持锁期间核对前后构建身份。 | `journey-manifest.json` 登记 `test:web-journeys` 与 `test:desktop-settings`。本机验收 `test:schedule-desktop` 和 `test:cloud-lifecycle` 仅在 `test-manifest.json` 登记，macOS 需 `AREAL_TEST_HOST_KEYCHAIN=1`，不进入 CI smoke。Cloud 分开记录 `source-target-debug` 与 `fixed-slot`。 | CI |
| 翻页与流式更新交错时阅读锚点偏移不超过 2px。行内编辑的焦点环不可裁切，Tab 可到达取消按钮 | `journey-manifest.json` 的 `reading-continuity` 选中 `test:conversation-reading:cold` 和 `test:reading-ownership-cache`，`make pre-review` 对匹配路径只跑一次 `reading-stream-p0.test.mjs`。`test:script-units` 锁定首帧、峰值与终帧边界。`inline-edit-focus` 选中 `test:conversation-continue`，CSS 改动仍保留视觉巡检。 | pre-review / CI |
| 新增或改写共享 Button 时明示 variant。每个任务区至多一个主动作，紧凑按钮不应被纵向布局拉满 | `design-system-changes.mjs` 按组件和 JSX 与基准逐项比对。`audit:ui` 分别检查审批和提问，拆分授权算一个动作。 | pre-review / pre-push / CI |
| 会话切换、面板动效、阅读位置与输入栏交互稳定，逐帧检查长停顿。插件声明落点正确，窄屏 Tab 焦点环完整 | GUI CI 在 Linux Chromium 必跑 `test:workspace-ux`。预审与 CI 按 `shell-transitions` 和 `plugin-detail-geometry` 分别选中 `test:navigation-cache` 和 `test:plugin-detail-geometry`。 | pre-review / CI |
| 工作台在常驻滚动条、长标签和 14px／18px 字号下，切换、关闭标签和调整分屏后，活动标签仍完整可见 | 匹配共享组件、工作台和探针改动时，`layout-physics` 在预审运行 `test:cockpit-layout`，在 Linux `gui-browser` 同时运行该测试和 `test:browser-runtime-ux`。前者检查外壳分区、侧栏、标签栏和浏览器工具栏，以及 980×620 三栏布局中输入栏按钮的边界、重叠与命中，记录字体与负对照证据。 | pre-review / CI |
| Rust 已启用的测试不得改为忽略，新增无理由忽略失败，有理由的新手动夹具列入审查。禁止删除阅读 P0 文件、放宽总 JS、已有入口或同名 chunk 预算、删除禁载模块 | `make check-gate-delta CI_BASE=<基准提交>`。缺少基准或基准与 HEAD 相同无法通过。发审可用 `make pre-review ARGS="--base origin/main"` 指定目标分支，`--files` 仅检查所选范围。 | pre-review / pre-push / CI |
| 冻结 `renderer/src/workbench.css` 严格只删不增（总行数与 diff 新增行双阻断） | `clients/gui/scripts/gui-health.mjs` + `clients/gui/scripts/gui-health.test.mjs` | pre-push / CI |
| Host 错误码必须登记用户文案，原始错误（含类型断言后的错误）仅经 `errorCopy.ts` 脱敏后进详情和剪贴板（例外须写 `raw-error-ok: <原因>`） | `clients/gui/scripts/ui-honesty-lint.mjs` + `clients/gui/scripts/ui-honesty-lint.test.mjs` | pre-review / pre-push / CI |
| 界面文案长度预算、双语词条覆盖与 `.mjs`/`.cjs` 测试边界 | `clients/gui/scripts/copy-budget.mjs`、`clients/gui/scripts/verify-i18n.mjs`、`clients/gui/scripts/check-test-module-boundary.mts` | pre-review / pre-push / CI |
| 中英文文档配对且链接有效 | `python3 scripts/check-docs.py` | pre-review / pre-push / CI |
| 工作流语法与依赖有效 | `make workflow-lint` | pre-commit / pre-push / CI |
| 过渡命名标注删除版本且不超期，脚本和文档引用有效 | `make check-transitional`、`make check-refs` | pre-review / pre-push |
| Host UUID 跨语言解析一致（Rust `uuid` 与 GUI 共享契约向量） | `schemas/host-uuid-contract-vectors.json` + `core/host/tests/uuid_contract_vectors.rs` + `clients/gui/renderer/src/host-uuid.test.ts` | pre-push / CI |
| Rust 与 TS 共享会话补丁、壳层增量、订阅新鲜度与命令回执准入语义 | `schemas/client-state-contract-vectors.json` · `cargo test -p areal-client-core --test client_state_contract_vectors` · `pnpm --dir clients/gui run test:unit` | CI |
| Host↔Desktop 生命周期回执结算与私有文件有界非阻塞读取一致 | `schemas/host-lifecycle-contract-vectors.json` + `core/host/tests/lifecycle_contract_vectors.rs` + `clients/gui/scripts/desktop-owner.test.cjs` | pre-push / CI |
| 发审前按改动面一键快检（卫生、格式、clippy、GUI 静态/文案/诚实度/i18n/设计系统增量/术语拼写、NSH 清单/冒烟与文档） | `make pre-review`（`scripts/pre-review.py`、`clients/nsh/scripts/smoke.sh`） | pre-review |
| GUI 测试脚本的 Electron 依赖声明与实际入口一致，Web 与桌面测试分配到正确平台 | `make gui-manifest-fast`（清单、脚本或分类规则相关改动触发 pre-review、pre-push 和 CI） | pre-review / pre-push / CI |
| 脚本只清理归属 PID，测试数据目录与真实安装隔离 | `make check-fault-isolation-gates` 静态拦截 `scripts/` 和 `clients/gui/scripts/` 中的 `pkill`、`killall`、`ps \| grep \| kill` 调用，以及向 `~/.areal` 或 `~/Library/Application Support/AReaL Harness GUI` 写入、删除或链接的操作。允许从真实目录只读复制。PID 归属和运行时路径仍须行为测试与审查。 | pre-review / CI |
| 准入回执/UNKNOWN 结算、跨实例账本恢复、多步手势起始身份绑定 | 行为测试 + 审查判断（[REVIEW.md](../../REVIEW.md)） | CI + 人工审查 |
| 根 README 标语与网站两种语言一致 | `node website/scripts/check.mjs` | pre-review / CI |
| 桌面 IPC 不新增命令或操作 | `check-desktop-ipc-freeze.cjs --base <sha>` | pre-review / pre-push / CI |
| 拦截裸目录读取、无界 HTTP 响应、Host 循环同步 I/O、裸存储写入和空壳错误边界 | `make check-fault-isolation-gates` | pre-review / CI |
| 在 engine、host、local-service、CLI 和 TUI 内按反向依赖选检，限制两个测试线程。无 nextest 时回退到 cargo test。 | `scripts/check-changed.py --phase push --base <ref>` | pre-push |
| 本地和 CI 的时序敏感组最多并发两项。Make 默认使用四个 libtest 线程。 | `.config/nextest.toml` · `RUST_TEST_THREADS` · `CARGO_TEST_ARGS` | pre-push / CI |
| 禁止新增静默吞错回退，清理存量时同步下调文件上限。 | `areal/no-silent-catch-fallback` · `vp check` | pre-commit / pre-review / pre-push / CI |
| 按请求和响应 Schema 校验本地 Host 任务模拟载荷 | `assertHostProtocolFrame` · `host-workbench.test.ts` | CI |

[浏览器检查与 42 项操作验收矩阵](browser-acceptance.md)
