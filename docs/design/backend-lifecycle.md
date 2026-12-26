**中文** | [English](backend-lifecycle.en.md)

# 后台生命周期收敛

本文定义后台收敛的目标与验收边界；具体能力是否已经可用，以实现与行为验证为准。

## 所有权

Host 是客户端唯一入口，持有项目登记、唤醒与跨项目配置。Core 保留执行、Store 与业务回执权威，项目服务证明子进程退出与资源释放。客户端只保存投影与未发送输入。升级协调器负责整套后台的短暂停机交接，不允许业务页面各自替换后台。

原生父连接协商 `surfaceV2` 后，NSH 模式 A 从客户端进程持有的只读回环快照加载。关闭最后一个视图或父连接断开即停止提供资源，重连后新文档绑定新连接的 Host 端口。普通 Web 仍使用 Host 内快照，Electron 沿用包内协议。详见[模式 A](../api/host.md#模式-a-独立管理页)。

一次性封存空间时，对已认证的 Host 请求 `ifIdle` 停机，核对原回执、同代干净退出和项目清理证明。复制和校验期间在原路径持有 Host 与项目命名锁。将 `~/Library/Application Support/AReaL Harness Spaces`（Linux 为 `~/.local/share/areal-spaces`）和 `~/.areal/spaces` 备份到 `~/.areal/spaces-backup-*`，用私有编号文件保存内容。按清单核对原件和备份后，将旧 Host 锁设为只读（0400），禁止向旧 Host 发布目录写入（0500），再把 `active.json` 原子改名归档。锁忙、托管服务或证据缺失均阻断切换。

仅对旧空间，若同代 `host.json` 和活动的 `service-run.json` 指向已退出的 PID，`stop.json` 仍为 `admissionUnknown` 且原操作文件缺失，切换可在独占原锁后核验套接字、项目清理和更新状态。清单的 `abandonedHosts` 记录离线判定。归档核验后将旧描述改名为 `abandoned-host.json`，保留原始回执和未知状态。

默认目录通常须有干净退出证明。若旧版独立 Host 拒绝了 `ifIdle` 停机后异常退出，只有原拒绝回执指向已被后继服务取代的历史派发，才可离线切换。须核对同代描述、活动记录、PID 已退出、套接字、独占锁、更新和调度状态，并逐条核验所有未结算操作。生命周期引用只能为空或精确指向这次拒绝。备份后再次核验，清单在 `abandonedHosts[].dispatches` 记录派发和后继代际。切换保留默认目录的描述与原回执，不启动调度器，也不补写干净退出。

只有明确拒绝连接的 Unix 套接字才列入 `skippedDeadSockets`。清单的 `excludedCaches` 列出旧空间按摘要暂存的应用包和浏览器分区中可清除的缓存目录及字节数。仅在已排除的应用包内，逐段解析和最终目标都留在包内的相对符号链接按链接自身长度计数。归档数据中禁止符号链接。浏览器持久资料、运行包选择记录、未知目录和长路径空间中的文件仍逐个备份和校验。

## 跨代停机与离线修复

启动方持有过渡期的 `start.lock`，在派发前取得并核对 `service.lock`，将同一打开文件描述符传给项目服务和 Runtime。用户工具不继承该描述符。作者登记的 `claim.lock` 使用稳定文件上的独占锁，进程被杀后文件仍在，后续调用核对同一 inode 后再判断目录重叠和作者身份。

协商 `lifecycleV2` 后，`livePhase` 与 `observationGeneration` 表示当前观察，`operationOutcome` 表示原操作结论，`blocksLifecycle` 只适用于 `blockScope` 指定的范围。旧 Remote 引用只阻止冲突的 Remote 变更。停机前逐目标持久化原项目、服务、代际、子请求编号、策略、派发阶段和已核实回执，分别保留准备和 Relay 证据。恢复只查原元组，不能重放。未决的历史结果仍为 `unknown_historical`。

新停机持有并核对当前清单内的项目启动锁、服务锁、Store 锁和 Relay 写锁，同时排除活动凭据助手。已有连续启动排他证明时，旧代缺少清理文件或检出目录不再单独阻止新停机。缺失检出目录的项目列入 `workspaceUnavailable` 并暂停自动唤醒。旧启动方已获准派发且无法证明连续排他时保留原退役核查。当前代未决派发仍阻断停机。

`host/inventory-manifest.json` 记录根目录、锁文件设备号和 inode、登记摘要及托管停机状态。发布时保留新旧版本和更严格的停机限制，核对独立的代际摘要。清单缺失、回退、身份变化或无法确认完整性时返回 `inventoryUnverifiable`，需要恢复可信目录和原锁，不能靠重建空锁放行。

- `areal host status --offline [--request-id UUID]` 在不启动 Host 或打开 SQLite 连接的情况下读取原回执、锁和各域摘要。
- `areal host repair --scope db|browser-grants|endpoint --expect SHA256 --confirm` 须独占原锁并重新核验摘要。修复会保存原件，数据库重置还保留 WAL、SHM 和回滚日志，暂停旧项目的自动调度。请先核查命令返回的备份目录，再决定如何恢复任务。

## 四项交付

1. Electron 先核对系统服务归属，认证并附着兼容的现有 Host。仅确认缺席后才启动独立 Host。普通关窗保留应用，退出只清理本端连接和资源。其他客户端、运行中的对话、定时任务与 Remote 可继续使用原代。
2. 导航、停止项目历史与脱敏模型目录不等待执行环境初始化。运行会话仍从 Core 读取；持久化阅读不声明实时执行状态。发起写入前关闭原持久化读取租约，再按既有授权唤醒目标项目。
3. 空闲连续十五分钟后允许项目休眠。Core 原子确认空闲，Host 使用原项目代际及停止回执结算；休眠不改变用户的调度启停意图。未来定时任务只保留 Host，按 published 的下一次触发时间提前唤醒 Core；到期准入与去重仍由 Core 完成。独立 Host 可在最后一个客户端释放且无后台需求时回收。即使零连接，启用的 Remote、本地 Relay、受管服务、远期计划或任何未知需求都会阻止回收。扫描后在停止准入门内复核，变更则放弃，本次不启动接替进程。
4. 按方法、消费者、持久职责逐项迁移工作台到现有 Host/Core owner，同一职责的调用方切换后删除旧实现。原生能力留在 Main。剩余领域仍被使用时不能宣称工作台已退役。

## 持久状态与不变量速查

修改 `clients/gui/packages/client/src/node/host-client.ts`、`clients/gui/app/src/core/service-client.cjs` 或 `core/host/src/service_run.rs` 前，先核对下表所有权、锁顺序与跨语言锚点：

| 持久文件 | 写所有者 | 作用与核心不变量 |
| --- | --- | --- |
| `host/lifecycle.json`、`host/lifecycle/<requestId>.json` | Rust `core/host/src/lifecycle` | 独立的 `lifecycle.lock` 串行保护待办和已核查的请求引用，回执、SQLite 与 Vault 仍归 Host 所有。 |
| `host/stop.json` | Host `server.rs` | Host 级停止回执指针。恢复按原请求 ID 查询持久回执并核对 Host 与代际。 |
| `host/service-run.json` | Host `service_run.rs` | `lastCleanExitHostId` 与 `lastCleanExitGeneration` 必须绑定到同一代际，更早一代的 `clean` 无法证明当前代退出。仅显式非托管启动可恢复损坏记录。Host 持有 `host.lock`，确认未安装系统服务且无未决停机或换代后，备份原始字节并记录 `exitProof:"unknown"`。 |

- **跨语言对齐锚点**：
  - 私有文件读取：`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`、普通文件 + 属主 + `0600` 权限、256 KiB 上限（Rust [storage.rs](../../core/local-service/src/storage.rs) ↔ JS `privateJson`）。
  - 拒绝回执结算：`state === "blocked"` 且空项目列表时须具备 `hostBlocked === true` 或 `preparationInterrupted === true`（Rust `areal_host::settled_refusal`）。
  - 共享契约向量：[host-lifecycle-contract-vectors.json](../../schemas/host-lifecycle-contract-vectors.json) 由 Rust `core/host/tests/lifecycle_contract_vectors.rs` 与 GUI `clients/gui/scripts/desktop-owner.test.cjs` 共同校验。

独立 Host 取得 `host.lock` 后，仅当同一 Host 旧代的停止指针与原操作回执一致时，才解除全局停止意图。原操作缺失或损坏时保留指针，继续阻止激活与新停止。解除后根据派发记录和匹配的服务回执结算原目标，不重放停止。未确认的项目仍受保护，直到取得结算证据，或确认同一 Host 管理的原服务已停止或换代。同代停止仍阻止新激活。

来源登记结束后，Main 只为 `desktop.core.subscribe` 保留一条已认证的 Unix 连接，接收 `host.notice` 和 `host.networkSettings`。订阅断开即撤销附件，并关闭其在途 RPC。每次原生请求都新建短连接，核对原 Host 身份与代际，携带原附件 ID，完成后关闭。丢失响应不自动重发。Renderer 通过自己的 Host WebSocket 读取工作台状态。

Host 在内部处理 `browser_v1` 和 `areal/browser/prepare`，不支持的工具立即失败。v1 仍接受有效附件上的迟到 `desktop.core.callback`，返回 `received: false`。旧客户端显式申请的 Core 租约随原附件断开而撤销。

Main 只在启动、连接断开和明确的生命周期操作时异步调用以下命令，不轮询 CLI。应用换包后，新 CLI 根据现有 Host 的 v1 `hello` 版本和能力协商，沿用上一版的 `host.stopState`、`host.updateStatus`、`host.release`、`host.stop` 和 `host.operation` 等控制方法。

- `areal host ensure-running --json` 校验运行包和附着状态，仅在确认缺席后启动独立 Host，返回获准连接的目标身份。
- `areal host status --json [--request-id UUID]` 返回身份、活动、准入状态以及可核实的原操作或阻塞项。
- `areal host settle --json --intent quit-interface|stop-host|prepare-install [--strategy if-idle|cancel] [--request-id UUID] [--timeout-ms N]` 默认按空闲准入。退出只解绑本端，可登记空闲回收。安装在停止包内运行体前核查活动工作。经验证的外部运行包在两次包占用核查通过后可以继续工作。仅用户明确确认的停机或重启可请求取消。

`prepare-install` 的 `--check-only` 在桌面四秒探测时限内核对认证代际、可用的活动和停止状态及暂存元数据。没有 socket 但 `host.lock` 忙时阻止安装。旧 Host 缺少 `activity` 时，状态返回 `null`，停止包内 Host 仍须通过服务端 `ifIdle` 准入。安装交接时另加 `--verify-runtime`，在两次包占用检查前核验暂存文件、签名和可执行文件。两种探测均不归档待办。无请求编号的 `host status` 先认证在线 Host，再在内存中读取旧意图，不取生命周期写锁。历史证据无法核实时，`warnings[].source` 标明异常来源。已认证的 `live:true` 可以与 `outcome:"UNKNOWN"`、`settled:false` 同时出现。指定请求编号或检查安装时仍须核对原意图，导入后在联系 Host 前释放 `lifecycle.lock`。

用户确认后，Rust 复核规范 home、`hostId` 和 `generation`。派发停机或重启前，先把原请求编号、目标、意图、策略和进程实例持久化到 `host/lifecycle.json`。重启还会把准备与应用编号绑定到目标版本和摘要。派发前先持久化 `apply` 阶段。若仍处于 `prepare` 且无应用回执，匹配的准备回执为已准备或已阻止时，按拒绝结算。缺少准备回执时，须确认原代可附着、已认证后继代或已取得离线独占锁，才可按拒绝结算。变更意图或策略须使用新的请求编号。CLI 一次性导入旧配置目录的 `host-intents.json`，仅在引用持久化后删除旧文件。桌面不再写入该文件。

恢复只查询原请求回执。在线时由 Host 通过认证控制连接提供。离线读取须独占命名锁 `host.lock`，且只访问 Host 操作文件。缺少证据、断连或超时保持 `UNKNOWN`，不重放写入。项目和 Relay 均结算后，仍须核实原代干净退出及锁释放。受控 `exec` 可保留 PID，此时还须认证新代并核对版本与摘要。Host 在放锁前将干净退出证明写入原停止操作，后继换代不会覆盖这份证据。

仅完成准备或派发停机前已拒绝的更新不会预留停止权，下次启动清理指针。受控启动中断后，须复核原停机及其干净退出证明、匹配同一暂存目标并取得命名锁，才能结算原 apply。

安装分别核对本端收尾 `clientQuitPrepared`、包占用 `packageUsersReleased` 和停机结果 `hostStopped`。仅当外部暂存包的清单、签名、摘要、运行路径和延迟加载资源通过核查且旧包无其他占用时，允许后台带工作继续运行。包内运行体需先安全停止，未知路径或其他配置占用则延期。原生交接超时后不重试安装。macOS 进程名无法确定来源时，Main 通过包内 CLI 查询内核可执行路径。已删除的程序还须核实对应的文本映射。

二进制校验失败时，Main 在附着前进入修复模式，先应用本地网络策略再开放更新。重试会启动新进程。修复模式或只读探测确认通信不可达时，安装只解绑本端，不宣称后台已停机。原生准备之前和交接之前仍要各检查一次包占用。CLI 不可用时由 macOS 通过同一内核接口查询可执行路径。归属不明仍阻止安装。

普通退出和显式停机的草稿确认、窗口结算和后台清理共用四秒预算。原生确认和设置页未保存修改弹窗等待选择时暂停计时。点击保存后继续计时，页面无响应时仍可通过原生确认退出。选择等待后为原请求重新计时。强制退出只解绑桌面，可能丢失未保存的修改。

## 显式停机受阻

NSH 通过可选的 `stopDiagnosticsV1` 区分活跃工作、历史启动、清理证明缺失、全局停止未定和旧端未知。手动重试使用 `ifIdle`。确认原停止回执、原进程退出和租约释放后才连接新代，随后恢复订阅，禁止重发输入。

桌面通过 `stopBlockersV1` 获取停止拒绝中的原操作身份。高级诊断保留本次停止和阻塞操作的两个编号，关闭设置或通知不会清除阻塞项。查看状态时，Rust 用 `blockerRequestId` 查询 `host.operation`，按项目、方法和原代际验证结果。缺失或不匹配的回执不能证明操作已结束。诊断不重新派发操作，也不把原操作的结算当作退出成功。

自动恢复跳过隐藏或工作目录不可用的项目。手动选择和前进后退仍可打开持久化历史。手动停止的项目保留显式重新连接入口。

## 验收

升级覆盖中断恢复、响应丢失、后继构建变化及锁释放；读取覆盖后台未就绪与停止项目；休眠覆盖忙碌、未知、定时任务、代际变化及再次唤醒。业务路径同时核对权威回执与客户端结果。所有进程测试使用隔离目录，不接管真实安装数据。
