# 桌面 CommonJS 退役与运行时契约盘点

基点 `f1132a505`。本表供 0.2.0 退役和随后的领域迁移使用。`shell-capabilities.ts` 记录桌面入口的理由，`desktop-contract/transport.ts` 记录各操作的读写语义，`schemas/areal-host-protocol-v1.json` 的 `x-current` 区分 local、remote 和 loopback。下文的“本机子调用”指 `desktop.core.call` 的 `call` 参数，客户端须持有原生连接的 attachment。

## Step 1 的退役前置条件

| 路径与现有所有者 | 0.2.0 切换条件与验收证据 |
| --- | --- |
| **全新安装也走导入**。`app/src/core/service-client.cjs` 创建 `GuiSourceSession`。`packages/client/node/gui-source.cjs` 的 `publish()` 创建并规范化三个目录，查询 `gui.source`。首次查空时，持单实例锁的 adapter 用 `gui.attachSource`、稳定 requestId 和 `gui.import` 发布，再查 sourceId。`core/host/src/server.rs::client_state` 把 attach 绑定到 socket/connection，import 检查 expectedGeneration、登记 published slots、导入 schedules 并唤醒。 | 先给 Host 提供持久、幂等的首次 source 登记及查回路径。`projects.register` 登记项目，现有 `gui.source` 查询记录，单独调用两者都无法完成首次发布。用空 profile 启动、接入工作台、添加项目、重启再查同一 sourceId；第二 profile 独立。另用已发布/仍 pending 的旧 profile 验证原 migrationId、原凭据与退休回执可查。延后凭据导入的 `sourcePublished` 不能当作所有槽均已完成。达到这两个条件再移除 import 依赖。 |
| **已迁移用户的本地 Relay 仍用原库**。`migration.rs::local_relay_home` 核对 source、规范路径和 `provider-credentials.json` 的 fence；旧身份声明有本地 Relay 而原库缺失会报错。`local_relay.rs::start_runners` 选择 `<coreHome>/relay-service/local` 或 `<hostHome>/host/local-relay/data`，持有 `writer.lock`。前者另起 `relay-legacy-guard.cjs`，用 `.service-user-data` 取得原 Electron singleton，核对 ready 中的 home、PID 及进程存活。 | 先停旧写者，在排他锁内完成已有库接管，持久记录原身份与目标目录。覆盖有历史的库、空安装、缺库、fence 改变、接管中断后再启动。用原设备/房间及已有数据验证接管；失锁停 Relay，清理 runner 完成后才释放 guard。接管完成标志能够跨重启阻止旧写者时，才可移除 guard、启动参数及其测试。 |
| **v4 是在用的控制文件**。`service-client.cjs::readControl` 调用 `service-control.cjs::importControl`。同一函数既校验 v4 的 home、stoppedByUser、hostUpdate、references，又将 v1/无版本、v2、v3 转成 v4；stopDesktop/updateDesktop 转为 originalRequest 并核对离线回执。 | 先抽出独立 v4 reader，保留私有文件有界读取、外来 home/损坏隔离、畸形引用拒绝、原代际、原请求、主动停止状态。用有效/损坏 v4、跨 home、离线 UNKNOWN 和重启验证。旧 v2/v3 转换还会拒绝重复 ID；v4 的 `readReferences` 当前只校验逐项形状。旧 reader 退出前，处理完旧控制文件及调度抑制依赖的原始证据。 |
| **Host 交接与迁移尾项**。`handoff.rs::offline_block` 特判 v1 `host/desktop-upgrade.json` 的孤立引用；`handoff/store.rs` 读取旧账本。`migration.rs::Alias::submission_file` 用旧项目别名定位提交文件。`cloud.rs::legacy_pending` 读取 `cloud.json`，旧密文阻止空 Vault 被新配置覆盖，Main 的 `cloud.import` 带原文摘要。 | 逐项迁移 v1 账本、旧别名的 pending/outcome、Cloud 凭据到相应所有者；核对原 stop ID、hostId、generation、文件摘要及 Vault revision。覆盖未受理、已完成、未知、锁定 Vault 和导入中断。只在原记录得到权威结算后删除旧格式例外，保留现行离线双锁、明确拒绝的核对和原回执读取。 |

### Step 1 实施结果

新 profile 经 `gui.registerSource` 发布。已迁移来源沿用原回执，待处理的凭据按原 `migrationId` 继续交接。Host 在 `writer.lock` 内冻结旧 Relay 写者，复制原数据库和 WAL，持久记录目标目录。Electron 读取 v4 控制文件时拒绝旧格式或重复请求 ID。离线缺少原停止回执时保留 UNKNOWN。Cloud 的零修订槽遇到未确认密文时阻止写入，保留原文件。手写生产 CommonJS 上限收紧为 103。

## Step 2–3 的桌面入口

**Step 2A 已迁出**。桌面 `chooseProjectDirectory` 返回系统选择的规范目录，桌面与网页共用 `chooseHostProject` 向 Host 登记。`bugReport`、`browserData`、`exportDiagnostics`、`revealProviderKey` 和 `pluginArchive` 已有具名 IPC，请求与回执由 `packages/workbench/client/shell-ipc.ts` 校验。该阶段过渡 bridge 余 `command`、`snapshot`。`pluginArchiveImport` 在 Main 消费选择票据后仍由后台提交原请求，保留按 `requestId` 核对的语义。

**Step 2B 已迁出**。通用命令表的 `mainCommands` 与 `desktopOperations` 已清空。`hostLifecycle` 负责本机显式启动、核对与确认恢复、停止和退出，安装与升级分别走 `hostInstallation`、`hostUpdate`。设置页经公开 `desktop.command(resources, status)` 读取当前来源的资源投影，离线从本机状态判断是否已停止。普通进程走 `manage.read/command`，原请求回执走 `desktop.command(manage, processSubmission)`。`terminalProcess` 持有原窗口终端操作，按 ID 操作时核对原 attachment。该阶段过渡 bridge 仍为 `command`、`snapshot`。

下表 R/M/T 为迁移基点的静态调用表达式数。取 Git 跟踪的 GUI JS/TS，排除 `generated/`、`vendor/`、`build/`、`dist/`；R 为 `renderer/src`，M 为 `app/src`，T 为 GUI 内 `.test`/`.spec` 及 `scripts/` 的测试与工具。按 TypeScript AST 计数：一次调用前两个实参中出现同名字符串或对象的字面量 `operation` 即计一次，含校验和测试调用。动态参数、分支比较和变量别名需沿表中分派点追踪，0 表示此口径未命中。bridge 三行另按实际 `.command()` 等成员调用计数，M 单列对应 `handleDesktopIpc` 注册。数字用于定位源码，不能推算运行频率。

`renderer/src/services.ts::executeCall` 依次校验请求、尝试 workbench 领域路由、尝试 writes 路由、再调用平台 command 并校验 envelope/领域结果。`desktop-ipc-handlers.ts` 是以下 Main 命令的分派点。文中 DC 指 `packages/workbench/client/desktop-contract/desktop-control.ts`。只读失败可重读；持久写必须先准入，核对原主体、目标、代际和操作 ID。已采用 `acceptedCommand` 或领域 accepted envelope 的路由还要验证 `commandId`、`method`、`admissionState=accepted`、`submissionUnknown=false` 和 receipt。保留领域 requestId、expectedRevision 等条件；丢回复时按原 ID 查询回执或权威状态，缺证据保持 UNKNOWN。

| 清单 / 操作 | R/M/T | 当前所有者 → 公开方法或缺口 | 解码与结算 |
| --- | --- | --- | --- |
| 已退役 bridge `snapshot`（Step 2E） | 0/1/62 | `areal-core:snapshot` 已移除，当时过渡 bridge 仅余 `command`。`desktop-services.ts::snapshot` 读取 `nativeState`、订阅 `onNativeState`，Main 仍在 `nativeState()` 内读取 `desktopSnapshot()`。原测试按所查字段迁到 Host `shell.subscribe`、`session.open/history` 或原生状态。 | `desktop-response.ts` 的 `readSnapshot` 和 Host 读模型；校验连接/快照代际。局部失败保留旧读视图。 |
| 已退役 bridge `command`（Step 2F） | 1/1/74 | Step 2C 后仅旧烟测经 preload `areal-core:command` → Main → serviceBackend；Step 2D–2F 将旧 `arealDesktop.command()` 探针迁到领域方法、真实 UI 动作或具名原生接口。 | `readCommandInvocation`、`readCommandResult`、`validateCommandResponse` 与下列领域 decoder。每个写操作切换时须验证同一权威回执。 |
| transitional bridge `chooseProject` | 1/1/21 | Main 选目录、realpath、再验 trusted、`addProject` 调本机 `worktree.project.add` 子调用；网页 `chooseHostProject` 已走 remote `worktree.project.add`。仅保留原生选目录，登记交给同一 Host。 | `readProject`、projectId 与原 epoch 校验；取消返回 null。登记响应丢失时先查原目录对应的项目，再刷新 shell。 |
| transitional Main `serviceStatus` | 1/1/9 | `serviceBackend.serviceStatus()` 走原生 resource 状态读取；local `backend.status`/`host.status` 提供相关读数。迁前对齐 canStop、starting、busy、providerUpdating 及项目范围。 | DC `serviceStatus`；只读，连接未就绪保留不可用状态。 |
| transitional Main `recoverResources` | 2/0/0 | `recoverBackend({allowOfflineHandoffClear:false})`；local `lifecycle.read`、`host.operation` 提供原操作证据；尚缺一对一公开恢复命令。 | DC `recoveryResult`；按原引用核对，离线未决不能隐式清除。 |
| transitional Main `connectService` | 3/0/3 | `createWorkbenchRoutes` 先调用桌面 `init()`，随后 `client.retry()` 并检查 ready；去掉对 Main 启动的依赖后走 Host 连接。 | DC 只接受 null 成功值；须以客户端真实 ready 结算。显式重连与已主动停止的语义分开。 |
| shell Main `serviceLifecycle` | 6/0/6 | Main quitCoordinator、serviceBackend；check/update/stop/recover 接 local `lifecycle.read`、`host.stop`/升级交接；quitInterface/stopAndQuit/forceQuit 含原生窗口决策。 | DC `lifecycleResult`/恢复结果按子操作校验。保留原 stop/update 回执与退出、清理证据。 |
| shell Main `hostInstallation` | 2/0/0 | 本机安装器的 status/install/uninstall；缺远端安装授权入口。 | DC 安装状态；从本机已安装程序和服务状态结算，卸载前核对停止。 |
| shell Main `hostUpdate` | 3/0/0 | 本机升级适配 → local `host.updateStatus`/`host.update`。 | DC `hostUpdateReceipt`；prepare/apply 绑定 requestId、targetVersion，重启恢复原引用。 |
| shell Main `stopService` | 2/0/8 | 原生停止确认 → requestStopService → Host 生命周期。 | DC `lifecycleResult` 或 canceled；要求目标代际停止、引用结算。 |
| shell Main `browserData` | 2/0/0 | Main preview、Electron 本地 partition 及浏览器数据导入；无等价公开 Host 方法。 | DC `browserImport` 等；status 可重读，导入或清理响应丢失后重新检查 partition，避免重复清理。 |
| shell Main `bugReport` | 1/0/8 | Main 本地草稿、截图、读/删/存、导出对话框；Host diagnostics 只提供诊断材料。 | `bug-report.cjs`；绑定报告 ID、诊断 token，导出取消/写入分开，存储结果可读回。 |
| shell Main `exportDiagnostics` | 1/0/2 | Main 收集后显示保存框；公开 `diagnostics.collect` 可复用，最终文件归本机。 | DC 校验 canceled/path；仅明确选定路径且写入完成才报导出成功。 |
| shell operation `providers.revealKey` | 1/0/1 | Main `ipc/provider-key.ts` 经本机身份调用 local `providers.revealKey`；普通 `providers.read/command` 不返回明文。 | `provider.cjs`；只在用户显式操作后读取单个密钥，不缓存到快照。 |
| shell operation `manage.pluginArchivePick` | 1/0/2 | Main `PluginArchives` 原生选择；无 Host 选择器。 | `management.ts`；取消或返回限时 selectionToken/fileName，绑定 projectId。 |
| shell operation `manage.pluginArchiveImport` | 1/1/4 | Main 消费一次 token，将受控路径、expectedRevision、requestId 交给 Host `desktop.command(manage)`；公开 `manage.command` 缺该枚举。 | `management.ts` + generated plugins；原项目和 revision 核对，未知按原 requestId 查询，不能重新消费 token 来重放。 |
| shell operation `manage.process*`，普通进程 | 分项见下表 | `desktopKeepsCommand` 在桌面对整个前缀走 Main；无 guiOwned 且 id 不属 `guiTerminals` 时，`service-client.cjs` 去掉 guiOwned 后交原 transport。网页的 4 读/5 写已在 `manage.read/command`。切换普通进程到同一领域方法。 | generated processes + `management.ts`；start/write/resize/close/terminate 保存原请求；`processSubmission` 为额外手写查询（2/0/1），须保留按 requestId 核对的路径。 |
| 同一 `manage.process*`，原生终端 | 同组调用共享分派 | `guiOwned===true` **或** id 命中 Main 的 `guiTerminals` 时，Main 经 `desktop.core.call(call=terminal.command)` 绑定原窗口租约；`desktop.core.terminals.close` 随原生连接释放。 | `readGuiThreadIdentity`、`readGuiProcessResponse` 及 Host frontend 校验；原 start/submission 确认后才登记 id，断连不能换 attachment 续写或重启。 |

### 工作台未就绪与明确拒绝

**Step 2C-Fallbacks 已迁出**。生产 Renderer 的 `NativeServices` 已移除通用 `command`。桌面 `DESKTOP_COMMANDS` 全部走 Host，工作台来源或写能力未就绪时返回 `CAPABILITY_UNAVAILABLE`；Host 明确拒绝时原样传递。断连、坏回执和未知结果均不在 Main 重放。Side 继续按窗口的原连接结算。

| 操作 | 基点 R/M/T | Host 权威及结算 |
| --- | --- | --- |
| `connect` | 14/1/76 | 原项目通过 `project.activate` 激活；显式恢复调度通过该来源的 `desktop.command(connect)`，核对原项目、原 connectionId 及刷新后 shell 中的 serviceGeneration。 |
| `resources` | 14/0/6 | Host `resources.command` 提供 hooks/builtinSkill/skills/skillRead 重读。hooksSave 按原 revision 写入，回执核对请求的 hooks；skillToggle/skillSave 按 expectedRevision 写入并核对下一 revision。丢回执可从同一作用域重读配置、启用状态或文件内容。hooks 的项目列表仅用于展示配置应用状态。 |
| `projectless` | 8/1/16 | catalog 可重读；directory/prepare/scratch 各派发一次。prepare 保留原 requestId。校验 projectId/cwd 后才预热，预热失败仍返回原项目，连接变更时跳过激活。 |
| `prepareCreator` | 1/0/1 | Host `resources.prepare_creator` 按原项目及请求配置检查官方技能的确切版本与执行身份。客户端核对项目、profile、技能及来源摘要，坏响应或丢回复保持 UNKNOWN。 |

**Step 2F 已移除最后一个过渡 IPC**。`transitionalLimit = { bridge: 0, mainCommands: 0 }`。插件资源烟测在 Renderer 的 Host WebSocket 上阻塞目录读取、注入 MCP/Hook 读取错误，并在配置写入成功后拦截回执。现有验收仍要求按原提交核对；`usePluginSubmission` 对 `pluginConfigure` 采用重读登记，丢回执场景会在“查看插件提交”处失败。`serviceBackend.command()` 继续服务于 Main 内部的原生目录选择与插件包导入。启动参数 `AREAL_CORE_WORKSPACE` 仍由 Main 调用 `serviceBackend.addProject()`，交互式目录登记走 `chooseHostProject`。

## management 投影的逐域交接

`clients/gui/scripts/generate-management-contracts.py` 从 `schemas/areal-core-v1.json` 生成请求/响应 guard；`generated/management-protocol.ts::protocolFor` 把 96 个操作分发到 10 个域文件。加上这个分发器和 `management-owner-directory-protocol.ts` 共有 12 个文件。后者由 `management-tasks.ts` 使用，解码目录行、owner attention、watch/invalidation 等结果，没有独立的 operation。以下域文件均位于 `packages/workbench/client/desktop-contract/generated/`，文件名为 `management-<域>-protocol.ts`。

`server` 和 `serverDrain` 共用桌面状态回执。`resources` 接受带 epoch 的线程资源、runtime 和 hookTaskScope，`unresolvedTools` 接受带 itemId、threadId 的记录。

按 Host schema 的 `WorkbenchManageReadParams.oneOf` 和 `WorkbenchManageCommandParams.oneOf` 逐名求交，分别为 **30 读、28 写、38 项未命中**。每格操作后的括号沿用 R/M/T 调用口径。前两列当前权威为 Rust Host → 对应 Core 或 Host 服务；子操作的运行时解码器就是所在行的生成文件。读保留请求 scope、结果形状及分页；写核对 Host 准入及原领域回执。未命中列当前由 `desktop.command(manage)` 的 `manage_service.rs` 等专门路径承接，拆分时须先按对应域迁出 decoder、保留公开权限与回执语义。投影命中也须核对真实路由，例如 `plugins/plugin` 在界面优先走 `plugins.read`。

| 域文件 | `manage.read` | `manage.command` | 未命中及去向 |
| --- | --- | --- | --- |
| `management-plugins-protocol.ts` | `pluginHooks` (2/0/4)、`pluginMcp` (4/0/7)、`plugins` (4/0/26)、`plugin` (1/0/16)、`pluginComponents` (1/0/1) | `pluginHooksConfigure` (2/0/1)、`pluginComponentConfigure` (1/0/3)、`pluginDevelopmentLink` (0/0/0)、`pluginDevelopmentUnlink` (0/0/0) | `pluginArchiveImport` (1/1/4)、`hookAcknowledge` (0/0/0)、`pluginAuthConfigure` (0/0/2)、`pluginConnection` (2/0/0)、`pluginUserConfigSave` (1/0/0)、`pluginAuth` (2/0/3)、`pluginAuthCredential` (1/0/2)。分离本机选包授权、项目插件配置及 hook/授权回调。插件市场写走 `plugins.command` 的枚举；这里的额外七项须逐项补契约，保留 digest/revision、invocationId 和原请求。 |
| `management-configuration-protocol.ts` | `profile` (0/0/29)、`skills` (10/0/21)、`skill` (4/0/9) | — | `providers` (8/0/53)、`providerSave` (0/0/4)、`providerRemove` (0/0/0)、`providerProbe` (0/0/0)。按操作转换为 `providers.read(list)` 或 `providers.command(save/remove/probe)`，核对项目配置与全局配置的作用域。 |
| `management-thread-protocol.ts` | `server` (0/0/0) | `archive` (1/0/4)、`unarchive` (0/0/0)、`planUpdate` (1/0/0)、`contextCompact` (2/0/1)、`permissionsForget` (1/0/0)、`closeResources` (1/0/0)、`serverDrain` (1/0/0)、`serverGc` (1/0/0) | `inspect` (3/0/19)、`context` (5/0/1)、`inheritedHistory` (1/0/0)、`plan` (1/0/1)、`goal` (2/0/1)、`permissions` (1/0/0)、`interactions` (2/0/1)、`goalCreate` (3/0/1)、`goalUpdate` (0/0/0)、`goalPause` (0/0/1)、`goalResume` (0/0/6)、`goalClear` (1/0/0)、`toolAcknowledge` (1/0/4)。会话状态、继承历史、权限和交互读跟随 session/历史投影；goal 写及工具确认需相应请求、版本和回执。 |
| `management-processes-protocol.ts` | `processes` (6/2/9)、`process` (5/0/1)、`processWait` (1/0/0)、`processOutput` (2/0/6) | `processCloseStdin` (1/0/0)、`processStart` (2/0/4)、`processWrite` (1/0/1)、`processResize` (0/0/1)、`processTerminate` (3/1/1) | — |
| `management-execution-protocol.ts` | `executionTrace` (1/0/0)、`executions` (2/0/2)、`execution` (0/0/1)、`executionWait` (1/0/0) | `executionCancel` (1/0/1)、`executionApply` (1/0/0) | `executionTraceResult` (1/0/0)、`executionArtifact` (1/0/0)。由执行域保留产物/trace 结果读取、URI 与分页校验。 |
| `management-agents-protocol.ts` | — | — | `agents` (1/0/4)、`agentWait` (2/0/2)、`agentSpawn` (1/0/0)。归 agent 域补查询/等待与 spawn 契约；spawn 使用原 requestId 和父 thread。 |
| `management-workgroups-protocol.ts` | `workflows` (1/0/0)、`workflow` (1/0/0)、`workgroupPolicy` (1/0/0)、`workgroups` (2/0/0)、`workgroup` (2/0/0)、`workgroupWait` (0/0/0) | `workgroupCancel` (1/0/0) | `workgroupArtifact` (2/0/0)、`workgroupStart` (1/0/0)、`workflowStart` (1/0/0)、`workgroupRevise` (1/0/0)。归工作组/工作流域；产物只读，启动/修订保留原 admission、plan 及请求 ID。 |
| `management-plugin-setup-protocol.ts` | — | — | `pluginSetup` (1/0/1)。保留项目和 thread 范围的插件安装准备结果。 |
| `management-mcp-protocol.ts` | — | — | `mcpExtensionCall` (0/0/0)。保留 serverId、expectedGeneration、kind 和 requestId；由扩展调用所有者结算。 |
| `management-tasks-protocol.ts` | `taskSchedulePreview` (0/0/1)、`taskScheduleContext` (0/0/2)、`tasks` (7/0/30)、`task` (7/0/13)、`taskInbox` (0/0/0)、`taskRuns` (1/0/0)、`taskRun` (1/0/0) | `taskUpdate` (1/0/7)、`taskRunNow` (1/0/1)、`taskPause` (0/0/5)、`taskResume` (0/0/1)、`taskStopRun` (2/0/2)、`taskResumeRun` (4/0/3)、`taskCancel` (0/0/4)、`taskDelete` (1/0/2) | `taskChannel` (3/0/2)、`taskCreate` (1/0/16)、`taskReply` (1/0/0)。映射到任务/频道域；对照本机 `tasks.read/command` 与 task_catalog，保留创建/回复原回执。 |

## `workbench/client` 的删除边界

| 消费者或所有者 | 迁移后需要保留的行为与删除条件 |
| --- | --- |
| `desktop-contract.ts`、`transport.ts`、`shell-capabilities.ts` | 可以分批删除旧 IPC 的通用命令表、仅服务于旧 envelope 的请求/结果包装以及退役的 bridge 成员。先将 `services.ts::executeCall` 的每次 `validateCommand`、`validateCommandResponse`、错误归因及 Main 的输入校验迁到新所有者；仍暴露的原生 IPC 继续校验来源、请求、返回值。`shell-capabilities` 对留存原生接口继续执行冻结检查。 |
| `history-projection.cjs/.js`、`core-model.js`、`core-model-contract.js`、`model-selection.cjs/.js` | `mergeHistory`、`historyGaps`、`pageTopology`、Core 消息形状以及新会话模型/effort 选择是共享客户端行为；可迁 TS，保留现有 ESM/CJS 消费者的构建入口。 |
| `desktop-contract/conversation-history.ts`、`conversation.ts` | `host-services.ts` 消费 `readHistoryPage`、`readHistoryFragmentPage`、`readHistoryEntry`、`readInheritedHistoryPage` 等。单会话坏响应返回 `HISTORY_VIEW_UNAVAILABLE`，不得污染同项目其他会话；保留原 project/thread、cursor、fragment/entry 身份校验及坏响应向量。 |
| `library-media.cjs`、`plugin-store.cjs` | 资料库/媒体的请求、receipt 和导航状态 decoder 被 Host 路由复用；插件的 `hostPluginStoreParams`、scope/revision 和响应映射仍用于 `plugins.read/command`。先移到共享领域模块，再拆桌面转发。 |
| `workspace-worktrees.cjs` | `core/host/src/worktree_catalog.rs` 的 Rust 测试调用 Node `require(...workspace-worktrees.cjs).readOperation` 解码 Rust 实际输出。迁 TS 时一并切换测试加载目标，保留跨语言校验。 |
| 12 个生成文件及 `management.ts`、`management-tasks.ts` | 将命中的 58 项同其领域 decoder 一起交给公开 Host client，逐域覆盖合法和畸形请求/回执。余下 38 项及手写的 submission、owner-directory 模型按上表交接；保留 `core-model-contract.js` 等运行时依赖，到最后一个消费者切换后再停止生成旧文件。 |

**门禁须同批切换。** `.github/workflows/ci.yml` 以不可变 base SHA 调用 `scripts/check-desktop-ipc-freeze.cjs`；它解包指定提交，分别从基线和工作树读取 `commandDefinitions`（历史 CommonJS 入口或 TypeScript 源码入口），按命令与子操作比较增量。更换为领域注册表后仍须能读取旧 base，保证新增 IPC 报错。`Makefile` 的 `host-protocol-fast` 和 GUI `test:regressions` 执行 `desktop-contract-types.test.cjs`，其中静态类型、有效/无效的运行时回执样本均需指向新模块。`contracts:check` 校验生成物同步；`test:health` 的 `shell-capabilities.test.cjs` 将清单与 preload、transport 对齐。每退役一个操作，同批迁其调用点、测试、运行时 decoder 和对应门禁。

## 长期保留与渐进迁移

- `scripts/support/host-cleanup.cjs` 是 CJS 单测和 ESM smoke 共用的测试工具。CLI 拉起的 Host 会脱离进程组。保留按隔离目录的 descriptor 跟踪和退出/信号时同步收尾的能力。
- `scripts/fixtures/browser-feasibility/main.cjs`、`preload.cjs` 由 `scripts/browser-feasibility.mjs` 直接交给 Electron 运行；同目录 HTML/JS 是实测页面。保留与真实 preload 相同的模块加载条件。
- `packages/client/node/{host-client,desktop-upgrade,gui-source}.cjs` 是包导出且能被 Electron Main 直接 `require` 的 Node 入口。`packages/browser-automation/src/host-tool.cjs` 也是实际 `./host-tool` 入口。今后可将实现移到 TS 并构建为 `.cjs`，继续交付可直接加载的 CommonJS 产物；纯类型子路径只导出 types。
- 本基点 `app/src` 有 63 个受控手写生产 `.cjs`，其中 1 个是另列的 Relay guard；其余 62 个与 `packages/workbench/node` 的 11 个共 **73 个壳模块**。按触达的领域逐个迁 TS，Main 仍构建为 CommonJS；涉及进程租约、升级交接和窗口退出的模块，用原有失联、重启、退出旅程验收。
- Step 0 完成后，受跟踪手写生产 `.cjs` 为 **104**：`app/src` 63、`packages/workbench` 37、`packages/client` 3、`packages/browser-automation` 1、`schemas` 0。这里包含仍在使用的旧契约，不包含生成物、测试与 acceptance。`gui-health.mjs` 将总数作为阻断指标；`check-test-module-boundary.mts` 独立检查 GUI 新增或更名的非测试模块。`design-rules.mjs::collectDesignRuleMetrics` 只统计 `design/` 和 `clients/gui/design-system/` 的活跃 Markdown，本规格位于 `clients/gui/specs/`。

手写工作台契约已全部迁入 TypeScript。生产 CommonJS 余 73 个，其中 `app/src` 有 62 个，`packages/workbench/node` 有 11 个。生成器输出 12 个 TypeScript management 契约模块。`packages/workbench/client/` 下的 `.cjs` 文件数为 0。
