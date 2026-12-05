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

macOS 打包态由 Electron 调用 `areal host handoff publish-snapshot`，将完整签名 `.app` 发布到 Host home 的 `runtime/bundles/`。发布使用同卷临时目录，复核副本签名及 Core、Relay、网页清单后原子改名。Host、Core、Runtime 和凭据助手使用快照内的物理路径。Electron 继续监控原安装位置。

支持 `idleHandoffV1` 的 Host 接受 `host.handoffWait`，将目标和发布顺序写入 `host/desktop-upgrade.json` 的 `waitingForIdle` 阶段。派发前可登记较新的快照。派发时冻结目标和独立的 `stopRequestId`。只有带正证据的空闲拒绝才能再次等待，部分停止和未知准入只核对原请求。Host 自行在旧代退出证明落盘后执行目标，后继代在调度及已启用的远程入口就绪后结算。旧 Host 仍由 GUI 每 30 秒核查活动。

## 版本切换的用户入口

旧代可用且任务忙碌时，任务继续运行，工作台静默等待。设置 → 常规 → 应用更新提供“立即切换”。只有桌面投影为 `pending`、`kind: busy` 且 `hostManaged: true`，表明 Host 已持久接管交接，才提示任务完成后自动切换。旧代提供任务完成后手动切换的入口。主动切换遇到活跃任务时，原生确认列出原实例所有项目（含终端任务）的影响范围，默认“继续运行”。

高级诊断展示 Host 代际、可用的目标构建摘要与原操作状态。持续断连和切换失败提供恢复入口，未决交接引导核对原操作。离线恢复绑定原 `requestId`，记录变化后需重新确认。

## 持久状态与不变量速查

修改 `clients/gui/packages/client/src/node/desktop-upgrade.ts`、`clients/gui/app/src/core/service-client.cjs`、`clients/gui/app/src/core/service-control.cjs` 或 `core/host/src/service_run.rs` 前，先核对下表所有权、锁顺序与跨语言锚点：

| 持久文件 | 写所有者 | 作用与核心不变量 |
| --- | --- | --- |
| `host/desktop-upgrade.json` | Rust 交接协调器（短锁内更新） | 升级交接原操作身份（`requestId`/`hostId`/`generation`/`phase`）；禁止在无锁状态下“先读后删”，清理须在 `desktop-upgrade.lock -> host.lock` 排他锁内重读核对三元组后删除。 |
| `host/stop.json` | Host `server.rs` | Host 级停止回执权威；桌面预检仅允许有界非阻塞读取本地 `stop.json`（禁止请求可能超过 `core/host/src/wire.rs` 1 MiB 帧上限的全量 `host.status`）。`{}`/`null` 或缺 `hostId`/`generation`/`state` 一律拒写新交接。 |
| `host/service-run.json` | Host `service_run.rs` | 运行态与干净退出证明；`lastCleanExitHostId` 与 `lastCleanExitGeneration` 必须绑定到同一代际，不能用更早一代的 `clean` 证明当前代退出。 |
| `host/desktop-build.json` | 桌面 `desktop-upgrade.ts` | 当前认证 Host 构建指纹与 `settledHandoff` 证明；`generation` 与 `identity` 必须为非空字符串，损坏 JSON 或 `{}` 必须抛错并保留原文件。 |
| `profile/service-control.json` | Electron Main `service-control.cjs` | v4 记录保留主动停止意图、升级引用及桌面发起 `stopHost` 或 `stopDesktop` 时的原请求。早期格式、重复操作 ID 和损坏文件阻止启动并保留原字节。启动拦截与恢复投影必须共用 `classifyRecoveryState()` 单一优先级，确认动作必须绑定原 `recovery.requestId`。 |

- **跨语言对齐锚点**：
  - 私有文件读取：`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`、普通文件 + 属主 + `0600` 权限、256 KiB 上限（Rust [storage.rs](../../core/local-service/src/storage.rs) ↔ JS `readPrivateJson`）。
  - 拒绝回执结算：`state === "blocked"` 且空项目列表时须具备 `hostBlocked === true` 或 `preparationInterrupted === true`（Rust `areal_host::settled_refusal` ↔ JS `isSettledRefusal`）。
  - 共享契约向量：[host-lifecycle-contract-vectors.json](../../schemas/host-lifecycle-contract-vectors.json) 由 Rust `core/host/tests/lifecycle_contract_vectors.rs` 与 GUI `clients/gui/scripts/desktop-upgrade.test.cjs` 共同校验。

## 验收

升级覆盖中断恢复、响应丢失、后继构建变化及锁释放；读取覆盖后台未就绪与停止项目；休眠覆盖忙碌、未知、定时任务、代际变化及再次唤醒。业务路径同时核对权威回执与客户端结果。所有进程测试使用隔离目录，不接管真实安装数据。
