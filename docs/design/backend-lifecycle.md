**中文** | [English](backend-lifecycle.en.md)

# 后台生命周期收敛

本文定义后台收敛的目标与验收边界；具体能力是否已经可用，以实现与行为验证为准。

## 所有权

Host 是客户端唯一入口，持有项目登记、唤醒与跨项目配置。Core 保留执行、Store 与业务回执权威，项目服务证明子进程退出与资源释放。客户端只保存投影与未发送输入。升级协调器负责整套后台的短暂停机交接，不允许业务页面各自替换后台。

原生父连接协商 `surfaceV2` 后，NSH 模式 A 从客户端进程持有的只读回环快照加载。关闭最后一个视图或父连接断开即停止提供资源，重连后新文档绑定新连接的 Host 端口。普通 Web 仍使用 Host 内快照，Electron 沿用包内协议。详见[模式 A](../api/host.md#模式-a-独立管理页)。

## 四项交付

1. Electron 先核对系统服务归属，认证并附着兼容的现有 Host。仅确认缺席后才启动独立 Host。普通关窗保留应用，退出只清理本端连接和资源。其他客户端、运行中的对话、定时任务与 Remote 可继续使用原代。
2. 导航、停止项目历史与脱敏模型目录不等待执行环境初始化。运行会话仍从 Core 读取；持久化阅读不声明实时执行状态。发起写入前关闭原持久化读取租约，再按既有授权唤醒目标项目。
3. 空闲连续十五分钟后允许项目休眠。Core 原子确认空闲，Host 使用原项目代际及停止回执结算；休眠不改变用户的调度启停意图。未来定时任务只保留 Host，按 published 的下一次触发时间提前唤醒 Core；到期准入与去重仍由 Core 完成。独立 Host 可在最后一个客户端释放且无后台需求时回收。即使零连接，启用的 Remote、本地 Relay、受管服务、远期计划或任何未知需求都会阻止回收。扫描后在停止准入门内复核，变更则放弃，本次不启动接替进程。
4. 按方法、消费者、持久职责逐项迁移工作台到现有 Host/Core owner，同一职责的调用方切换后删除旧实现。原生能力留在 Main。剩余领域仍被使用时不能宣称工作台已退役。

## 持久状态与不变量速查

修改 `clients/gui/packages/client/src/node/host-client.ts`、`clients/gui/app/src/core/service-client.cjs` 或 `core/host/src/service_run.rs` 前，先核对下表所有权、锁顺序与跨语言锚点：

| 持久文件 | 写所有者 | 作用与核心不变量 |
| --- | --- | --- |
| `host/stop.json` | Host `server.rs` | Host 级停止回执指针。恢复按原请求 ID 查询持久回执并核对 Host 与代际。 |
| `host/service-run.json` | Host `service_run.rs` | 运行态与干净退出证明；`lastCleanExitHostId` 与 `lastCleanExitGeneration` 必须绑定到同一代际，不能用更早一代的 `clean` 证明当前代退出。 |

- **跨语言对齐锚点**：
  - 私有文件读取：`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`、普通文件 + 属主 + `0600` 权限、256 KiB 上限（Rust [storage.rs](../../core/local-service/src/storage.rs) ↔ JS `privateJson`）。
  - 拒绝回执结算：`state === "blocked"` 且空项目列表时须具备 `hostBlocked === true` 或 `preparationInterrupted === true`（Rust `areal_host::settled_refusal` ↔ JS `isSettledRefusal`）。
  - 共享契约向量：[host-lifecycle-contract-vectors.json](../../schemas/host-lifecycle-contract-vectors.json) 由 Rust `core/host/tests/lifecycle_contract_vectors.rs` 与 GUI `clients/gui/scripts/desktop-owner.test.cjs` 共同校验。

独立 Host 取得 `host.lock` 后，仅当同一 Host 旧代的停止指针与原操作回执一致时，才解除全局停止意图。原操作缺失或损坏时保留指针，继续阻止激活与新停止。解除后根据派发记录和匹配的服务回执结算原目标，不重放停止。未确认的项目仍受保护，直到取得结算证据，或确认同一 Host 管理的原服务已停止或换代。同代停止仍阻止新激活。

显式停机或重启先确认目标，再复核规范 home、`hostId` 和 `generation`。派发前把目标、`requestId`、策略和进程实例写入配置目录的 `host-intents.json`。重开只按原编号查询在线或离线回执。项目和 Relay 均结算后，仍须核对同代干净退出及锁释放。受控 `exec` 可保留 PID，此时还须认证新代并核对版本与摘要。缺证据保持 UNKNOWN。Main 取得准备成功回执后才登记 apply 编号，核实退出或已结算拒绝后立即清除待办。Host 在放锁前将干净退出证明写入原停止操作的私有证据。后继退出覆盖最近一代记录后，回执保留期内仍能按原请求、Host 和代际复核。

仅完成准备或派发停机前已拒绝的更新不会预留停止权，下次启动清理指针。受控启动中断后，须复核原停机及其干净退出证明、匹配同一暂存目标并取得命名锁，才能结算原 apply。

安装分别核对本端收尾 `clientQuitPrepared`、包占用 `packageUsersReleased` 和停机结果 `hostStopped`。仅当外部暂存包的清单、签名、摘要、运行路径和延迟加载资源通过核查且旧包无其他占用时，允许后台带工作继续运行。包内运行体需先安全停止，未知路径或其他配置占用则延期。原生交接超时后不重试安装。macOS 进程名无法确定来源时，Main 通过包内 CLI 查询内核可执行路径。已删除的程序还须核实对应的文本映射。

## 显式停机受阻

NSH 通过可选的 `stopDiagnosticsV1` 区分活跃工作、历史启动、清理证明缺失、全局停止未定和旧端未知。手动重试使用 `ifIdle`。确认原停止回执、原进程退出和租约释放后才连接新代，随后恢复订阅，禁止重发输入。

桌面通过 `stopBlockersV1` 获取停止拒绝中的原操作身份。高级诊断保留本次停止和阻塞操作的两个编号，关闭设置或通知不会清除阻塞项。查看状态时，Main 用 `blockerRequestId` 查询 `host.operation`，按项目、方法和原代际验证结果。缺失或不匹配的回执不能证明操作已结束。诊断不重新派发操作，也不把原操作的结算当作退出成功。

自动恢复跳过隐藏或工作目录不可用的项目。手动选择和前进后退仍可打开持久化历史。手动停止的项目保留显式重新连接入口。

## 验收

升级覆盖中断恢复、响应丢失、后继构建变化及锁释放；读取覆盖后台未就绪与停止项目；休眠覆盖忙碌、未知、定时任务、代际变化及再次唤醒。业务路径同时核对权威回执与客户端结果。所有进程测试使用隔离目录，不接管真实安装数据。
