**中文** | [English](architecture.en.md)

# 架构与目录

Core 负责审批、工具历史和线程媒体。Host BrowserService 负责工作区租约、连接与页面身份、控制轮次、授权及命令回执。Runtime 监督固定版本的 Chromium 工作进程。Electron 通过 Host 提交请求并绘制获授权的画面，Main 保留应用生命周期、通知与安全的系统打开器。提供方失联即停止派发。恢复时查询原回执，证据不足保留 UNKNOWN。

共享 Host 的[目标设计与阶段](../development/shared-host-spec.md)由 [ADR 0016](../adr/0016-shared-host.md)确定，契约见 [Host API](../api/host.md)。每用户 Rust Host 持有认证控制、项目监督、凭据、提交 journal、定时激活与执行准备，以及已实现的 Remote Gateway 和 provider subscription 传输；Core 保留执行和历史权威。GUI 默认连接 Rust Host。Main 提供嵌入式浏览器适配和系统通知。Main 持有桌面启动的 Host 生命周期管道。关闭窗口保留 Host、定时任务和远程接入。退出应用等待本代 Host 完成停止。空闲项目按十五分钟连续空闲窗口休眠，不改变用户调度意图。Host 按来源保存的休眠偏好保护真实运行中的工作。Host-owned 与 `legacyPending` 分别报告；旧后台仅经显式恢复路径检查和退役。Remote 方法按实际能力协商，不因入口可连接而推断所有客户端方法已受支持。

AReaL-Harness 采用 **Clients → Core → Runtime** 分层。Core 是会话、Turn、模型循环与 Agent 状态的唯一所有者；Runtime 只处理执行权限、操作事实和资源生命周期。客户端不维护另一套权威历史。

[ADR 0017](../adr/0017-one-protocol-one-ui.md) 定义尚未完成的统一协议目标。客户端所需业务经 Host 协议提供，Host 负责认证、授权、路由、跨项目业务、提交 journal 和凭据保管。项目服务只监督进程，不向客户端提供接口或承载业务；单项目业务以及执行和历史权威归 Core。

持锁 Host 独占提交 Journal；回执按原命令 ID 查询，缓存不改变持久完成边界，也不允许重放 UNKNOWN。

桌面断开后，健康提供方继续支持定时浏览器工具。准备、审批及单次执行始终绑定原 Core 连接、Turn、调用、计划摘要和代次围栏。提供方失联后结算本次运行，后续运行不再发布不可用工具。定时只读 describe 仍按发现处理，显式询问预设下的 describe 走审批流程。

Renderer 通过 Host 订阅业务状态。Electron IPC 单独发布菜单栏、启动恢复等外壳状态，订阅绑定当前窗口的主文档。

Node Workbench 业务服务已退役；跨项目业务归 Rust Host，执行与历史归 Core。Electron 外壳、浏览器适配和 Node Relay 仍保留。Relay 只承担独立传输职责，不拥有会话、执行或命令回执。Gen UI、MCP Apps 页面与旧电脑控制能力已退役；普通 MCP 工具及 `browser_v1` 保留。

Host 的提交 Journal 由当前持锁 Host 独占，已核验记录保存在内存中，单条回执按原命令 ID 查询。文件被替换或权限变化时失效并重新核验；写入失败先失效，后续从持久证据恢复。缓存不改变落盘完成信号，也不把 UNKNOWN 变成可重放提交。

供应商设置的首屏读取只投影 Host 解析的配置和凭据引用；安全存储检查与项目配置对账在后台继续，不阻塞目录展示。目录投影不替换执行快照，也不表示凭据已通过检查。 手机连接身份初始化也不阻塞工作台就绪；手机命令仍等待原初始化结果，失败保留原回执，通过现有重连路径核查恢复。

![架构](diagrams/architecture.svg)

[draw.io 源文件](diagrams/architecture.drawio) · [PNG](diagrams/architecture.png) · [图表规范](STYLE_GUIDE.md)

Renderer 界面语言由已有 application preferences 保存，仅允许 zh-CN 与 en。React Intl 从随包词条派生显示文案、数字与日期，不改变 Core 状态、配置或会话身份。持续显示的本地提示保存消息描述与原始参数，在渲染时翻译；原始诊断与第三方正文保持原文。开发合同见[GUI 语言说明](../../clients/gui/README.md#界面语言与文案开发)。

GUI Renderer 只在 `desktop-services.ts` 读取 preload 对象，由 `initializeDesktopServices` 完成本机初始化并返回 `PlatformServices`；`main.tsx` 只接收该平台接口。原生资源选择和图标加载通过该接口传递能力；缺少能力时不建立桌面订阅或原生资源入口。React 组件不另行读取全局 bridge。Main 继续校验 IPC 来源并持有窗口、App token 和原生授权，Core/Runtime 保持执行与历史权威。

`no-renderer-desktop-bridge` 静态规则覆盖 Renderer 以及 `app`、`client`、`remote`、`remote-client`、`ui` 共享包，禁止界面直接使用 preload 全局对象或导入 `desktop-contract` 桌面传输模块。只有明确的 `renderer/src/desktop-services.ts` 和 `desktop-response.ts` 可导入传输模块，preload 只由前者读取。`.test.*` 与 `.spec.*` 文件可设置 bridge mock，不需要逐行关闭规则；生产辅助文件不享有该例外。

## 模块职责

| 模块 | 职责 |
|---|---|
| `clients/cli`, `clients/tui` | CLI 与终端；初始化连接、显示投影与提交请求 |
| `clients/gui` | React/Electron 桌面客户端；窄 IPC、原生资源、公开服务发现与可重建投影 |
| `clients/mobile` | Capacitor iOS/Android Remote 客户端；复用 GUI mobile 入口、共享 Remote 协议与会话组件，原生适配负责钥匙串、Android Keystore、扫码与生命周期；能力与验收边界见 [iOS 开发指南](../development/ios-development.md) |
| `core/config` | 解析用户配置、来源、凭据引用和 Skill 目录，定义工具宿主的代理环境白名单；不依赖 Engine 或 Runtime |
| `core/protocol` | 客户端协议投影和共享类型 |
| `core/engine` | 模型、工具、历史、持久化、父子任务和 Workgroup |
| `core/app-server` | WebSocket、认证、订阅、回调关联；不拥有另一份历史 |
| `core/local-service` | 共享服务发现、配置兼容性和控制客户端，只依赖 config/protocol |
| `core/service-host` | Rust 可信 launcher 和独立本地服务宿主，管理 Core/Runtime 生命周期、私有管道与空闲容量轮换 |
| `core/server` | 装配配置、模型、MCP、Host、Runtime 和关闭流程 |
| `core/trajectory` | 共享的持久 OTLP 队列、采集健康、上传进程与有界导出状态 |
| `core/plugins` | Codex 兼容插件包解析、本地 marketplace、摘要缓存与安装/启用事务；不执行包代码 |
| `core/mcp` | 官方 rmcp 客户端与结果适配，不拥有 Turn |
| `core/sdk-typescript` | 选定 DSH 工具/文件服务适配和独立 Node Host |
| `runtime/protocol`, `runtime/client` | 独立执行契约与 Rust 私有管道客户端 |
| `runtime/supervisor` | Scope、权限收窄、祖先预算、去重与清理 |
| `runtime/host-tools` | Core 与原生后端共用的可信宿主工具发现；不执行任务、不授予权限 |
| `runtime/exec-native`, `runtime/fs-helper` | OS 沙箱、进程/PTY 与描述符文件操作 |
| `runtime/daemon` | 二进制、Cordis 装配与私有 RPC |
| `runtime/sdk-typescript` | 可信宿主独占连接的底层 Node.js SDK |

`supervisor` 依赖 `protocol`，`exec-native` 实现 Supervisor 后端接口，daemon 负责装配。Engine 不依赖 app-server 或客户端；配置由 server 解析并注入，SDK 不自行寻找用户配置。

Linux `exec-native` 为每次执行启动同 crate 提供的独立 Rust 二进制 `areal-runtime-reaper`，由它作为 subreaper 拥有实际命令及被收养后代的等待与回收；Runtime 等待 helper 并核验私有退出/清理回执。helper 与 daemon、文件助手一同发布在 `libexec/areal`，不依赖 Python。macOS 在进程组清理之外，使用 `libproc` 跟踪和清退已观察到的后代。这些职责不放入 Core 模型循环，也不替代外层服务管理器或容器 init；平台差异与保证边界见 [Runtime 清理契约](../api/runtime.md#输出与清理)。

Engine 的 `session_name` 模块拥有会话名称的单次异步总结、持久化领取与当前状态合并，复用共享模型容量和关闭生命周期。客户端仅投影 Core 名称与本地手动覆盖，不调度命名推理；字段与失败边界见 [Core 会话名称契约](../api/core.md#会话名称)。

Engine 的 `catalog` 模块维护内存中的 UUID 与创建顺序索引，注册和回滚同时更新两者。索引仅持有会话句柄与不可变排序键，动态元数据仍来自当前会话；查询只投影当前页，授权 ID 集合先与索引求交。桌面视图复用 Core 的类型化过滤；冷目录按轻量字段预过滤，已加载会话检查当前状态。任意 Rust 过滤闭包仍检查候选投影。目录锁在等待会话锁前释放。

默认使用内存目录；`sqlite` 模式仅持久索引不可变 `(id,created_at)`，由一个有界批量写入线程和两个读取线程访问 WAL 数据库。查询在相同代际下接回当前会话，索引落后时回退到内存；故障或写队列溢出则在本次实例中停用 SQLite。内存索引继续保留用于回退，启动核对全部索引键；全量模式完整恢复文件。`store::lazy` 提供基于 JSON 清单或 SQLite 的可重建元数据缓存，验证事实身份后由 `dormant` 保存紧凑目录；完整历史、工具绑定和事件窗口在首次使用时恢复。`memory-lazy` 与 `sqlite-lazy` 均直接使用内存排序目录查询；后者用 SQLite 持久化元数据，减少大 JSON 清单的整体编解码与重写。复杂所有权与未结算执行仍走原完整恢复，缓存不决定执行事实。所有模式仍枚举文件；未提供自动历史淘汰或全文检索。文件记录继续承担事实与恢复，写入顺序、同步落盘和状态版本不变。配置见[会话目录后端](../guides/configuration.md#会话目录后端)，接口边界见 [Core API](../api/core.md#传输与会话)。

Engine 的 `execution_trace` 模块将实测活动计时保存到现有 Turn 历史；只读查询复用历史分页和委派归属，通过 Workgroup 的可信工厂读取绑定的隔离 worker 历史，不取得第二个 Store 写入所有权。GUI 只组织查询、展示与复制；本地排查独立于采集上传设置。字段、兼容性和原文读取边界见[Core API](../api/core.md#本地执行轨迹查看)。

Engine 的 `trajectory` 模块记录模型和工具的执行内容，通过 `tracing` 暴露轨迹；server 的 `telemetry` 模块装配标准 OpenTelemetry Traces/Logs SDK 和 OTLP 导出。Engine 不读取遥测环境变量，也不依赖上报后端；配置见[轨迹上报](../guides/configuration.md#opentelemetry-轨迹上报)。

离线训练制样由 `scripts/training_data.py` 读取已导出的轨迹或 AReaL token 对象，写入请求候选、SFT tokens 与逐条审计。它不参与 Engine 循环或上传结算；训练环境的依赖只由显式脚本入口加载。[使用与边界](../guides/training-data.md)。

server 在安装遥测时为 Engine 注入共享采集预算；Engine 用借用序列化与有界流式缓冲保存逻辑消息和最终模型请求，容量不足只丢弃遥测副本。持久事件桥接层负责 Turn 序号和终态清单，接收端据此区分执行完成与完整送达；协议见[Core 轨迹契约](../api/core.md#持久轨迹协议)。

可选持久轨迹导出由 `core/config` 解析 `[trajectory]`，`core/trajectory` 管理有界内存缓冲、磁盘队列与独立上传进程。队列默认位于用户 home，按配置文件身份隔离，同一配置的共享服务和独占 CLI run 共用；网络上传不进入 Turn 结算或 Runtime 生命周期。CLI/TUI 通过可取消后台检查报告一次异常，GUI 按可见性轮询状态；客户端只读取导出状态，并通过 Core 的公开控制入口切换启停或请求重试，远端按标准 OTLP Logs 接收，平台分析登记属于接收端集成。配置、容量与失败边界见[持久轨迹导出](../guides/configuration.md#持久轨迹导出)。

Skill 发现由 `core/config` 根据可信启动参数执行，只返回元信息和独立告警；其无状态文件头解析器由 Engine 的显式部署登记复用。Engine 不自行查找用户配置。`core/engine/src/desktop/skills.rs` 保存登记目录描述符，异步、有界地读取当前资源；`desktop/skill_loading.rs` 复用目录授权实现主体完整加载与模型附件分页。Core 工具投影和请求预检保持首次主体交付完整，成功响应后沿用既有历史压缩。配置与读取契约见 [Skill 指南](../guides/skills.md)。

Codex 兼容包由 `core/plugins` 持有本地安装与范围选择；Engine 登记不可变插件 Skill 根，并在 Turn 提交时固定引用、读取时检查当前撤权。普通会话可以发现新安装，显式 Profile、旧版只读 Side 和隔离 worker 不自动扩权。onboarding 使用已有普通 Turn 入口；客户端通过现有管理收据恢复 UNKNOWN。独立 Skills 保持动态描述符读取契约。当前支持及限制见[插件指南](../guides/plugins.md)，后续完整兼容任务见[实施计划](../development/codex-plugins-plan.md)。

组件支持报告归同一包解析器，候选报告绑定 `admissionDigest ?? sourceDigest`，安装报告绑定 `installedDigest`。Store 将当前启用意图与准确包摘要的静态兼容组合为有效选择；历史 Skill 以自身不可变包检查，Engine 按精确 id/revision 投影准入。Hook 声明和 Apps 文档复用原解析所有者，报告读取不执行包代码，认证、连接与信任仍归现有运行所有者。

插件离线读取复用 `core/plugins::Store::read_snapshot`。Main 在项目启动前调用同产物的短命 CLI，使用可信配置 home 与已登记工作区，Renderer 只接收带作用域、revision 和读取时间的静态投影；运行状态仍由对应 Core 提供。Commands 携带安装摘要引用进入普通提交，Agents 转为带来源的不可变 Profile。配置 Store 保存普通值与秘密引用，连接时由 Engine 解析秘密；共享配置不会向其它已运行 Core 自动注入新秘密。开发来源变化生成新安装快照，旧 Turn 保留原内容，新的 MCP/Hook 信任按新摘要重新判断。普通 Skill 元信息由可信发现源刷新，下一轮更新自动发现的 Profile，显式 Profile 保留原选择。

### 多格式插件导入决策

插件按格式及其支持版本导入，再接入同一套 AReaL 原生组件与执行所有者。新包优先使用 Agent Plugins 1.0.0 的 Skills/MCP 结构；Codex、Claude、Cursor 和 ZCode 的发现顺序、默认目录、marketplace 合并及扩展规则由兼容导入边界解释。可读取 manifest 不代表支持该宿主的全部运行语义。未知 Portable schema 不回退为另一格式。

导入结果保留包身份、组件名称、声明位置及所需语义。包发现与有效定义仍归 `core/plugins`；MCP 配置校验、认证与连接仍归 `core/mcp`。支持报告、预览与执行复用同一声明解释，管理结果仅输出脱敏投影。来源格式不授予 Hook、工具、网络或文件权限。可选组件失败按其边界隔离，必需组件或包级要求不满足时阻止有效激活。

首个 MCP 切片由现有 `core/mcp` 持有文档声明解释，`core/plugins` 单向依赖该库并保存带来源的声明。接受包工具扩大到 MCP 库的编译依赖，换取一个解释入口，以及现有 MCP 调用接口和每服务校验的复用。该依赖不授予包发现网络或进程执行权，也不把连接状态写入 Store。

`PluginDeclaration` 私有保留原文、文档包装与延迟校验错误，公开安全的 envelope 投影和归一化配置。`McpComponentDocument` 关联原声明来源。Claude 按服务器保留最后定义后，再检查服务器数量及当前文档引用。原始 JSON 调用入口也经同一声明解释，静态报告不因完整运行校验而提前改变安装准入。

兼容证据分为格式识别、组件语义支持、当前环境可用和真实路径验收。当前 MCP 静态报告只承诺 `areal-mcp-document-envelope-v1`，不代表服务配置已通过运行时校验、已经认证或能够连接。用户配置值与秘密由配置所有者持有；插件依赖属于安装图，不与 MCP 连接状态合并。

选择这一结构是为了集中来源差异并复用现有权威。每个生态独立运行时会重复授权、取消和恢复逻辑；把所有字段压成通用 JSON 会丢失覆盖与执行语义，因此均不采用。原始安装包、来源与准入摘要、Store 事务、Turn 版本、撤权及 UNKNOWN 不重放保持原契约。以后导入规则若改变有效执行含义，必须定义重新审阅与旧引用策略，不能静默继承旧信任。分阶段范围与完成条件见[插件实施计划](../development/codex-plugins-plan.md#多格式导入演进)。

插件来源解析归 `core/plugins`，Git/npm 不执行安装脚本。`core/mcp` 持有认证、资源与连接版本，Engine 固定 Turn 的 schema/调用对象并拥有撤权、受理和清理。普通 MCP 工具、扩展调用、表单和原始工具结果沿既有权限与回执路径提供；模型投影剔除 `_meta`。Engine 不再持有 App 实例或页面工具执行器；历史 ToolExecution 的序列化字段保留原契约。

插件下载与准备不持有 Engine 目录刷新锁；Store 的跨进程锁和 revision CAS 负责提交，随后从同一安装状态快照在刷新锁内发布目录，连接排空在锁外执行。MCP 清理未确认以类型化错误进入 `cleanupUnknown`，不能按普通失败重连；没有清理凭据的后续断开操作也不能清除此状态。跨实例共享启用状态与本实例受审阅定义分开：hook 调用前读取当前启用状态，后台协调取消已停用包的在途 hooks（包括升级后新版已删除定义的旧调用）；固定 Turn 版本不会固定启用权限。显式 Profile 默认排除插件，仅部署定义的 `allowPluginSkills` 可选择加入，且子任务继续受父任务插件范围约束；hook 角色与 matcher 使用已受理 Profile 身份，压缩保留子任务归属。状态轮询只读安装状态，不枚举包。组件解析按包身份、摘要和政策缓存，每次使用通过 NOFOLLOW 描述符检查文件/目录身份、权限、大小、mtime/ctime；变化后重新校验完整摘要。MCP 调用只验证所属包。该缓存不增加对任意同 UID 并发目录替换的隔离承诺。

插件 MRTR 在 `core/mcp` 通过现代 discovery/协商运行，Engine 绑定同一逻辑调用、逐轮权限和取消；opaque requestState 不进入 Renderer。原生文件选择归 Main，Core 校验字段/世代并委托 Runtime 以 NOFOLLOW 描述符导入受限快照，Renderer 只见不透明资源 URI。认证配置仅持安全存储引用；认证挑战与实际发送 token 的拒绝归 MCP 私有连接。App 订阅按实例/URI/世代共享首订阅、末退订，关闭与通知使用同一生命周期边界。

Goal 模式由 `core/engine/src/goals` 管理持久目标、请求账本与跨 Turn 续轮；用户队列与自动续轮共用准入入口。Clients 只维护投影，Runtime 沿用原执行边界。接口见 [Core API](../api/core.md#goals)。

交互式 TUI 与 Web 启动入口连接到同一部署服务；宿主独立于窗口存活，Store 保持单写者锁。Desktop Main 可直接复用发现与控制入口，见[本地服务契约](../api/local-service.md)。

Core 的生命周期判定区分普通停止准入与取消后的执行结算。Desktop 仅叠加自身连接和在途操作条件，可信 Main 的共用生命周期入口负责观察、确认范围及原实例退出核验；应用退出、重启和安装更新复用此入口。取消意图贯穿公共服务宿主，Queue 输入持久保留；部分停止和未知回执保持恢复状态，不由客户端推断全局回滚。接口见[桌面 API](../api/desktop.md)。

Task Mode 由 `core/engine/src/task_mode` 管理 Task/TaskRun、定时触发、独立 Channel 和 worker。它复用 Goal 账本与 Thread 准入，通信状态由 Core 持有；Inbox 是授权问题的查询投影。TaskRun worker 可跨协调 Turn，在独立 Session 中执行，仍由 Core 负责取消和结算。接口见 [Task 契约](../api/tasks.md)。

手动 Run Now 复用 Task 的原子提交、总预算与 queued Run 执行链。Core 持久保存 Run、目标快照和收据后才调用 Host 准备；客户端通过原请求的只读收据核对恢复，不改写计划或重放未知提交。

Task 持久化的唯一提交点为版本 6 的 `desktop/task-mode.json`。紧凑根引用不可变热 Task、按 Task 链接的历史与固定桶头的压缩 radix 收据/归属索引，索引深度受 256 位键宽限制，终止叶最多 64 行、普通打包 128 KiB，合法大单条仍受 256 MiB 硬上限约束。控制不触发历史扫描，只发布变更 Task、原始收据与根；普通保留检查有界，无法确认的历史继续留热。冷 Run 用量与计数同根提交，旧 Goal 身份不因归档变成普通 Goal。完整 Task 与历史读取继续在捕获快照上完成授权和投影；可信 Desktop 的轻量目录单独读取最近成功发布的有界视图，不等待 Task 写锁或克隆完整 Snapshot。文件先同步，根最后原子替换并同步目录；结果不明时冻结写入，重启校验、同步全部可达引用后再恢复。版本 1 至 5 的原字节先备份，原根引用的不可变文件保留；版本 6 阻止旧二进制忽略新摘要约束，迁移不依赖孤儿扫描。

可信本机的任务目录预览由 Core 读取一次原子发布根及其不可变定时摘要包，不打开 Store 或执行恢复。摘要与 Task、收据和归属索引同根提交，不另设可变索引。版本 5 保留原可信读取路径，用于升级前展示和发现启用安排，Core 合法启动后原子迁移。预览不证明实时运行状态或未知提交结果，也不能提供控制修订。Desktop 每个执行 owner 只维护一个目录缓存和 watch，任务中心、来源侧栏与通知共同消费；缺号、换代和背压后保留旧展示并重建基线。执行激活归 Rust Host，Core 仍独占触发、漏执行与重叠准入。Host 仅激活已发布目录中含启用任务且保存了启动输入的项目。Host 常驻认证连接负责 `areal/task/host/ready` 与 `areal/task/prepare`，校验运行目录并准备当前模型和资源 profile。资源变化沿原生命周期路径受控重启，保留原 Run 身份及历史资源版本。项目停止抑制持久化于 Host，只有显式恢复定时执行才解除。Desktop 只投影抑制及激活错误。边界见[本地服务 API](../api/local-service.md#已发布任务目录预览)与[Task API](../api/tasks.md#轻量目录与-owner-更新)。

普通可写桌面会话通过 Core 的 `scheduled_task_*` 工具创建和管理定时任务。工具上下文绑定当前已注册 Host 的身份与连接、来源 Thread 及 cwd，冻结的权限和工具 allowlist 继续生效。`sourceThreadId` 仅负责来源关联，`threadId` 保留独立执行锚点，每次 Run 另建 Thread。写入键来自持久 tool-call 身份，回执核对保留 UNKNOWN，修订冲突不能静默覆盖。`deletedAt` 墓碑复用取消与停止结算路径，保留历史、回执和容量占用。来源对话中的持久任务卡、右上角列表和全局中心读取同一 Task。新建独立任务也使用普通会话工具链路，不依赖 Renderer 轮询确认。

历史 task-draft 定时任务管理界面复用普通 Messages 与 Composer，直接复用普通会话的 TaskResourcesPopover；ConversationStatusCard 增加任务描述与状态概要，不建立固定右栏。宿主 task-draft 在同一管理 Thread 中解释 Agent 回复并校验保存；Core 历史保持原样，界面只读取解码后的显示投影。创建收据和逐轮修改收据阻止重复处理；执行限制不由 Renderer 的权限菜单解除。新建自动准备独立工作目录和管理 Thread，目录归 ProjectlessWorkspaces 分配；已有任务保留原归属，宿主和 Core 校验目录边界。管理 Thread 与执行 Thread 分离，执行锚点继承管理 Thread 的 cwd。提案摘要绑定原始结构化时间意图；Core 先重放原收据，再按一次捕获的时钟解析新提交。日历规则与固定间隔由同一 Core 计算器验证、预览和推进，宿主只格式化展示。旧固定间隔保持秒数和原游标，日历按保存时区处理缺日和夏令时。最近触发决定与游标原子提交；新 Run 保存已受理规则，后续修改不改写其规则、目标或准备事实。安排与控制消息的成功状态仅来自匹配宿主收据。定时 Task 的根 Thread 只定位执行环境；每个 Run 新建会话并冻结配置。Core 持有触发、离线补执行和忙碌跳过，经认证桌面 Host 通过 prepare/ready 提供配置及工具。暂停安排只影响后续触发，停止或恢复通过 Run 控制，审批超时保留受阻执行。

![Task Mode](diagrams/task-mode-mailbox-architecture.svg)

[draw.io 源文件](diagrams/task-mode-mailbox-architecture.drawio) · [异步交互流程](diagrams/task-mode-mailbox-flow.svg) · [流程源文件](diagrams/task-mode-mailbox-flow.drawio)

`clients/cli` 提供 Rust 命令入口 `areal`，分派到 TUI、非交互客户端、Core server 和服务宿主的库入口；Core 不依赖客户端。`core/service-host` 的 Rust launcher 持有独立 Core/Runtime 进程与私有生命周期管道，Linux 不依赖 Python；macOS 的可信 service-host、launcher、Core 和 Runtime 由 `/usr/bin/python3` 作为实际父进程启动，以满足本地可执行文件的启动约束；`core/local-service/native_process` 只适配服务链的进程身份、显式描述符与生命周期，不参与 Runtime sandbox 或权限决策。`scripts/launch.py` 保留用于开发脚本与独立评测入口。发行目录 `bin` 只含 `areal`，Runtime daemon/file helper 放在 `libexec/areal`，不并入客户端进程。命令契约见[客户端指南](../guides/clients.md)。

历史记录只证实直接 Rust 启动曾收到 SIGKILL、Python 路径成功，以及后续直接启动也曾成功。发送信号的一方仍未归因，不能据此认定 AMFI、TCC、隔离属性或某个安全产品是根因。GUI 的依赖预检只在启动新后台前检查所选开发工具及系统 Python，不改变父进程身份、描述符、信号、退出回执或 Runtime 权限。

macOS Runtime 还随包提供独立 Bash，作为受限命令的私有 shell 资源，并在进入沙箱前解析系统 Git 的真实工具链路径；这些适配只解决工具启动与临时目录兼容，不改变 Core 的任务执行循环或 Scope 隔离。资源布局、第三方许可证与边界见 [Runtime 契约](../api/runtime.md#macos-受限命令的系统工具)。

## 状态与执行

历史读取与执行准入在同一 Core 内分离：Host 固定项目及存储身份，Core 在执行配置不可用时仍提供鉴权后的历史与回执读取，并阻止新执行。客户端分别投影读取与执行状态，不能因供应商删除或凭据缺失隐藏已保存消息。恢复沿原生命周期与回执完成，不新增历史副本；详见[凭据与历史边界](credential-history-independence.md)。

GUI 重连遇到本工作台管理项目的纯二进制版本冲突时，复用带原服务身份与代际的空闲更新回执，完成清理后再连接新实例。确定因忙碌而拒绝停止时继续观察原实例，由既有重连调度退避等待更新；未确认的停止不重发。未连接项目的会话恢复先尝试有锁保护的持久化只读历史，再连接所选会话所属的执行项目并切换到在线订阅；持久化读取不可用时沿在线读取路径恢复，不批量启动其他工作树。失败原因和连接详情在原页面可达。

GUI 首次展示与后台就绪分别判定。Renderer 在主题和图标加载页可绘制后，通过现有窄 IPC 通知 Main；Main 结合原生绘制事件，只消费一次自动展示机会。关闭窗口取消尚未发生的自动展示，后续恢复不能重新打开或抢焦点。后台、项目及原会话沿现有观察链恢复。初始恢复成功前只显示图标与加载状态，不挂载首页、侧栏、新会话或 Projectless 准备入口；成功后一次性挂载完整工作台。失败留在加载页，通过现有所有者恢复。执行入口继续受连接、会话恢复及 Core 准入约束。恢复失败保留原选择和草稿，并使用现有重试、后台详情及退出路径。

Renderer 的 `state/` 所有者分别管理启动、导航、工作区、任务、外观与通知的界面状态，领域 store 通过 `useSyncExternalStore` 订阅；持久化沿用原偏好键和所有者。`App.tsx` 保留读取与写入跨领域状态的编排 effect，不能把 Core 收据、历史或 UNKNOWN 恢复变成 store 内的重发逻辑。

Renderer 通过 Host 分别订阅资料库和当前会话。Host 校验连接、会话身份及序列，失效时客户端重新读取原状态。已受理的请求继续使用原请求 ID 核查。支持有界历史的 Core 通过 `areal/thread/observe` 提供近期窗口，较早历史和超大条目由分页与分片读取；Renderer 在主动向上滚轮、键盘、滚动条或触摸阅读时，每次新输入最多读取一页，并在合并后恢复阅读锚点。短历史可通过后续输入继续读取，加载中与失败期间的输入不排队。时间线可聚焦以接收导航键；正常阅读没有普通历史加载按钮，加载只显示状态，失败提供独立重试。Desktop 每个窗口最多缓存 4 页较早正文；卸载页只保留当前快照内的轻量游标记录，在原位置提供可回读占位，回读仍受相同正文缓存上限约束。各阅读视图通过版本化目标保护当前正文页；缓存不足时拒绝新页而不驱逐目标。重新观察或游标失效重建窗口与占位，受保护正文等待权威核实。Messages 的显式阅读状态负责恢复、取消与定位，Desktop history 的 ensureAnchor 在有限扫描内取回缺失正文；缺页拓扑与正文驻留分别管理以保留语义分组身份。显示窗口不包含另一份完整权威历史。正在变化的单个 Item 通知仍整体替换，单条记录解析与活动条目增长的限制见 [Core 历史契约](../api/core.md)。

Renderer 文档重载或崩溃后，新文档重新观察原 Turn 和模型连接，保留历史与草稿。`test:service-reopen` 用同一模型连接上的新增片段验证恢复。Main 意外退出时，后继客户端重新挂接原 Host 和 Core。用户确认停止后台再退出时，原停止回执与进程退出分别核对，重开先恢复历史和草稿，随后显式激活项目才产生后继 Core 代际。

同一 Thread 的变更串行，不同 Thread 可并发。模型请求、工具等待及子任务等待不跨等待持有会话锁。模型许可不跨工具执行持有，活动 Turn、模型请求和 OS 进程是独立限额。

工具先持久化意图，再提交 Runtime 或外部宿主，确认后记录结果。Store 的热快照与不可变 SHA-256 历史分段共同保存权威历史；先同步冷分段再提交快照引用，模型仅使用有界 checkpoint 与近期原文。媒体和大工具结果原文存入按 SHA-256 寻址的 Blob；工具结果引用由所属 Thread 的调用记录授权，首次工具结果视图只生成一次并随历史持久化；显式启用的实验观察投影只影响模型请求，不回写权威历史。重启将未完成执行标为 UNKNOWN；不自动重放。归档释放热历史，drain 后 GC 按引用回收 Blob。

Engine 的 `context` 与 `history` 模块统一规划完整模型请求，校验压缩候选后交由 Store 原子保存；Clients 只显示预算与压缩结果。分配与失败规则见[上下文管理](context-management.md)。

Workgroup 的 `handoff` 模块投影隔离 worker 已提交的阶段与最终报告；报告的来源与分页沿用共享子任务契约，执行、清理、验证和交付状态仍由各自所有者确认。可信启动工具链发现归 `runtime/host-tools`，只读程序资源范围由 Runtime 执行，不依赖任务内容；接口见 [Runtime](../api/runtime.md#macos-受限命令的系统工具)。

普通[Agent 委派](multi-agent.md)共享工作区、独立上下文；[Workgroup](workgroups.md)使用隔离写工作区并验证制品。Core 管调度，Runtime 不选择并行宽度。插件、stdio MCP 与 Core 仍是可信宿主；broker 权限不等于 Host OS 隔离，见[插件边界](plugins.md)。

可选[研究 Agent](../guides/tools.md#research-agents)由 Core 管理只读源码、私有 scratch 与共享预算，默认异步派发，是否委派由模型决定。短句柄缓存属于活动 Turn，压缩保留、结束失效；Store 继续保留原始执行历史。模型 HTTP 层记录脱敏参数与用量，未完成响应恢复不重放已执行工具，见 [Core API](../api/core.md#recovery)。

订阅转发器只持有有界、易失的账号/Thread/Turn 路由亲和性，Core 提供可信请求所有者；路由状态不进入模型历史，也不承担恢复或工具调度。

`core/engine/src/model/tool_calls.rs` 统一请求级工具缓冲预算与脱敏诊断；Engine 提供执行额度，模型适配器在积累响应时约束资源。媒体自动无损压缩应由模态预处理负责，并单独验证还原一致性；当前工具缓冲预算按原始 UTF-8 字节计量，不触发媒体压缩。

Engine 的 `diagnostics` 模块对非权威排障制品执行有界保留，server 装配启动与周期清理；service-host 管理宿主/launcher 日志与握手临时目录的租约回收。诊断回收不改变历史与 Goal 账本的恢复语义，策略见 [Core API](../api/core.md#recovery) 和 [本地服务契约](../api/local-service.md)。

Fork 与 Side 复用 Core/Runtime 的会话、历史和执行所有者。`conversation.origin` 记录内容来源，不承担 Agent 委派或取消归属。Fork 在当前共享工作区分支对话。新建 Side 保存版本 2 和 `sideExecutableV2` 策略，继承来源当前配置并复用普通会话的提交、工具、权限和压缩路径。稳定来源历史仅供模型参考，活动轮次只复制用户输入，子会话界面与执行账本从空白开始。旧版 `sideReadOnlyV1` 在存储校验、工具目录、指令和 Runtime Scope 中保持只读。Renderer 用完整 `Composer` 与 `Messages` 展示每个子会话，以项目、来源和子会话 ID 管理临时标签、草稿与引用。Core 持有创建及关闭收据；关闭先建立持久准入屏障，再停止并结算资源，UNKNOWN 不重放。隐藏面板和切换来源保留活动会话，关闭标签释放该子会话，重启不恢复新标签。Esc 按面板 DOM 归属路由。接口见[桌面 API](../api/desktop.md#side-chat)。源码、确定性本地模型、真实供应商与安装包分别验证。

桌面目录准入核对 Core 保存的 V2 来源与相同物理 cwd，将 Side 及其委派子任务映射到来源 Session 作者；原子首问同样先准入。文件与浏览器结果沿子会话的执行 Core/root 路由。首轮使用固定浏览器工具定义，旧版 Side 不扩权。

提示词预测复用这两个 Composer。只有已显示且开启该功能的 GUI 请求最新成功轮次的候选；Core 保留该轮实际模型实例，独立发送无工具 `promptPrediction` 请求。一个持久化的 `DesktopState.promptPrediction` 标签槽负责来源、去重、恢复与失效；专用通知只更新该槽，Thread 快照负责恢复。待定尝试在重启后不可重试，已有候选原样恢复。预测不创建 Turn/Item、不进入 Solve 上下文。Lexical 在真实文档外显示候选，裸 Tab 仅接受到草稿；新输入暂时隐藏而不删除候选。模型容量、取消和最终发布验证归 Core；设置、需求与呈现归 GUI。详见[Core API](../api/core.md#下一条提示词预测)。

观察按 AX 子节点顺序处理，跟踪匿名祖先污染，先过滤字段及子树，再计量和去重。只有同页、同一控制轮次、已批准且未过期的原生 GET 表单可以显示结果标题或 Ref，且来源、路径、参数名、值、重复次数及提交控件须完全一致。POST、密码、验证码、同值歧义、目标变化、分类失败及接管或导航中断均须脱敏。字段值与网址查询串始终隐藏。预览、工具、区域、元素及样式试改前后截图都在采集前后用隔离环境检查各帧及影子树。敏感字段、瞬态变化、不可读或超时均不输出字节、不生成媒体、不缓存像素。文本例外不扩大像素权限。

获授权的本机用户可在项目和线程对应的规范工作区内登记相对 HTML 路径。Host 拒绝符号链接和越界访问，核对文件身份并限制入口为 20 MiB。非透明 documentRef 绑定目标和代次。exactHtml 和 workspaceDirectory 强制执行 MIME、私有请求头及 CSP。Agent 另行审批并绑定文件摘要。不开放任意文件网址或目标路径。一次性下载要求前台焦点和用户亲自选址。取消、失焦、切换标签、系统选择器不可用或超过 64 MiB 都会中止并清理临时数据。

客户端设计规则与页面模式归 [`clients/gui/design-system/`](../../clients/gui/design-system/README.md)。`@areal/ui-tokens` 提供基础值与调色板，`@areal/ui-contracts` 提供平台无关合同。[`@areal/ui-web`](../../clients/gui/packages/ui-web/README.md) 提供 React 控件和预编译样式。`@areal/harness-ui` 在工作区内组合领域界面，依赖共享的差异查看器补丁。renderer 保留偏好、翻译和业务动作。规则目录不承载业务执行或第二份可编辑值。迁移边界见 [D-004](../../design/decisions/004-local-ui-package.md)。[设计系统架构](../../clients/gui/design-system/architecture.md)明确架构、Base、独立题目与反馈的阶段准入；包构建和目录生成不代表完整 Base 或视觉验收完成。

顶层工具和 47 个嵌套命令分别审计。命令套件使用真实 Core 审批，检查拒绝重放、安全定位输入、待决弹窗和受保护截图。43 个方法有安全用例。任意 evaluate（含 Playwright 与定位器求值）、recordingStart、recordingStatus（含 outputPath）和 recordingCancel 固定拒绝。两组退役决定仍须所有者在合并前确认。

SnapShots 的本机窗口捕获、系统全局快捷键、辅助功能读取进程和透明过渡窗口归 `app/src/core/snapshots/` 的 Main owner。设置复用 Library 的 `snapShot` 键。`renderer/src/snapshots/` 固定触发时的草稿归属，在 IndexedDB 保存图片与来源后才确认删除 Main 待交付文件；删除、会话创建后的迁移与已受理发送沿现有 Composer 生命周期处理。图片沿既有 Core blob 上传，来源上下文作为不可信窗口数据绑定图片，不新增 Agent 工具执行通道。接口见[桌面能力契约](../api/desktop.md#snapshots-桌面能力)。

## 客户端恢复与用户感知

GUI 订阅展示状态由 Desktop 的 `AppProviders` 统一投影，设置分组读取活动账号的本地授权事实，公开模型 JSON 缓存仅用于显示。目录确认中与已确认失效分开，Renderer 不以目录可用性阻止提交，执行资格由提交路径和 Core 判断。当前会话观察在连接后优先恢复，导航摘要后台更新。Core 原子观察结果中的配置、队列、交互和历史由同一模型安装操作发布，最新轮分页完成后基于实时模型合并。Main 合并同一事件循环内的投影通知，原生视图归属校验仍即时执行。

连接、显示同步、请求受理和执行结果是四个独立事实。连接中断不证明请求未受理；刷新失败不能推翻已知成功；收到受理收据也不代表执行成功。Core 持有方法的读写语义、受理结果和原始请求收据；Desktop 持有复合命令语义、原请求身份与可重建显示缓存；Renderer 持有草稿和提示的展示范围。Host 管理服务代际，Runtime 证明执行资源清理。恢复沿这些所有者进行，不增加通用工作流账本或客户端执行循环。

| 情况 | 系统行为 | 用户感知 |
|---|---|---|
| 短暂断连或可重试读取失败 | 有界退避、重新订阅并安装权威基线 | 自动重连和读取重试保持安静；停止自动恢复后才显示失败与重试入口 |
| 修改请求结果未知 | 保留原 requestId，只查询原收据 | 保留草稿，说明正在核对；不自动重复提交 |
| 原操作成功、列表或视图刷新失败 | 返回已知身份或结果，单独重试读取 | 原操作保持成功，提示仅归属未恢复的视图 |
| 权限、凭据或配置需要修改 | 保留结构化原因与操作范围 | 显示可执行的中文提示和对应入口 |
| 自动恢复耗尽或执行结果仍未知 | 停止自动尝试，保留原请求与诊断 | 显示受影响操作、当前事实和下一步；技术详情按需展开 |

错误的 `outcome` 与 `recovery` 表达可证明的事实；仅明确拒绝或 `noMutation` 才能说明未执行。未知收据、普通异常文本或断开的 socket 都不能据此重发修改。新的 Desktop 命令契约通过版本协商启用可对账的创建、配置和 Task 操作。提示绑定原 Project、Thread、requestId 和发生实例，只有匹配的权威结果才能结算对应提示，其他操作成功不会清除它。协议与兼容边界见 [Core API](../api/core.md) 和 [Desktop API](../api/desktop.md)。

服务崩溃后的自动换代必须经过现有本地服务所有者：原 Host 对意外 Core 退出和 Runtime 清理发布正向证明，在启动锁内复核原代际、同一 GUI owner、存活期、部署配置和二进制，并排除已受理或结算未知的显式停止。恢复预留与原代际到后继代际的回执只允许一个后继，丢失回复也不能启动第二个。缺少证明、Host 丢失、配置变化或明确停止均不自动换代。换代后只恢复观察和原请求核查，Core 的启动恢复负责将未完成执行标为 UNKNOWN，不重放未完成任务的模型请求、工具或外部效果；已授权且尚未开始的定时安排沿用其原有规则。详细保证见 [本地服务契约](../api/local-service.md)。

桌面 Worktree 由 `clients/gui/app/src/core/worktrees.cjs` 持有创建与线程绑定日志，`worktree-admission.cjs` 核对线程身份与定时任务目录的持久作者预约，`task-workspace-owners.cjs` 持久记录任务的实际宿主及可信线程锚点，`schedule-admission.cjs` 从 Core Task、桌面 owner、来源与执行锚点的同一 cwd 派生普通来源安排的共享资格，并保留自动分配项目外目录的旧任务家庭预约、执行准备和精确交互作者映射核查，`packages/workspace-git` 持有受控 Git 创建与事实核查。逻辑项目和物理执行目录分别登记。普通新会话使用当前目录与 Core；只有当前创建明确选择 Worktree 才分配新 checkout，不根据会话数量或旧偏好自动隔离。每个隔离 checkout 通过原服务入口启动独立 Core/Runtime，客户端仅聚合线程投影，不迁移 Core 历史。线程、子线程及请求收据定位原执行宿主，文件、进程和浏览器回调沿同一归属路由。接口和保证范围见[桌面宿主契约](../api/desktop.md#桌面宿主-worktree-契约)及[Worktree 指南](../guides/worktrees.md)。 环境配置归现有 library 的逻辑项目元数据，创建时冻结脚本；创建、环境脚本、删除与任务归属由 Rust Host 执行，上述桌面模块只保留投影和转发。空线程绑定不代表环境就绪，首条 Prompt 需等待 setup 成功。取消和删除保留原创建身份，删除 tombstone 阻止旧 owner 重连或回退来源。

GUI 的 `history-observation` 委托 `catalog-observation` 按项目、连接和代际合并目录读取：最多一批在途与一批待办，初次加载及显式刷新读取完整分页目录，生命周期通知只回读受影响会话的元数据。完整目录才交给 Worktree 所有者判断绑定；旧连接结果不发布，持续通知不延长已经完成批次的等待。导航缓存仍是可重建投影。

## 仓库目录

桌面客户端归属见[迁移决策](../adr/0001-desktop-client-module.md)。`clients/gui` 的 Electron 外壳通过共享 Host 连接项目 Core，提供系统原生能力。关闭窗口保留应用和后台。退出应用、覆盖安装后重启和安装更新等待当前 Host 的停止回执、进程退出与租约释放。Core 连续空闲十五分钟后可休眠。未来定时任务由 Host 按 published 的下一次触发时间唤醒 Core，即将到期或未结算的任务保活。GUI 构建、数据隔离与本地包见 [GUI 指南](../../clients/gui/README.md)。iOS/Android Remote 客户端位于 `clients/mobile`，Web、iOS 与 Android 通过 `@areal/remote-client` 共享协议、命令核对与会话状态；平台分别提供 IndexedDB、Keychain 与 Android Keystore 持久化适配。执行和历史权威仍在电脑端 Core/Runtime。Android 使用共享移动入口和原生 Keystore 适配，构建、Origin、兼容性和验收边界见 [Android 开发指南](../development/android-development.md)。

GUI的混合消息采用可重建展示投影：Markdown沿Streamdown，严格版本化`areal-ui`数据由共享UI目录校验并以只读React组件展示，Gen UI/MCP仍由原隔离宿主处理。Core保留原始消息和制品权威，复制可使用同一文字投影；这不是持久历史迁移或可执行组件协议。审批和Ask User共享展示外壳，合法动作、草稿、提交锁与UNKNOWN核对仍归原请求控制器。

桌面适配器的项目连接所有者管理退避、连接身份和快照重订；先连接兼容的运行中服务，仅对满足上述正向证明与代际约束的 Core 崩溃请求受控恢复，不重放未知提交。桌面单实例在接入业务前核对包内程序、工作台和界面构建身份；构建变化时持久化交接记录，通过 Host 的取消停止回执确认全部项目与旧 Host 退出，再启动包内后台并恢复权威快照。交接中断后核查原请求，健康连接完成后才清除记录；不重放被中断或结果未知的提交。升级允许短暂终止运行中任务，不要求用户单独更新内部组件。Desktop 生命周期 owner 在副作用前持久化绑定目标代际的意图，逐项目通过 Host 回执结算；Main 只保存引用与连接投影并核验原 Desktop 退出。受理未确认只核查原请求，已完成目标不重做；Core 的配置与权限重启边界继续生效。Workbench 共享桌面能力契约，Main 和服务入口校验各自允许的能力并保留结构化错误；Core 仍拥有配置和执行的最终校验。原生预览归 Electron Main，按项目/Thread 释放并有界缓存页面；界面从 Main 的权威快照投影每页一个顶层标签，与文件和终端共用标签栏；页面列表订阅归当前项目/Thread 的窗口投影，标签使用 `pageId` 定位，不建立另一套 Browser 生命周期或执行权限。具体恢复、类型覆盖及页面状态丢失边界见 GUI 指南的生命周期章节。

新建会话的跨重启受理证据由 Core 的既有 submissions 日志拥有：Core 在创建副作用前持久受理，发送参数绑定日志覆盖标识和 Engine 启动代际。只有原代际退役、连续日志中无受理且无 Thread 创建回执时，Core 才能给出明确未受理；Desktop 先保存该结果再移除 pending，Renderer 保留草稿。旧记录、日志覆盖缺失和已受理但未结算的记录继续 UNKNOWN，不自动重发。保留、迁移与崩溃窗口见[提交与恢复契约](../api/desktop.md#submissions)。

Desktop 后台在同一进程内按职责装配三个模块：`project-connections.cjs` 管理连接身份、只读等待器、退避与受约束重连；`history-observation.cjs` 管理历史观察、分页、显示窗口和读取恢复，不获得写命令入口；`submission-recovery.cjs` 串行写入 pending/outcomes 并核对原请求收据，空收据和断线继续保持 UNKNOWN，不重发修改。`CoreBackend` 保留项目登记、部署、业务命令编排和既有调用入口，只注入显式依赖；模块共用原项目对象，不复制业务状态。历史窗口归观察模块，连接与核对计时器受原连接身份约束；重试时序、持久文件和 Core/Runtime 所有权不变，不新增进程。 历史纯投影由 `history-projection.cjs` 负责，回执身份校验归 `receipt-contract.cjs`。供应商目录投影与网络探测分别归 `provider-model-catalog.cjs`、`provider-probe.cjs`；订阅公开缓存与审计序列化归 `subscription.cjs`。这些模块复用原状态与请求身份。

[Remote v2](remote-control.md) 的 Gateway 归现有桌面后台适配器，浏览器只持有受限投影；Core 与 Runtime 继续拥有执行和历史。Direct 与 Relay 共用 RemoteControl 拥有的 session acceptor、观察器和授权预算，传输适配器只提供字节/存活/背压。Direct 使用独立低权限入口，Relay 仅拥有连接路由与登记元数据；两者都不转发高权限本地接口。契约与实施状态见 [Remote API](../api/remote-control.md)，决策见 [Host 所有权](../adr/0008-remote-host-ownership.md)。

Relay Service 生命周期归 DesktopService 中的 `RelayService`，继续复用 `RemoteControl` 的身份、加密配置与设备授权。本机 Relay 通过 loopback 接受 Host，内网手机原生适配只传递受限 WebSocket 字节；外部服务继续验证 HTTPS/WSS。Linux SSH 部署由桌面管理，服务器以 systemd 运行同一 Relay 内核；证书与续期归服务端。公网入口、内网地址可达性和本机服务运行状态分别处理。

Remote 的 React Workbench 直接复用桌面 `Messages`、`ConversationComposer`、模型/权限菜单、`ComposerQueue` 与 `GoalCard`。浏览器控制器仍拥有配对、代际、草稿与 commandId 核对；项目/Session 来自授权 Core 概览，详情使用有界原子订阅。`session.control` 只接收模型/权限、目标与文本队列意图，Gateway 校验后经现有 journal 派发；不提供通用 Core RPC 或凭据访问。普通 Session 的排队提交使用 Core 原子归属/配置准入检查，工具执行与历史权威不迁入浏览器。

```text
core/                       配置、协议、Engine、server、MCP、插件 SDK
clients/                    CLI、TUI、本地 Web、GUI
runtime/                    协议、监督器、OS 后端、文件助手、SDK
schemas/                    固定上游与 AReaL 机器契约
examples/desktop-api/        直接 API、CLI 与发行验收
scripts/                    构建、检查、启动与 smoke
upstream/pins.json          上游来源与固定版本
tests/fixtures/             确定性工具、hooks、MCP
tests/e2e/docker/           Linux 受控执行镜像
tests/perf/                 lite/pro、runner、grader 与统计
tests/perf/suites/pro/cases/*/environment/  公开 Dockerfile、原始输入与运行库校验
docs/guides/               使用与配置
docs/api/                  接口契约
docs/design/               分层、机制及 diagrams/ 源文件与预览
docs/development/          开发、测试与依赖维护
docs/examples/             示例说明
docs/benchmarks/           运行方法与 reports/ 历史报告
```

接口细节见 [Core](../api/core.md)、[Runtime](../api/runtime.md) 与 [SDK](../api/typescript-sdk.md)。当前范围见[功能清单](../features.md)，验证入口见[测试](../development/testing.md)。

Core server 负责配置监听与模型装配，Engine 在提交时固定模型版本并保留队列快照；本地服务客户端负责安全重启与发现，Runtime 权限仍属于部署边界。见[配置指南](../guides/configuration.md)。

Core `permissions` 负责审批模式、规则优先级与精确请求记忆；Clients 展示并回答请求。Runtime 独立执行部署上限及 Scope 收窄，本地 full-access 由可信 launcher 选择。见[权限配置](../guides/configuration.md#permissions)。

[权限架构](permissions.md)定义聊天的请求审批、帮我审批和完全访问预设。Core 将审批方式与执行范围分别解析，在 Turn 受理时固定结果；额外能力只授予具体操作，并继续受部署、Profile 与父任务上限约束。旧聊天未选择预设时保留原契约。

外部评测平台通过公开契约消费原生 CLI 和标准发布包。输入适配、终态结果投影、产物收集和平台部署由消费平台维护；Core、Runtime、SDK 和独立发行包不依赖平台适配器，见 [CLI 契约](../api/claude-cli.md)。

模型目录的解析、校验、凭据状态诊断和受控文件写入归 `core/config`。`core/server` 在启动和显式热应用时装配 Engine 执行投影，并让文件监听与热应用共用版本状态；Engine 在生命周期准入门内提交配置，保留旧任务的 Provider、参数和凭据引用。Clients 使用公开配置命令，不复制 TOML 解析或凭据规则；桌面安全存储只在可信适配器中提供密钥，由经过认证的本机控制入口追加不可变凭据。Renderer 默认只接收脱敏状态；用户点击模型设置的眼睛时，经认证本机入口按供应商与配置版本临时读取该 AK。查看值不进入配置草稿、状态广播或持久化，隐藏、切换或离开页面即清除；远程控制不提供此能力。“无需认证”复用共享文件中不配置凭据引用的语义，不建立另一份供应商配置。GUI 默认与 CLI 共用用户配置文件；独立服务登记目录由 `core/local-service` 选择，不改变配置查找，运行数据仍按 GUI 部署隔离。普通模型保存通过 Core 版本回执确认，不重启 Core 或 Runtime；非模型部署更新保留安全重启边界。契约见[配置指南](../guides/configuration.md#gui-与-cli-共享模型目录)。

macOS 系统静态代理由 GUI 可信后台适配器读取，转换成标准代理环境后注入 Core；模型设置与订阅的 Node HTTP 请求使用同一快照。SOCKS 的固定上游 TCP 转接由此后台持有，持久监听端口用于后台恢复，不解释模型协议或保存请求内容。Core 和 Runtime 不依赖 Electron 或 GUI 的系统命令适配，运行中的服务保留启动环境；规则与限制见[代理配置](../guides/configuration.md#proxies)。

历史回取分页读取原始记录。Goal 计量同样把已结算请求滚入分段，保留累计用量与未结算预留。这些存储职责位于 Core，不改变 Runtime 的执行所有权。

`core/engine/src/delegation.rs` 是统一委派与执行投影门面，记录身份、所有权和后端引用；原 Thread/Turn 与 Workgroup 保留各自执行状态。共享作者租约（含继承权限分析者的延迟写租约）、隔离快照和交付由 Core 协调，Runtime 不选择策略。`workgroup/delivery.rs` 组合候选、调用可信验收并持久化逐项交付回执，`runtime/fs-helper/src/delivery.rs` 实现受控分块提交与条件删除。Clients 只显示统一子任务与交付投影，高级历史入口保持兼容。接口见 [统一委派](../api/core.md#agent-tools)。

平台公开输入物化与清单属于外部消费端；只读目录身份、文件操作拒绝及 OS 挂载保护属于 Runtime。Runtime 文件助手在受权读取和进程预算内生成有界派生图与动画视图，Core 登记返回的媒体并由模型适配器计量最终请求字节；外部消费端不维护 Core 的模型循环。契约见[工具](../guides/tools.md)、[Runtime](../api/runtime.md)和[评测](../benchmarks/README.md)。

工作区分别持有持久配置，不自动迁移 Electron 共享配置。排空活动后，clearCache 保留登录状态，clearAll 删除本工作区站点数据。Host 校验配置代次并拒绝过期写入。本机开发者工具要求管理权限和人工独占，开启时暂停 Agent 操作、画面和截图。交还控制会关闭开发者工具，恢复前必须重新核验目标。

`core/engine/src/observations.rs` 在显式启用实验策略时，于模型历史投影层实施旧工具观察的软预算，原文由 Store 保留，不改变 Runtime 操作。配置与兼容性见[配置指南](../guides/configuration.md)。

Core 可通过默认关闭的实验配置，在请求投影与检查点证据中有界保留完整文件参考；执行等待仍由 Runtime 管理。参考回取、非交互 stdin 和连续失败上限见[配置指南](../guides/configuration.md#参考保留与有界工具恢复)。

`core/plugins` 持有不可变插件包与当前项目组件选择；稳定 Skill/MCP 关闭身份跨安装更新保留。Engine 统一执行目录、保留 Skill 读取、onboarding 与 MCP 旧代调用检查，组件变更复用管理回执。Renderer 的插件详情、设置与 Composer 只消费投影；插件标签复用精确 Skill 引用和现有发送路径，旧版只读 Side 保留只读意图边界；可执行 Side 使用继承的普通会话权限。接口和重连语义见[桌面契约](../api/desktop.md#插件包管理)。

## 插件 Hooks 所有者

`core/plugins/{hooks,hook_sources}` 只解析原包和受控用户/项目来源、matcher、模板与摘要。`core/engine/src/plugin_hooks` 拥有独立定义信任、Session/Turn 布点、持久受理与结果投影；同步任务同时登记在 Session 与当前 Turn，后台任务由 Session 持有。Runtime 沿用路径授权、进程预算、有界任务组写入调度和确认清理，hook 不继承任务 provider 秘密。Main 仅转发管理与恢复收据，Renderer 审阅当前定义；安装和 MCP 信任不能替代 hook 信任。

MCP hook 绑定原工具 generation 与真实 Turn/compaction owner，取消旧 owner 不得移除新 owner。`core/mcp/active_timeout` 在同一逻辑请求的全部 MRTR rounds 中扣减活跃预算，broker 的人工等待守卫暂停该预算；取消/撤权不暂停。管理提交按业务键跨执行去重，日志发布短时串行并为每个在途响应预留空间，因此等待表单不挡住上传或撤销。Core 持有 epoch 绑定的 Session Task Scope；Runtime 校验 Hook 类型参与及有界组 FIFO，不扩大各进程授权。同任务 Hook/Ordinary 可重叠，ordinary/ordinary 与跨任务冲突仍独占；关闭先等待任务再关闭 anchor，UNKNOWN 不重放。普通只读子任务 command hooks 需要另行同意并绑定摘要，准入与实时检查使用同一条件，继承计划也须过滤。Runtime 确认受限隔离，只授予工作区/包读取和私有 scratch/本插件 data 写入，禁止网络和 provider 秘密继承；data 根固定身份，重定向拒绝。旧版只读 Side/研究任务/nativeTaskAgent/受限 Profile/只读根会话/MCP 继续排除，见 [P2 矩阵](../development/codex-plugins-p2-acceptance.md)。

用户评价在 Clients 层冻结公开历史并复用独立 Side；Core Server 仅适配既有轨迹接收端。边界见 [user feedback](../guides/user-feedback.md).

Cloud 的服务地址与 token 由 Host Vault 按来源保存为同一修订；桌面适配器只保留远端原生 Thread 身份及可重建投影。GUI、CLI 和 TUI 经 Host 使用同一 app-server 协议连接 Arena 或远程 Core。Arena 工作区生命周期不进入客户端，批任务 HTTP CLI 仅保留兼容入口；消息与执行事实仍归远端 Core/Runtime。本地 Project 不因此变成另一份权威历史，后端运行默认值不由客户端选择。见[Cloud 客户端](../guides/clients.md#cloud)。
`core/engine/src/workspace.rs` 在已确认的受管副作用结算边界管理共享作者租约；工具调用并发由 `tools/scheduling.rs` 按可信后端和顺序屏障控制。Runtime 仍拥有进程与清理事实，Core 不通过 shell 文本推断只读或资源已释放。



程序化工具位于 `core/engine/src/tools/program`，`tools/edit_files` 提供直接批量编辑入口，两者通过 `tools/composition` 复用原生子调用的准入、预算和结算：无宿主 I/O 的解释器仅产生调用请求，Core 沿既有入口持有权限、预算、历史和结算，Runtime 继续持有原生效果与进程生命周期；不增加 Clients 到 Runtime 的旁路。契约见[程序化工具调用](../guides/programmatic-tools.md)。

原生 schema 发现复用 Core registry 投影及 Turn 内展示状态。环境发现通过有界只读 Runtime helper 完成；来源观察、重复投影、验证绑定和上下文预算审计归 Core；临时路径别名及清理归 Runtime。接口细节见[工具](../guides/tools.md)。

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
