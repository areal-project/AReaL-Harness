**中文** | [English](guardrails.en.md)

# 规则与强制检查对照表

维护规则时，凡重复出错且当前无自动拦截的条目，应优先在架构、类型、lint 或测试层补齐门禁，再更新下表。通用开发指引见 [AGENTS.md](../../AGENTS.md)，审查判断标准见 [REVIEW.md](../../REVIEW.md)。

| 规则 | 强制检查（本地与 CI 统一命令） |
| --- | --- |
| 公开仓卫生（无内部术语、本机路径、高置信密钥） | `make check-public-hygiene`（`pre-commit` / CI） |
| Verify 和 GUI checks 仅按 PR 编号或 `main` 推送取消旧运行，合并组和手动运行独立。 | `python3 -m unittest scripts.tests.test_ci_contracts` |
| 日常工作流不调度 macOS。发版前本机验收要求干净检出、候选 SHA 一致、原生检查证据齐全。 | `make release-macos-checks SHA=…` · `python3 -m unittest scripts.tests.test_ci_contracts` |
| macOS 消费矩阵逐项恰好执行一次，同片报告须来自同次执行。适用容器分支二选一。PR 与合并组分别计时。 | `scripts/ci-scope.py` + `scripts/ci-gate.py` + `scripts/ci-timing.py` · `python3 -m unittest scripts.tests.test_ci_contracts` |
| Linux 文档测试复用 nextest 编译目录并单独提交回执。缺失回执或应运行的构建作业失败时，Verify 必须阻止合入。 | `python3 -m unittest scripts.tests.test_ci_contracts scripts.tests.test_ci_scope` |
| 干净分支发审只复用本机推送计划中命令匹配的检查。可信 PR 计算 Rust 测试范围时可排除 Host API、后台生命周期与 Runtime 指南的中英文配套说明，其他检查仍使用完整差异。 | `python3 -m unittest scripts.tests.test_pre_review scripts.tests.test_ci_contracts` |
| 可信 PR 仅改 crate 集成测试时保留 Verify，仅改 Relay 时还须验证传输与真实 Host 协议及其构建依赖。两种路径均须通过 `GUI gate`。 | `python3 -m unittest scripts.tests.test_ci_contracts -k test_non_gui_pr` |
| GUI 与 Relay 共用 Node 24.22.1。Portable 按名称排除两项需单独安装依赖的 Relay 测试。本地检查 CLI 错版拒绝和暂存升级。 | `python3 -m unittest scripts.tests.test_check_changed -k relay` · `pnpm --dir clients/gui test:relay-service` |
| 仅改 CLI（可含 `docs/`）时保留 Verify、真实 `areal` 消费者及其构建依赖。混合代码、依赖清单、旅程命中和回退计划保留完整 GUI 检查。 | `scripts/ci-scope.py` + `scripts/ci-gate.py` · `python3 -m unittest scripts.tests.test_ci_contracts -k test_cli_` |
| 两种 macOS 分层都须验证 PR 比较基线及精确匹配 main 的强制队列，绕过名单须可见且为空，延期 ID 逐项显式记录，合并候选适用检查零延期 | `scripts/ci-scope.py` + `scripts/ci-gate.py` + `scripts/verification-evidence.py` · `python3 -m unittest scripts.tests.test_ci_contracts scripts.tests.test_verification` |
| 层级依赖边界、生成类型 `areal-host-protocol` 仅依赖 serde 和 serde_json、共享传输层 `areal-client-transport` 的依赖白名单、纯 Rust `areal-client-core` 零 OS/IO 隔离（含 `std` 别名链与 Clippy 禁用）与 Renderer 禁止直连桌面桥接 | `scripts/check-architecture.py`、`clients/client-core/clippy.toml`、`vp check` `areal/no-renderer-desktop-bridge`（`pre-commit` / `pre-push` / CI） |
| macOS 阻塞式 Host 连接单独启用 `uds`，执行身份校验测试与 Clippy | `make pre-review` · `clients/nsh/verification/verify.sh rust-tests` · `make verify-native` · `native-client-uds` |
| 共享纯 TS 层 `clients/client-ts` 零外部包、零 Node 内置模块、零 React/Electron/NSH 与零 DOM/存储全局隔离（含 `globalThis[...]` 与 `.js -> .ts` 传递导入）；`clients/nsh` 禁止依赖 `clients/gui`、`../gui` 或 `@areal/ui-web`/`@areal/harness-ui`/`@areal/client`/`@areal/workbench`（覆盖 TS/TSX/JS/MJS/CJS 导入、非生成协议类型导入、未解析动态加载及 JSON/TOML/RS/SH 配置与脚本，绝不豁免应用/构建/`package.json`） | `scripts/check-architecture.py`（`schemas/architecture-manifest.json` 的 `client-ts-purity` / `nsh-no-new-gui-runtime-imports` / `nsh-no-gui-config-or-script-refs`、`scripts/tests/test_check_architecture.py`）、`node --test "clients/client-ts/src/**/*.test.ts"`（`pre-commit` / `pre-push` / CI `early` & `gui-portable`） |
| Host 协议 schema（含 `ConversationItemPatch` 互斥 `oneOf`）、生成物与桌面契约同步，核对原生方法、回环握手写方法与限域设置页面和操作 | `make host-protocol-fast` / `make host-protocol-static`（`pre-commit` / CI） |
| 项目技能写入后，核对 Unix 和两种原生回环来源的 `includeDefaultSelection` 两种取值及封闭的条目结构 | `python3 -m unittest scripts.tests.test_host_protocol_schema` / `pnpm --dir clients/gui test:host-protocol-conformance` |
| 本地推送保留反向依赖。执行 CLI 测试前构建运行时，两种 runner 空命中回退整包，禁止零测试通过。混合改动在本地检查测试目标，Linux CI 仍执行原分片 | `scripts/check-changed.py` · `scripts/tests/test_check_changed.py` · `scripts/tests/test_ci_contracts.py` · `scripts/tests/test_git_hooks.py` |
| Rust 异步状态机不超过 64 KiB（防 Linux 2 MiB debug 栈溢出） | `Cargo.toml` + `clippy.toml` `clippy::large_futures`（`make lint` / `pre-push` / CI `rust-lint`） |
| Rust 禁止跨 `.await` 持有 `std` 锁或 `RefCell` 借用 | `Cargo.toml` `clippy::await_holding_lock` / `await_holding_refcell_ref`（`make lint` / `pre-push` / CI `rust-lint`） |
| `core/host` 异步路径禁止新增同步 Vault/Subscription 读取 | `scripts/tests/test_sync_vault_in_async.py`（`make script-test` / CI） |
| Rust 测试故障注入 hook 必须按路径或 ID 分键 | `scripts/tests/test_rust_test_hooks.py`（`make script-test` / CI） |
| React Hooks 不可放在早返回或条件分支后 | `clients/gui/vite.config.mts` `react/rules-of-hooks`（`vp check` / `pre-commit` / CI `gui-check`） |
| 禁止改写 `@areal/ui-web` 外观、原生 `title`、`transition-all`、裸 `ResizeObserver`、静默吞 IDB 事务中止、函数式 `*ErrorBoundary` 空壳、无原因禁用 lint | `clients/gui/vite.config.mts` `areal/no-restyle`、`areal/no-functional-error-boundary` 等规则（`vp check` / `pre-commit` / CI `gui-check`） |
| 独立控件抵抗宿主元素重置，渲染器工具类可覆盖默认样式 | `clients/gui/scripts/verify-ui-tarballs.mjs` (`pnpm test:ui-browser`) |
| 验收脚本禁止替换或继承 WebSocket、修改传输原型、`async` `waitForFunction`、直接导入 `vite`/`vite-plus` `createServer` 与向 Vite `optimizeDeps` 抓取 `package.json` `exports` | `clients/gui/vite.config.mts` `areal/no-smoke-transport-patch`、`areal/no-async-wait-for-function`、`areal/no-direct-vite-smoke-server`、`areal/no-smoke-exports-scrape`（`vp check` / `pre-commit` / CI `gui-check`） |
| GUI 脚本的 Chromium 启动统一经共享助手保留原生滚动条。 | `areal/no-raw-chromium-launch` · `vp check` · `test:script-units` |
| Host 和 local-service 的 Rust 源文件须命中旅程或有明确豁免 | `scripts/check-journeys.py` 和 `test_architecture_journeys.py` 的 Linux、Darwin 单文件选检测试 |
| GUI 的 `testFiles` 必须从对应命令可达，Electron 依赖核查包含导入的辅助模块 | `pnpm --dir clients/gui run verify:tests` 和 `test:manifest`。钩子执行和回执另跑 `test:plugin-p2-hooks`。 |
| CI 中 Linux 路径隔离测试必须具备原生沙箱能力 | `runtime/exec-native/src/tests.rs` 和两种原生测试镜像中的 `AREAL_REQUIRE_NATIVE=1` |
| HoverActions 内的弹窗触发器必须登记，悬停和打开状态不得引发布局偏移 | `make pre-review` 对 GUI 改动运行 `popup-anchor-lint.mjs`，推送和 CI 在选中 `gui-design-contracts` 时运行完整的 `design-suite` |
| 本地推送隔离配置目录、按 crate 选择集成测试并为队列和模型选择追加网页冒烟。仅纯 GUI 差异且不涉及编译输入时，校验本地 Core 及 Runtime 文件摘要、构建回执和二进制内嵌输入哈希，校验失败则重新构建 | `scripts/check-changed.py --phase push` · `scripts/verification.py ensure-smoke-core` · `python3 -m unittest scripts.tests.test_check_changed scripts.tests.test_verification` |
| 布局角色仅允许共享 UI 和指定外壳组件使用七种物理语义字面量。每个文件、角色、计数和理由登记在 `design-system/layout-roles-baseline.json`，修改须经设计系统审查签核。 | `areal/valid-layout-role` · `ui-guardrails-lint.mjs` · `gui-health.mjs --check --base=<commit>` |
| Linux 浏览器任务安装 Noto CJK。布局违规或设置 `AREAL_LAYOUT_CONTACT_SHEET=1` 时生成带标签的 PNG 和 `report.json`。 | 在 GUI 目录将 `AREAL_LAYOUT_REPORT` 指向日志中的布局报告，向 ux-verifier 传入 `--journey scripts/support/contact-sheet.mjs --always-l3-fast`。CI 只生成证据，不调用模型。 |
| GUI 自有 test/spec 禁止对从 `vitest` 或 `node:test` 导入的测试调用 `.skip()` 或 `.only()`，保留平台条件跳过。阅读 P0-A、P0-B 必须各自用默认参数检查实际采样 | `areal/no-disabled-test`（`vp check` / `pre-commit` / CI `gui-check`） |
| 真实 Host 旅程核对流式增量、中断与续发、设置和定时任务的持久化结果。Cloud 源码验收须显式选择当前仓库的调试产物，并在持锁期间核对前后构建身份。 | `journey-manifest.json` 登记 `test:web-journeys` 与 `test:desktop-settings`。本机验收 `test:schedule-desktop` 和 `test:cloud-lifecycle` 仅在 `test-manifest.json` 登记，macOS 需 `AREAL_TEST_HOST_KEYCHAIN=1`，不进入 CI smoke。Cloud 分开记录 `source-target-debug` 与 `fixed-slot`。 |
| 翻页与流式更新交错时阅读锚点偏移不超过 2px。行内编辑的焦点环不可裁切，Tab 可到达取消按钮 | `journey-manifest.json` 的 `reading-continuity` 选中 `test:conversation-reading:cold` 和 `test:reading-ownership-cache`，`make pre-review` 对匹配路径只跑一次 `reading-stream-p0.test.mjs`。`test:script-units` 锁定首帧、峰值与终帧边界。`inline-edit-focus` 选中 `test:conversation-continue`，CSS 改动仍保留视觉巡检。 |
| 新增或改写共享 Button 时明示 variant。每个任务区至多一个主动作，紧凑按钮不应被纵向布局拉满 | `design-system-changes.mjs` 按组件和 JSX 与基准逐项比对。`audit:ui` 分别检查审批和提问，拆分授权算一个动作。 |
| 会话切换、面板动效、阅读位置与输入栏交互稳定，逐帧检查长停顿。插件声明落点正确，窄屏 Tab 焦点环完整 | GUI CI 在 Linux Chromium 必跑 `test:workspace-ux`。预审与 CI 按 `shell-transitions` 和 `plugin-detail-geometry` 分别选中 `test:navigation-cache` 和 `test:plugin-detail-geometry`。 |
| 工作台在常驻滚动条、长标签和 14px／18px 字号下，切换、关闭标签和调整分屏后，活动标签仍完整可见 | 匹配共享组件、工作台和探针改动时，`layout-physics` 在预审运行 `test:cockpit-layout`，在 Linux `gui-browser` 同时运行该测试和 `test:browser-runtime-ux`。前者检查外壳分区、侧栏、标签栏和浏览器工具栏，以及 980×620 三栏布局中输入栏按钮的边界、重叠与命中，记录字体与负对照证据。 |
| Rust 已启用的测试不得改为忽略，新增无理由忽略失败，有理由的新手动夹具列入审查。禁止删除阅读 P0 文件、放宽总 JS、已有入口或同名 chunk 预算、删除禁载模块 | `make check-gate-delta CI_BASE=<基准提交>`（`pre-review` / `pre-push` / CI `early`）。缺少基准或基准与 HEAD 相同无法通过。发审可用 `make pre-review ARGS="--base origin/main"` 指定目标分支，`--files` 仅检查所选范围。 |
| 冻结 `renderer/src/workbench.css` 严格只删不增（总行数与 diff 新增行双阻断） | `clients/gui/scripts/gui-health.mjs` + `clients/gui/scripts/gui-health.test.mjs`（`ci-gui-health` / CI） |
| Host 错误码必须登记用户文案，原始错误（含类型断言后的错误）仅经 `errorCopy.ts` 脱敏后进详情和剪贴板（例外须写 `raw-error-ok: <原因>`） | `clients/gui/scripts/ui-honesty-lint.mjs` + `clients/gui/scripts/ui-honesty-lint.test.mjs`（`ci-gui-health` / CI） |
| 界面文案长度预算、双语词条覆盖与 GUI 及 `packages/browser-automation` 的 `.mjs`/`.cjs` 测试边界 | `clients/gui/scripts/copy-budget.mjs`、`clients/gui/scripts/verify-i18n.mjs`、`clients/gui/scripts/check-test-module-boundary.mts`（`ci-gui-health` / `verify:ci` / CI） |
| `legacy`/`compat` 过渡代码标注删除版本且不超期；脚本须有可执行入口（仅文档或 `test-manifest.json` 不算入口），顶层禁止新增独立 `*-smoke`/`*-probe`/`*-e2e`/`*-acceptance` 脚本（`R-SCRIPT-001` 只减不增白名单），文档/workflow 引用一致 | `make check-transitional`、`make check-refs`、`scripts/check-docs.py`、`make workflow-lint`（`pre-push` / CI） |
| `PRODUCT.md` 与 `PRODUCT.en.md` 须在首行互链。仅修改根目录的产品与安全文档、Core、GUI 和 NSH 的 `AGENTS.md` 或开发用验证技能时，CI 计划只选 `early` 组。 | `scripts/check-docs.py`, `scripts/ci-scope.py` · `python3 -m unittest scripts.tests.test_ci_contracts` |
| 根工作区版本号与 GUI `package.json`、根 `Cargo.lock` 及独立 NSH `Cargo.lock` 保持同步 | `python3 scripts/set-version.py --check` · `scripts.tests.test_ci_contracts` · `scripts.tests.test_release`（CI） |
| NSH 固定版本与校验和以 `.github/workflows/nsh.yml` 为唯一真源，跨工作流、校验脚本、测试样本的 `shellInfo.nshVersion`、平台补丁与独立 `Cargo.toml`/`Cargo.lock` 保持单一版本一致 | `make check-nsh-version`（`scripts/check-nsh-version.py` · `scripts/tests/test_check_nsh_version.py` · `pre-review` / CI `early`） |
| NSH 的 Oxlint 规则拦截禁止的 GUI/包导入（`areal-nsh/no-gui-imports`）、内联样式覆盖状态类、硬编码颜色和调色板类。内联样式、布局数字和类与样式混用计数只降不升。构建遇到未知类即失败。 | `npm --prefix clients/nsh run lint` · `clients/nsh/verification/style-budget.json` · `clients/nsh/scripts/smoke.sh`（`nsh.sh build`） |
| Host UUID 跨语言解析一致（Rust `uuid` 与 GUI 共享契约向量） | `schemas/host-uuid-contract-vectors.json` + `core/host/tests/uuid_contract_vectors.rs` + `clients/gui/renderer/src/host-uuid.test.ts` |
| Rust 与 TS 共享会话补丁、壳层增量、订阅新鲜度与命令回执准入语义 | `schemas/client-state-contract-vectors.json` · `cargo test -p areal-client-core --test client_state_contract_vectors` · `pnpm --dir clients/gui run test:unit` |
| Host↔Desktop 生命周期回执结算与私有文件有界非阻塞读取一致 | `schemas/host-lifecycle-contract-vectors.json` + `core/host/tests/lifecycle_contract_vectors.rs` + `clients/gui/scripts/desktop-owner.test.cjs` |
| 桌面 Main、client Node 和 workbench Node 不得直接写入 Host 生命周期文件、来源交接目录或恢复配置目录的意图账本 | `scripts/check-architecture.py` (`host-lifecycle-writer`) + `scripts/tests/test_check_architecture.py` |
| Main 仅保留一条系统订阅，禁止反向工具回调与重复工作台投影，校验系统设置完整性及 Host 失联后的退出时限 | `scripts/check-architecture.py` (`desktop-os-events-only`), `check-desktop-ipc-freeze.cjs`, `make host-protocol-fast`, `test:service-connection`, `test:desktop-owner` |
| 桌面附着、普通退出、原代停止证明和安装包占用分开核查 | `test:desktop-owner`, `test:service-connection`, `test:host-quit`, `clients/gui/scripts/package-users.test.cjs`。继承 owner 的生命期和 EOF 清理由 `scripts/host-lifetime-smoke.py` 手动验证。 |
| 修复模式启动、离线安装、两次包占用检查与扣除草稿选择时间的四秒自动退出预算 | `test:service-connection`, `test:script-units`, `test:ui-browser` |
| 发审前按改动面一键快检（卫生、格式、clippy、GUI 静态/文案/诚实度/i18n/设计系统增量/术语拼写、NSH 清单/冒烟与文档） | `make pre-review`（`scripts/pre-review.py`、`clients/nsh/scripts/smoke.sh`） |
| GUI 测试脚本的 Electron 依赖声明与实际入口一致，Web 与桌面测试分配到正确平台 | `make gui-manifest-fast`（清单、脚本或分类规则相关改动触发 pre-review、pre-push 和 CI） |
| GUI 构建任务必须先构建所导入的工作区包 | `make gui-manifest-fast`、暂存快照、`pre-review` 与 `ci-gui-health` 检查 Vite+ 传递依赖 |
| portable 测试隔离用户目录和 Core，单项回执只作预测，整次推送复用要求干净 HEAD、共同祖先、选检脚本、平台、时限和全部检查匹配 | `test-manifest.test.mjs`、`test_check_changed.py` 验证子进程环境与实际执行结果 |
| 插件开关与撤销、调度切换和 Bot 故障、凭据槽争用、轨迹上传进程和 Host 崩溃均须有独立通过证据 | 根目录执行 `npm ci --ignore-scripts` 和 `make fault-matrix`。Verify 在 Linux 的 `engine-1` 和 `runtime`（当受限 PR 未调度 `runtime` 时回落到 `host-1`）分片复用已校验的 nextest 归档，逐项核对结果。 |
| 脚本只清理归属 PID，测试数据目录与真实安装隔离 | `make check-fault-isolation-gates` 静态拦截 `scripts/` 和 `clients/gui/scripts/` 中的 `pkill`、`killall`、`ps \| grep \| kill` 调用，以及向 `~/.areal` 或 `~/Library/Application Support/AReaL Harness GUI` 写入、删除或链接的操作。允许从真实目录只读复制。PID 归属和运行时路径仍须行为测试与审查。 |
| 准入回执/UNKNOWN 结算、跨实例账本恢复、多步手势起始身份绑定 | 行为测试 + 审查判断（[REVIEW.md](../../REVIEW.md)） |

## 浏览器检查

本机选取的权限边界由 Host 回环测试、`test:browser-contracts` 和 `test:browser-annotations` 覆盖。`acceptance:mode-b` 检查普通表单、密码框和页面变化，`test:browser-candidate` 检查拒绝后的输入恢复及选取、引用和试改。

顶层工具和 47 个嵌套命令分别审计。命令套件使用真实 Core 审批，检查拒绝重放、安全定位输入、待决弹窗和受保护截图。43 个方法有安全用例。任意 evaluate（含 Playwright 与定位器求值）、recordingStart、recordingStatus（含 outputPath）和 recordingCancel 固定拒绝。两组退役决定仍须所有者在合并前确认。

运行 `test:automation --suite browser`、观察隐私测试、`acceptance:mode-b`、`acceptance:headed` 及共享 Host 调度旅程。另行检查归档和隔离打包启动。

## 浏览器操作验收

原 42 行保持名称与顺序。41 行继续执行，另 1 行含所有者正式批准的退役项。配置的状态查询、clearCache 和 clearAll 仍可用。所有者正式决定停用 `importChrome`，在访问个人 Chrome 数据前固定拒绝。page、annotation、attach、document 分别对应 browser-feasibility、browser-annotations、browser-attach、html-document 套件。electron 对应 test:browser-candidate。

| 序号 | 操作 | 执行器 | 证据 |
|---|---|---|---|
| 1 | `setViewport` | `browser.page.command` | 调整到 400 × 600，缩放 1.5 倍 · page |
| 2 | `show` | `browser.session.subscribe` | 解码并绘制 JPEG · electron |
| 3 | `navigate` | `browser.page.command` | 提交第二个地址 · page |
| 4 | `back` | `browser.page.command` | 返回首项 · page |
| 5 | `forward` | `browser.page.command` | 恢复下一项 · page |
| 6 | `reload` | `browser.page.command` | 刷新后切换纪元 · page |
| 7 | `stop` | `browser.page.command` | 停止加载 · page |
| 8 | `state` | `browser.session.subscribe` | 投影保持原页面身份 · electron |
| 9 | `external` | `browser.profile.query / profile.command` | 校验当前网页地址后交给本机打开器 · page |
| 10 | `devtools` | `browser.profile.query / profile.command` | 拒绝无管理权请求，阻断采集，交还后恢复 · page |
| 11 | `openLink` | `browser.session.open` | 在隔离目标打开站点 · electron |
| 12 | `release` | `browser.close` | 等待清理确认 · electron |
| 13 | `claim` | `browser.control` | 重验画面后交还 Agent · page |
| 14 | `takeover` | `browser.control` | 排空原目标上的在途输入 · attach |
| 15 | `captureRegion` | `browser.capture` | 保存所属线程的视口 PNG · electron |
| 16 | `captureElement` | `browser.capture` | 裁剪选中元素 · electron |
| 17 | `selectElement` | `browser.select` | 按视口 CSS 坐标选取 · electron |
| 18 | `cancelElementSelection` | `browser.select` | 撤销选择 · electron |
| 19 | `checkElement` | `browser.check` | 核验 120 × 60 矩形 · document |
| 20 | `endRegion` | `browser.annotation.command` | 消费捕获并拒绝过期状态 · annotation |
| 21 | `beginStyleTrial` | `browser.annotation.command` | 绑定选中元素 · annotation |
| 22 | `applyStyleTrial` | `browser.annotation.command` | 增加试改版本 · annotation |
| 23 | `undoStyleTrial` | `browser.annotation.command` | 撤销修改 · annotation |
| 24 | `redoStyleTrial` | `browser.annotation.command` | 重做修改 · annotation |
| 25 | `styleTrialState` | `browser.annotation.query` | 读取当前版本 · annotation |
| 26 | `captureStyleTrialAfter` | `browser.annotation.command` | 试改后截图要求捕获权限 · annotation |
| 27 | `clearStyleTrial` | `browser.annotation.command` | 释放试改状态 · annotation |
| 28 | `newPage` | `browser.session.open` | 新建空白页 · electron |
| 29 | `selectPage` | `browser.page.command` | 选择原标签页 · page |
| 30 | `subscribe` | `browser.session.subscribe` | 接收状态和画面 · electron |
| 31 | `unsubscribe` | `subscription.close` | 确认退订 · page |
| 32 | `allowNextDownload` | `browser.transfer.command` | 仅授权前台页面的下一次下载 · page |
| 33 | `cancelFileHandoff` | `browser.transfer.command` | 撤销未使用的许可 · page |
| 34 | `cancelDownload` | `browser.transfer.command` | 按 ID 取消，在提供方验证传输中撤销 · page |
| 35 | `authorizeFrameOrigin` | `browser.transfer.command` | 绑定嵌入页、来源和版本 · page |
| 36 | `reloadFrameOrigin` | `browser.transfer.command` | 仅重载授权子帧 · page |
| 37 | `revokeFrameOrigin` | `browser.transfer.command` | 移除获授权的子帧 · page |
| 38 | `hide` | `subscription.close` | 停流并保留页面 · electron |
| 39 | `multi-tab` | `browser.page.command` | 两个标签页恢复为一个 · page |
| 40 | `openDocument / CSP` | `browser.transfer.command` | 拒绝越界访问，渲染授权 HTML · document |
| 41 | `browserData / profiles` | `browser.profile.query / profile.command` | 状态与清理已验证。所有者正式决定停用 importChrome · page |
| 42 | `file handoff` | `browser.transfer.command` | 一次性原生保存授权。系统面板确认待机主验收 · page |
