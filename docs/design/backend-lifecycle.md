**中文** | [English](backend-lifecycle.en.md)

# 后台生命周期收敛

本文定义后台收敛的目标与验收边界；具体能力是否已经可用，以实现与行为验证为准。

## 所有权

Host 是客户端唯一入口，持有项目登记、唤醒与跨项目配置。Core 保留执行、Store 与业务回执权威，项目服务证明子进程退出与资源释放。客户端只保存投影与未发送输入。升级协调器负责整套后台的短暂停机交接，不允许业务页面各自替换后台。

## 四项交付

1. 升级交接持久保存原操作身份，确认旧后台释放后启动目标构建，健康检查完成后清除交接记录。应用构建摘要在打包时生成；源码开发继续核对实际输入。UNKNOWN 只核查原请求。
2. 导航、停止项目历史与脱敏模型目录不等待执行环境初始化。运行会话仍从 Core 读取；持久化阅读不声明实时执行状态。发起写入前关闭原持久化读取租约，再按既有授权唤醒目标项目。
3. 空闲连续十五分钟后允许项目休眠。Core 原子确认空闲，Host 使用原项目代际及停止回执结算；休眠不改变用户的调度启停意图。未来定时任务只保留 Host，按 published 的下一次触发时间提前唤醒 Core；到期准入与去重仍由 Core 完成。退出需求登记后，无其他客户端或在途写入时立即回收空闲项目。其他客户端、桌面资源与在途操作不得被 GUI 退出误停。没有后台需求时允许 Host 退出；明确停止与自动休眠是不同意图。
4. 按方法、消费者、持久职责逐项迁移工作台到现有 Host/Core owner，同一职责的调用方切换后删除旧实现。原生能力留在 Main。剩余领域仍被使用时不能宣称工作台已退役。

GUI 因 `busy` 延后升级期间，每 30 秒核查一次全 Host 活动。所有项目确认空闲后，GUI 以原 Host 身份和代际发起 `ifIdle` 交接。再次忙碌时继续等待，交接未决或失败时转为人工核查。

## 持久状态与不变量速查

修改 `clients/gui/packages/client/node/desktop-upgrade.cjs`、`clients/gui/app/src/core/service-client.cjs`、`clients/gui/app/src/core/service-control.cjs` 或 `core/host/src/service_run.rs` 前，先核对下表所有权、锁顺序与跨语言锚点：

| 持久文件 | 写所有者 | 作用与核心不变量 |
| --- | --- | --- |
| `host/desktop-upgrade.json` | 桌面 `desktop-upgrade.cjs`（写），Host `clear-offline-handoff`（持锁删） | 升级交接原操作身份（`requestId`/`hostId`/`generation`/`phase`）；禁止在无锁状态下“先读后删”，清理须在 `desktop-upgrade.lock -> host.lock` 排他锁内重读核对三元组后删除。 |
| `host/stop.json` | Host `server.rs` | Host 级停止回执权威；桌面预检仅允许有界非阻塞读取本地 `stop.json`（禁止请求可能超过 `core/host/src/wire.rs` 1 MiB 帧上限的全量 `host.status`）。`{}`/`null` 或缺 `hostId`/`generation`/`state` 一律拒写新交接。 |
| `host/service-run.json` | Host `service_run.rs` | 运行态与干净退出证明；`lastCleanExitHostId` 与 `lastCleanExitGeneration` 必须绑定到同一代际，不能用更早一代的 `clean` 证明当前代退出。 |
| `host/desktop-build.json` | 桌面 `desktop-upgrade.cjs` | 当前认证 Host 构建指纹与 `settledHandoff` 证明；`generation` 与 `identity` 必须为非空字符串，损坏 JSON 或 `{}` 必须抛错并保留原文件。 |
| `profile/service-control.json` | Electron Main `service-control.cjs` | 桌面主动发起的 `stopHost` / `stopDesktop` 引用；启动拦截与恢复投影必须共用 `classifyRecoveryState()` 单一优先级，确认动作必须绑定原 `recovery.requestId`。 |

- **跨语言对齐锚点**：
  - 私有文件读取：`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`、普通文件 + 属主 + `0600` 权限、256 KiB 上限（Rust [storage.rs](../../core/local-service/src/storage.rs) ↔ JS `readPrivateJson`）。
  - 拒绝回执结算：`state === "blocked"` 且空项目列表时须具备 `hostBlocked === true` 或 `preparationInterrupted === true`（Rust `areal_host::settled_refusal` ↔ JS `isSettledRefusal`）。
  - 共享契约向量：[host-lifecycle-contract-vectors.json](../../schemas/host-lifecycle-contract-vectors.json) 由 Rust `core/host/tests/lifecycle_contract_vectors.rs` 与 GUI `clients/gui/scripts/desktop-upgrade.test.cjs` 共同校验。

## 验收

升级覆盖中断恢复、响应丢失、后继构建变化及锁释放；读取覆盖后台未就绪与停止项目；休眠覆盖忙碌、未知、定时任务、代际变化及再次唤醒。业务路径同时核对权威回执与客户端结果。所有进程测试使用隔离目录，不接管真实安装数据。
