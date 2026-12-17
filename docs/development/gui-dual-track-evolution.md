**中文** | [English](gui-dual-track-evolution.en.md)

# GUI 体验跃升与双轨并行演进规划（Stage 0–3）

本文档固化 AReaL-Harness 桌面客户端的渐进式演进策略：以 **macOS 为第一主力**、以 **Electron 渐进体验升级** 作为 1–6 个月主力交付线，同步推进 **NSH 探索轨** 与 **跨端共享 Rust 状态机**，并通过物理目录隔离支持多 Agent 并行交付。

## 1. 背景与 Stage 0 实测基线

### 1.1 `clients/gui` 现有结构分布

基于当前仓库源码统计，`clients/gui` 生产代码约 **24.9 万行**（不含单测），其中核心对话主链路仅占约 **18%（~4.48 万行）**，其余体量集中在：

- 设计系统、基础组件与全局样式（`packages/ui-web`、`renderer/src/design-system` 内部预览、`workbench.css` 5,945 行等）：~3.98 万行
- TS/CJS 侧协议客户端、契约校验与容错恢复（`desktop-contract`、`host-*`、`state/`、`resilience/`）：~3.56 万行
- 内嵌浏览器与自动化（`app/src/core/preview-native`、`packages/browser-automation`、`packages/browser-data`）：~2.39 万行
- 设置中心与插件市场（`renderer/src/settings/`）：~2.28 万行
- 任务中心、Workgroup/Agent 与执行轨迹审计（`TaskCenter`、`trajectory/` 等）：~1.84 万行
- Bots 工作台（`renderer/src/bots/`、`host-bots.ts`）：~1.41 万行
- 自动生成代码与双语词条（`generated/`、`i18n/messages/`）：~2.59 万行
- 开发者工作区工具与 Electron 原生外壳：~2.37 万行

### 1.2 Host 流式推送实测基线（跨框架瓶颈定性）

在 `core/host/src/conversation_read.rs` 中新增 `conversation_streaming_long_item_budget_and_patch_correctness`（200 步增量追加，包含代码块、Markdown 表格与数学公式，同 Thread 内保留 32 KiB 未变历史），在 Apple Silicon macOS 本机实测结果如下：

| 活动正文终态 | 更新步数 | 理想纯增量字节 | 实际 `session.updated` 累计序列化字节 | 放大倍数 | 200 步总 `difference()` 耗时 | 单步 `difference()` p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 4 KiB | 200 | 4,000 B | 483,341 B | **120.8x** | 7.96 ms | 80 µs |
| 16 KiB | 200 | 16,200 B | 1,798,607 B | **111.0x** | 6.14 ms | 55 µs |
| 64 KiB | 200 | 65,400 B | 7,102,812 B | **108.6x** | 7.46 ms | 68 µs |

**Stage 1 实测收益（已落地 `conversationTextAppendV1` 能力协商）**：在 `schemas/areal-host-protocol-v1.json`、`core/host/src/conversation_read.rs`、`clients/client-core` 与 `@areal/client` 中引入能力协商式文本增量补丁（仅当已有 Item 唯一变化是 `text` 字符串追加后缀时发出 `{ id, textAppend }`；旧客户端或非纯追加变化自动回落整项 `{ id, value }`），同场景 200 步复测对比如下：

| 活动正文终态 | 理想纯增量 | 旧整项替换（放大） | `conversationTextAppendV1`（放大） | 传输降幅 | 单步 `difference()` p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4 KiB | 4,000 B | 483,341 B（120.8x） | 48,383 B（12.1x） | **-90.0%** | 39 µs |
| 16 KiB | 16,200 B | 1,798,607 B（111.0x） | 61,470 B（3.8x） | **-96.6%** | 24 µs |
| 64 KiB | 65,400 B | 7,102,812 B（108.6x） | 114,248 B（1.7x） | **-98.4%** | 60 µs |

### 1.3 Electron 渲染热点与冻结门禁

- **渲染热点定位与 Stage 1 修复**：`clients/gui/renderer/src/Messages.tsx` 虽已使用 `MemoTurn` 包裹各 Turn，但此前 `conversationTurns.ts` 的 `turnContextStamp` 将整条 `localThread` 头部（含每次流式分片均递增的 `updatedAt`、`preview`、`activity` 及 `desktop.promptPrediction`）序列化进缓存键，导致每个流式 token 都击穿所有历史 Turn 的 `MemoTurn`。Stage 1 已剥离上述非渲染易变字段并补充回归单测；后续阶段继续推进视口虚拟化与 `Streamdown` 块级隔离。
- **产品减法首步（Bots / Trajectory 解耦）**：已移除 `App.tsx` 启动时的 eager `preloadBotsWorkspace()`（仅在用户打开 Bots 时按需加载），并新增独立子界面路由 `StandaloneSurface`（`?surface=bots`、`?surface=trajectory&projectId=...&threadId=...`，默认启动路径懒加载零开销），为后续把低频管理/审计面彻底独立为外部网页入口铺平道路。
- **样式冻结与首轮实删**：已在 `clients/gui/scripts/gui-health.mjs` 与 `clients/gui/health-baseline.json` 建立**阻断级指标 `workbenchCssLines`**（初始基线 `5945`，方向 `down`，不纳入 advisory `scaleMetrics`）；Stage 2 实删 55 组零引用遗留 CSS 块，将 `workbench.css` 从 **`5,945` 行压降至 `5,603` 行（-342 行 / -5.8%）**并同步下调阻断基线至 `5603`，严防回弹。
- **超长会话离屏跳过与 `design-system` 隔离**：在 `Messages.tsx` + `turnVisibility.ts` 中为已完结的历史 Turn 启用 Chromium 原生 `[content-visibility:auto] [contain-intrinsic-size:auto_240px]`（跳过离屏布局/绘制同时保留 Cmd+F 与滚动锚点）；在 `schemas/architecture-manifest.json` 新增 `renderer-design-system-isolation` 阻断规则，确保内部预览站 `renderer/src/design-system/` 永不渗入生产渲染包。

---

## 2. 四条物理隔离的并行轨与所有权边界

| 并行轨 | 核心目标 | 主责目录（避免多 Agent 冲突） |
| --- | --- | --- |
| **轨 1：共享底座与性能基线** | Host 增量流式推送 + 纯 Rust 共享状态机 `clients/client-core` + 架构依赖门禁 | `core/host/src/conversation_read.rs`、`clients/client-core/`、`scripts/check-architecture.py`、`schemas/architecture-manifest.json` |
| **轨 2：Electron 核心体验跃升** | 高频对话流畅度手术 + 高频路径（侧栏/主对话/Composer/工具审批卡/常用设置）收口 `@areal/ui-web` 与微动效 | `clients/gui/renderer/src/Messages.tsx`、`Composer*`、`app-shell/`、`packages/ui-web/`、`workbench.css`（只删不增） |
| **轨 3：产品减法与巨石解耦** | 剥离 Bots / Trajectory 为独立网页/入口；移出 `design-system` 内部预览；拆分巨石单文件；收窄 `browser_v1` 接口 | `clients/gui/renderer/src/bots/`、`trajectory/`、`design-system/`、`settings/PluginCenter*`、`TaskCenter*`、`packages/browser-automation/`、`app/src/core/preview-native/` |
| **轨 4：NSH macOS 桌面探索** | 在实验目录 `clients/nsh/` 验证 `app-shell / ui-kit / features/chat` 架构，直连真实 Host 与 `clients/client-core` | `clients/nsh/`（不进默认发布 CI 阻断，不碰 `clients/gui/`） |

---

## 3. 关键架构切面（Stage 0 固化）

### 3.1 共享 Rust 客户端内核 `clients/client-core`

- **设计定位**：纯 Rust、零 OS/I/O 依赖（仅依赖 `areal-protocol`、`serde`、`serde_json`、`thiserror`），天然可编译为原生库（供 NSH `nshm` 与移动 NSH 客户端复用）与 `wasm32`。
- **首条已验证闭环**：订阅连接/代际/序号校验、增量补丁合并与变化 Item 列表、分页 `snapshotId`/游标单调前进守卫、提交账本持久化及重启后 `UNKNOWN` 只读回执核查（严禁自动重发，草稿修订号不匹配时禁止误清用户新编辑）。
- **与独立移动 NSH 客户端的对齐映射**：
  - `client.rs`（订阅、发送与状态管理）→ 逐步下沉为 `clients/client-core` 统一状态机；
  - `wire.rs`（协议编解码与通知路由）→ 对齐本仓 `core/protocol` 与 `schemas/areal-host-protocol-v1.json`；
  - `pairing.rs` / `cache.rs`（Noise 配对、Keychain 私钥与本地缓存）→ 留在各端平台传输/存储适配器，不进入纯内核。

### 3.2 产品减法切面（Stage 1 执行）

1. **内部设计规范预览站（`renderer/src/design-system/`，1.19 万行）**：独立为 dev-only 工具入口，物理移出主应用源码与默认打包视角。
2. **Bots 工作台（`renderer/src/bots/` + `host-bots.ts` + `bots-workspace.css`，~1.7 万行）与 Trajectory 审计台（`renderer/src/trajectory/` + `ModelTrajectoryPane.tsx`，~0.5 万行）**：剥离出桌面主壳，改为独立网页/独立入口，桌面主壳仅保留受控跳转；权威状态与 Host 授权契约保持不变。
3. **单一编辑外壳 + 分离 Workflow**：保留共享编辑输入原语与 `SessionCapabilities`（只管展示与禁用原因），把现有 Thread、新建草稿、Cloud、SideChat V1/V2 的不同提交与恢复状态机拆为独立 Workflow。

### 3.3 内置浏览器 `browser_v1` 边界（形态 B 预备）

- **Electron 主力线**：继续保留现有 `WebContentsView` 真内嵌体验，不中断主力用户工作流。
- **接口收窄与形态 B 演进**：以 `packages/browser-automation/host-tool` 与 `app/src/core/native-browser-tools.ts` 为界，拆清「工具控制层（租约、prepare/execute/cancel、回调归属）」与「呈现/人工接管层」。未来面向独立浏览器服务与 NSH 桌面端采用**形态 B**：底层运行独立受控 Chromium，右栏按需展示轻量实时画面预览，用户点接管时切出或吸边停靠真实 Chrome 窗口。任何浏览器形态切换均须单独验收「批准后用户抢占、拖动中失焦、页面换代旧回调、关闭后文档授权撤销」四项硬场景。

### 3.4 NSH 实验目录与 Host 接入红线

- `clients/nsh/` 作为普通 Host WebSocket 协议客户端接入，**禁止调用 `frontend.subscribe` 或伪造 Electron 原生前端 `source`**（避免触发 `core/host/src/workbench_frontend.rs` 的 `COMMAND_CONFLICT` 冲突），生命周期管道与原生工具继续由原 Electron 独占。
- 工具链隔离：主仓 `rust-toolchain.toml` 锁定 `rustc 1.94.0`，而 `nsh 0.8.1`（`98b97b1`）依赖 `rustc >= 1.97`；已通过 `clients/nsh/rust-toolchain.toml`（`channel = "stable"`）与独立 `[workspace]` 隔离，不影响主仓构建。
- 已在 `schemas/architecture-manifest.json` 注册 `nsh-ui-kit-isolation` 与 `nsh-feature-isolation` 两条规则，阻断 `ui-kit` / `features/*` 反向依赖壳层、传输层、Electron 或 `core/host`。

---

## 4. 里程碑与 W6 三票 Go/No-Go 闸门

- **W2（Stage 0 完成）**：完成 Host 4/16/64 KiB 流式基线量化、`clients/client-core` 7 组边界场景单测全绿、`workbenchCssLines` 阻断门禁落地、`clients/nsh/` 通过 `nsh check` 与 `nsh test`。
- **W4（Stage 1 里程碑 — 首轮垂直切片已落地）**：
  - 轨 1：`conversationTextAppendV1` 全链路落地（schema / Host / `areal-client-core` / `@areal/client`），64 KiB 流式推送字节降低 **98.4%**；
  - 轨 2：修复 `turnContextStamp` 流式高频击穿历史 `MemoTurn` 缓存问题；
  - 轨 3：移除 Bots 启动预加载，落地 `?surface=bots` / `?surface=trajectory` 独立子界面路由；
  - 轨 4：`clients/nsh/` 接入 `conversationTextAppendV1`、只读本机 Host 描述符探测、分栏布局状态与多行 Composer IME 组合态守卫（headless `nsh test` 4/4 通过，含 200 步 64 KiB `textAppend` 实测；真机 120Hz 滚动帧率与系统中文 IME 实窗验收留待 Stage 2 硬件门禁）。
- **W6（Stage 2 五包并行收口完毕 + 实机拍板清单）**：
  1. **NSH 桌面票（已升级 `nsh 0.8.1 / 98b97b1` 并打通真实隔离 Host 端到端）**：
     - 自动化已证明：在 `nsh 0.8.1` headless runner 中 8/8 用例全绿（含 **1,500 Turn 安装 + 200 步 64 KiB `textAppend` 总耗时 14–27 ms**、跨线程切换/重启 UNKNOWN 持久化与自动重订、以及真组件交互冒烟）；已补齐 `nsh.json` 的 `"application": true` 能力与按钮行换行，真实 macOS AppKit 窗口可零告警加载；`clients/nsh/verification/local-host-e2e.mjs` 已以普通 WebSocket 客户端连入**真实隔离 Host + Core**，完成 `conversationTextAppendV1` 协商、`shell.subscribe`/`shell.updated`、`session.open`、`textAppend` 流式合入、丢弃真实 `session.send` 响应后重连用 `command.read` 按原命令 UUID 查回执且模型仅收到 1 次提交（零调用 `frontend.subscribe`）。
     - 实机窗口待人工拍板（见下方 macOS 真机验收清单）：在 macOS 真机窗口对比 120Hz 流式滚动/分屏拖拽帧率、系统中文输入法手打（零误发/零丢字）与内存峰值，与下方优化后 Electron 实测成绩单对账后拍板。
  2. **Rust 共享内核票（`clients/client-core` 10/10 全绿 + 架构门禁升级 + 移动端对照清单）**：
     - 自动化已证明：纯 Rust `ShellState` 与零克隆原地 `apply_conversation_patch_in_place` 使 1,500 Turn 单步流式合并 p95 从 **3,882 µs 降至 3 µs（~1,294x 加速）**；`scripts/check-architecture.py` 已升级支持 TS/JS 多行 import/重导出/字面量 `import()`/`require()` 与离线 `cargo metadata` crate 依赖图（8 条规则全绿，含 `areal-client-core` 四项直接依赖白名单与 `std::net`/`fs`/`process` 禁令及 4 组反例单测）；逐文件移动端回接对照清单见 [移动端回接对照清单](client-core-mobile-alignment.md)。
  3. **浏览器形态 B 票（`@areal/browser-automation` 真 Chromium Sidecar 原型 4/4 E2E 全绿）**：
     - 自动化已证明：`modeBSidecar.ts` + `modeBControl.ts` 拉起真实 headless Chromium，跑通 1280×720 PNG/JPEG 视口预览帧捕获与 4 条硬场景 E2E（批准后用户抢占拦截、拖动中失焦触发真 `pointerup` 释放、真实跨页导航换代拦截、关闭立即吊销文档授权且 6/6 受控 Chromium PID 全部退出）。
  4. **Electron 核心体验定型成绩单（全量单测 1,286/1,286 + 真实 Electron 44.9.3 窗口实测）**：
     - 架构与渲染优化：`streamingFrameCoalescer` 已接进 React 实际订阅的 `services.onState` 路径（同帧 25 笔流式补丁收敛为 1 次通知，终态/失效/切会话立即结算）；历史 Turn 启用离屏跳过（`turnVisibility.ts` + `Messages.tsx` `content-visibility: auto`）；`workbench.css` 实删 55 组死规则（`5,945 -> 5,603` 行，**-342 行**）并锁降阻断基线；**五大核心巨石文件全部拆解到位**——`PluginCenter.tsx`（**2,752 → 387 行**）、`TaskCenter.tsx`（**2,361 → 453 行**）、`Messages.tsx`（**1,952 → 515 行**）、`Composer.tsx`（**1,819 → 517 行**）、`DraftComposer.tsx`（**1,260 → 493 行**），拆出子模块均 `< 460` 行且原有单测、UNKNOWN 回执语义与无障碍对照全绿；Bots 保持取消启动预加载 + 内嵌按需挂载与 `?surface=bots` 并存；新增 `renderer-design-system-isolation` 阻断规则与 `start.mjs` 缺 `renderer/dist` 快速失败提示。
     - 真实可见 Electron 44.9.3 窗口 + 真实 Host + 真实 Core 成绩单（隔离环境复测）：1,500 轮（12.3 MB 源历史）冷读 P50 **67.3 ms** / P95 **71.4 ms** / Max **71.7 ms**，缓存命中 P50 **48.4 ms** / P95 **52.8 ms**；64 KiB 200 步流式总 WS 帧 **214.7 KB**（重放解析总耗时 0.105 ms），渲染进程工作集 **401–508 MiB** / 已用 JS 堆 **33–59 MiB**。

---

## 5. Stage 2 macOS 真机窗口验收清单（W6 最终拍板用）

自动化测试已证明 Host 协议增量、纯 Rust 1,500 Turn 原地合并、浏览器形态 B 四场景控制面状态机与 `nsh 0.8.1` headless 行为；以下 3 项需在 macOS 真实图形会话中人工观察并记录对比数据后拍板：

1. **NSH 0.8.1 实窗与中文输入法手测**：
   - 命令：`cd clients/nsh && nsh dev .`
   - 预期：原生 macOS 窗口拉起，左侧栏拖动/按钮缩放在 `[180px, 420px]` 平滑无撕裂，切系统拼音输入法组合态按 Enter 不误发、按 Esc 仅取消候选词、提交后正文不丢字。
2. **优化后 Electron 独立子界面与流式渲染手测**：
   - 命令：在隔离用户目录启动 `clients/gui`，打开 `?surface=bots` 与 `?surface=trajectory&projectId=<id>&threadId=<id>`，并在 1,000+ Turn 会话中触发长回答流式输出。
   - 预期：默认启动不再加载 Bots 代码包；独立子界面可正常打开并返回主工作台；长回答流式输出时历史 Turn 不抖动、滚动跟手。
3. **浏览器形态 B 独立 Chrome 接管实窗对比（后续接入 Sidecar 后）**：
   - 预期：批准点击后立刻切入人工接管窗口不触发迟到点击；拖拽途中 `Cmd+Tab` 失焦后指针不卡死；关闭标签后原文件授权不可复用。
