**中文** | [English](host.en.md)

# 共享 Host 协议

**浏览器工具后端。** 在服务目录的私有文件 `host/browser-provider.json`（0600）写入 `{"browserProviderMode":"disabledForExternalMcp"}`，重启 Host 后可单独使用外部 Playwright 或 ego-lite MCP。新线程不挂载内置工具，已挂载的调用返回 `PROVIDER_DISABLED_BY_USER`。缺文件默认 `auto`，显式 `hostChromium` 固定使用原 Chromium 通道，配置无效时关闭内置工具。当前生产版 `nativeWebViewWriteReady=false`，注册不改变调度就绪状态。后台、CLI、调度和远端只候选 Chromium，保留原项目及像素授权检查。

**本机原生通道。** 本机非配对、可写、非限域的工作台票据连接声明 `browserNativeParentV1`。只有同 UID、令牌认证并协商 `browserNativeV1` 的 `control.sock` 连接可以调用 `browser.native.register`、`browser.native.focusChanged` 和 `browser.native.result`。三者均核对 Host 代次、父连接 ID 和视图代次，注册还指定项目、来源和捕获授权。仅测试打开写闸后，前台请求才可选中该视图。新线程以请求 ID 暂存候选，成功后按项目、服务代次和真实线程 ID 绑定，失败或取消释放。

同一控制连接可为同一父连接注册更高的 `viewGen`，旧视图随即撤销。失焦或断连后，原线程可继续聊天，工具调用仍受原绑定限制。缺少绑定时拒绝调用，显式打开 Chromium 页面成功可为未绑定线程建立绑定。已有线程在提交成功后才绑定。工作台创建线程时，只有 `browserEnabled: true` 才会请求内置浏览器。

每次 `navigate`、`observe`、`act`（click/fill）和 `capture` 都要独立准备一次性计划。Host 下发 `browser.native.exec`，非导航动作以原围栏回报 `completed`。导航先回报 `dispatched`，再以相同 execId、navigationId 回报 `committed`、finalOrigin 和 finalUrl。仅匹配 allowedTarget 时由 Host 增加文档代次并清除计划和快照。派发后断连、超时、接管或意外跳转会撤销租约、递增 controlEpoch，向仍在线的 Core 返回 `{"success":false,"contentItems":[],"structuredContent":{"code":"outcome_unknown","dispatch":"unknown"}}`，禁止重放或换后端重试。

只有经当代 Electron 或 NSH 一次性桌面票据验证、同时具备读写、页面和帧能力的回环连接可协商 `browserInteractiveV1`。普通 Unix 请求、HTTP 页面、配对设备、限域页面和远程网关均无此授权。该连接可显式订阅 `codec=hybrid`，沿用同一帧头，增加 CSS `viewport`。每帧按 `codec` 解码 JPEG 或 PNG，最大 3840×2160、8388608 字节、每秒 60 帧。仅此本机人工画面展示浏览器原生密码掩码。工具、媒体与其他订阅沿用原有隐私过滤。

**本机人工发现。** 协商 `browserTransferV1` 后，`browser.transfer.command` 的两个封闭操作均要求当前人工独占的 fence、`userIntent: true`、本机工作台授权和新的命令 ID。`discoverFrames` 最多返回 64 个跨源直属子帧，每行只有 `frameId`、精确的 HTTP(S) 来源、`revision` 和 `documentGeneration`。授权、重载、撤销都绑定选中的行。`registerDocument` 接受工作区内 HTML 文件的相对路径和明确的 `exactHtml` 或 `workspaceDirectory` 范围，仅返回绑定项目、线程与当前代际的 `documentRef`。拒绝绝对路径、目录穿越、符号链接、已变化的文件和超过 20 MiB 的入口。`openDocument` 继续执行 MIME 白名单与 CSP。Agent 工具和配对设备均无权调用这两个操作。

**BrowserService。** [浏览器契约](browser.md) 的写操作要求 submit、实时项目授权和完整代次上下文。Host 先持久准入，按原主体、Host、项目和 commandId 去重。相同请求取原回执，摘要冲突返回 ID_CONFLICT。丢响应后以 `command.read` 查询 browserResult。observe 不授予像素，manage 不授予 submit，userIntent 不能替代授权。

**浏览器扩展协商。** 客户端在 `browserServiceV1` 之外按组声明 `browserPageV1`、`browserAnnotationV1`、`browserTransferV1`、`browserProfileV1`。Host 按客户端声明、启用组、提供方就绪状态和连接权限取交集。远程及声明扩展的 Unix 端查看 `browserMethods`，回环端分别查看 `methods` 和 `writeMethods`。旧端最多看到原八项。未协商的新操作返回 `CAPABILITY_UNAVAILABLE`。Unix 和远程均拒绝 `frames: true`。

浏览器请求的 `context` 必含 projectId、serviceGeneration、gatewayGeneration 和 grantRevision。Unix 将 context 与写入专用的 UUID commandId 放在 params 内，远程和回环放在顶层。两个新增查询禁止 commandId，回环使用有界查询队列，无需写协商。恢复仍使用原项目上下文和原 commandId 调用 `command.read`。

默认 JPEG 模式下，只有同一已认证的 `/host/socket` 协商 `gui-read-v1`、`browserServiceV1`、`browserFramesV1` 并获得 capture 权限后才能订阅帧，写入另需 `gui-write-v1`。订阅响应后发送 Binary，依次为四字节大端头长、最多 2048 字节的 UTF-8 BrowserFrameHeader、最多 524288 字节的 JPEG。客户端核对总长、streamId、订阅、fence、序号和解码尺寸。上限 1920×1080，每秒默认 5 帧、最多 10 帧，每连接两路。拉取背压允许丢帧，命令回执优先，慢写两秒断开。

本机 WebSocket 的单个响应受 1 MiB 上限约束。响应超限时，仅原请求返回 `LIMIT_EXCEEDED` 与 `reason:responseTooLarge`，连接继续可用；这不证明写入未受理，已有 commandId 仍须查询原回执。后台工作区改动摘要使用 `workspace.review` 的 `summaryOnly:true`，省略 diff 与行级 hunks，保留文件增删统计；完整审查仍按普通请求读取。

通过 `desktop.command` 请求整轮 `workspace.turnReview` 时，若目标轮次失败或中断，响应保留原 `turnId`，并返回 `turnStatus`（`failed` 或 `interrupted`）、空文件列表和空差异。此时无法比较整轮版本，工作区仍可能有已写入的更改。

`desktop.command` 的预测建议请求与取消按只读查询准入，使用有界查询队列，不占普通命令队列。项目连接正在恢复时，依赖 Core 的普通工作区与会话命令返回 `RECONNECTING`；明确连接、核对与中断入口保留。恢复不会重放未决写入。

当前实现提供认证后的项目管理、停止回执、状态订阅、旧服务迁移、原生工作台激活、提交 journal 和固定凭据槽。Remote Gateway、定时激活与准备、provider subscription transport 和防休眠由 Host 持有；GUI 通过 Host 使用这些服务。`hello` 声明 `projects`、`stopOperations`、`subscriptions`、`legacyMigration`、`nativeDesktopV2`、`submissionJournal`、`credentialVault`、`remoteState`、`remoteGatewayV1`、`subscriptionOwnerV1`、`activity`、`scheduledActivation`、`scheduledPreparation`、`powerV1` 和 `updates`。客户端按能力协商，开发布局仍可对受控更新返回 `updateUnavailable`。系统服务安装和受控更新接口已实现，完整 H0–H4 验收仍未完成；协议定义不代表真机、真实登录或签名安装包验收通过。另见[实施规格](../development/shared-host-spec.md)、[所有权决策](../adr/0016-shared-host.md)与[每项目服务契约](local-service.md)。

## 传输与认证

规范化服务 home 中只有一个 Host 独占 `host.lock`。H1 按 `AREAL_HARNESS_SERVICE_HOME`、`AREAL_HARNESS_HOME`、`~/.areal` 的顺序选择 home，权限为 0700。Host 描述包含 `version`、稳定 `hostId`、每次启动更新的 `generation`、`socketPath`、`authFile`、`pid` 和可执行版本。PID 仅供诊断，不作为发信号或接管依据。Unix 路径超长时沿用现有私有短路径 `control.sock` 派生规则。socket 与认证文件权限 0600，必须归相同 UID 所有，不得经不可信符号链接解析。

Host 启动初始化兼容旧配置创建的 0755 home：只对当前用户拥有、最终路径不是符号链接的目录，通过同一打开的文件描述符收紧为 0700，并记录权限调整。已有私有目录继续使用；其他不安全权限或所有者不符时拒绝启动。初始化不递归修改子目录和配置内容。GUI 在打开私有 `host.log` 前执行同样的目录校验；只读连接不修正权限。

本机 Unix domain socket 使用逐行 UTF-8 JSON，每帧一个请求，最大 1 MiB。分发前校验 peer UID 与 Host UID 相同，并核对 `hello.params.authToken` 与当前认证文件秘密。认证失败关闭连接。token 不进入命令行参数、URL、日志、状态事件或 Remote 响应。认证前只接受 `hello`，重连重新握手。认证 token 随 Host generation 轮换。本契约授予可信本机用户访问权，不隔离该用户自己的进程。

正常停止在释放 `host.lock` 前移除本代运行描述 `host/auth-binding.json` 与 socket；稳定 `host/identity.json` 和原操作回执继续保留。若上代异常退出并留下认证绑定，新 Host 在持有 `host.lock` 时确认旧 socket 已消失或拒绝连接，校验认证文件的类型、属主和权限后，在工作台切换前移除旧绑定。

Host 持有原 home 的锁时，只有同属主、权限 0600、两次连接均被拒绝且 inode 不变的旧 socket 可回收。短临时名和终点在同一目录，编码长度均小于 104 字节。先设置权限再发布 socket，轮换认证文件，最后发布发现描述。清理和写入干净退出证明前重新核对 home、发布目录与锁的文件身份。目录被替换时，原代不得清理新代。

### 可选的运行包试运行

将 `AREAL_STAGED_RUNTIME_CACHE` 设为用户私有缓存的绝对路径，可让 Electron 或 `host run` 通过内容摘要选择运行包。完整桌面包提供 Core、Runtime、浏览器与 Node、Relay、Web 和 Remote 资源。S1 仅支持 macOS，其他平台显式拒绝暂存启动。发行入口、桌面应用和暂存组件须通过同一团队的 Developer ID 签名验证。仅保留 Browser.app 内部的相对框架链接。资源不齐时拒绝登记。仅有 CLI 时可使用已登记的包。已安装服务优先，待处理的更新阻止试运行。关闭该环境变量后下次恢复原入口，不改变桌面退出或数据版本。

每个服务 home 的 `runtime-selector.json` 分别保存 `AREAL_STAGED_RUNTIME_CHANNEL` 指定的 stable（默认）、beta 或 dev 选择。仅更高版本可替换，同版本保留首个登记的摘要。缓存中 `revoked/<digest>` 阻止后续启动。各 home 在 `leases/<digest>/<home-hash>.lease` 保留引用，不自动回收。

仅当已认证的本地 `hello` 提供 `runtimeMetadataV1` 时，支持该能力的 Host 才回送能力名、`runtimeVersion` 和 `stagedRuntime`。暂存运行时还返回清单的 SHA-256 `bundleDigest`。`executableDigest` 仍只标识可执行文件。发现描述和未协商的 v1 响应保持原有形状。

### 本机原生桌面连接

在同 UID 且令牌已验证的 Unix 连接上，客户端用 `hello` 协商 `nativeDesktopV2`。返回的 `ownerNonce` 只对这条父连接有效。后续原生请求携带 `expectedGeneration`，不传 GUI 路径或来源。Host 每代持锁原子发布 `host/auth-binding.json`，凭据助手核对启动 UUID、锁、进程、可执行文件和令牌。本机客户端以此绑定发现 Host。检查存活状态时以操作系统的锁和进程身份为准。

- `web.ticket` 绑定父连接、允许的原生 Origin 和一次性票据。窗口另绑定 `clientInstanceId`、`windowEpoch` 和规范 `projectId`。同窗不同线程各有独立租约，重连只替换原路由的连接。`terminals.settle` 等待原进程清理证明。断线宽限期内可以重新连接。父连接断开或 `web.nativeRevoke` 撤销子票据。嵌入页用 `web.mintSurfaceBootstrap` 指定 `pageOrigin`，再由同一父连接兑换。子页只获限定页面与操作，拒绝 Cookie 和跨 Origin 使用。
- `providers.revealKey` 校验连接 nonce、供应商 ID 和读取前后的配置版本。生命周期快照用同一连接的 `lifecycle.read` 获取，后续按请求 ID 与桌面代次核对。网页、配对设备和远程网关不能获得这些本机权限。
- `host.sessionEnv.names` 返回配置引用的环境变量名。解析配置失败时返回空列表和 `configurationError: true`，客户端跳过替换，仍可查看历史并修复设置。多个父连接提供同名变量时，先提供且仍在线的连接优先。用 `host.sessionEnv.replace` 的 `credentials` 一次替换当前连接的内存值，空对象清除，断开即失效。绑定或已撤销的 Vault 槽优先。显式外部配置不继承共享凭据。
- `host.shellSettings.read` 返回初始快照并订阅本连接。按 generation、revision 消费 `host.shellSettings.changed` 中的 `networkSettings` 和 `hardwareAcceleration`。遇到缺口或重连时重新读取，慢读者可能直接收到带 `resync` 的完整快照。`host.notice` 只投递实时通知。Electron 首次启动缺少 `electron-shell-prefs.json` 时，在窗口创建前从原生工作台资料库读取硬件加速与代理设置。原生资料库不存在时才读取旧资料库，损坏时进入修复流程。
- `workspace.resolve` 接收规范项目和可选线程，返回实际执行项目与根目录。默认要求目录存在。指定 `canonical: true` 时执行项目必须与请求一致，返回 `hidden` 及可用的 `projectName`，允许目录暂时离线。窗口侧使用 `side.*`、`workspace.command` 等专用接口。项目登记、资源修改、归档导入和项目外目录写带 `commandId`，丢失响应时用 `native.receipt` 查询原操作，未知结果不可重放。
- `resources.status` 和 `resources.command` 的 `status` 操作返回同一资源状态。`blocksLifecycle` 表示是否阻塞生命周期操作，`blockScope` 表示阻塞范围。零项目时可直接保存用户技能、钩子和反馈偏好，首次写入由 Host 创建私有工作台目录。
- 用 `resources.command` 读取托管项目技能时，传入 `operation=skills`、`scope=project` 和 `includeDefaultSelection=true` 可同时获取 `defaultSelection`。普通条目包含 `id`、`revision`、`name` 和 `description`，内建的 `openai-skill-creator` 只含 `id` 和 `revision`。项目同名项覆盖用户项后，Host 排除禁用或不可读的技能。`data` 仍是项目目录。省略该选项、传入 `false` 或使用自定义部署时，结果中没有 `defaultSelection`。
- 直接添加或删除 MCP 服务使用 `plugins.command` 的 `mcpSave` 或 `mcpRemove`，携带 `expectedRevision`。读取、写入和复查须传相同的 `projectId` 选择项目配置目录，或全部省略以使用 Host 插件库。成功响应直接返回 `receipt`。插件写入不登记到 `native.receipt`，丢失响应时用 `plugins.read` 的 `mcp` 操作核对登记和修订号，不重放原命令。

## 回环 WebSocket 与共享读路径

Host 默认监听 `127.0.0.1`，`AREAL_HOST_WEBSOCKET=0` 可关闭。首次选择随机端口，私有 `host/web-bind.json` 保留本 Host 的端口以维持浏览器 origin；端口被占用时重新选择。`host/endpoint.json` 保存本代 `{version,hostId,generation,origin,websocketUrl}`，正常退出移除。地址来自运行时发现，不写入 Renderer 构建。

已认证 Unix 连接调用 `web.ticket`，参数为 `{origin,expectedGeneration,profile?}`。origin 必须精确等于 `areal-ui://app` 或本代 HTTP origin；可选 profile 只选择已提交来源的导航偏好。结果包含上述身份、调用方 origin、`ticket`、`expiresAt` 和可选 `preferredSourceId`。32 随机字节票据只保存摘要，有效 30 秒，单次使用，最多保留 64 张。每次重连重新取票。

Electron 每次预览单独申请绑定当前配置目录的一次性票据。POST `/host/media` 要求 Electron 来源、Bearer 票据及 JSON `{operation,projectId,threadId?,path}`。Host 解析登记的执行工作树，拒绝目录穿越和软链，按扩展名和文件头返回最多 20 MiB 的 PDF、PNG、JPEG、GIF 或 WebP 字节。票据不进入 URL，WebSocket 帧上限仍为 1 MiB。

本地项目通过 shell 基线与增量发布 workspaceAvailable 和 executionReady。桌面执行还需核对原生附件的 Host 身份与网络策略。原生附件仅接收系统偏好，文件操作、插件包与停机诊断通过 workspace.resolve 按需查询已登记的工作目录。

NSH 在同 UID、令牌认证的持久 `control.sock` 连接上协商 `nativeNshDesktopV1`，以 `{expectedGeneration}` 调用 `web.nativeNshTicket`。返回同一票据结构，限定 `areal-nsh://app` 来源且禁止 Cookie。Host 绑定签发连接、Host 代际及兑换后的 WebSocket 连接 ID。来源或能力声明均不能代替票据。父连接断开或在原连接调用 `web.nativeNshRevoke({expectedGeneration})` 时，Host 作废全部未使用的派生票据并关闭对应 WebSocket。显式撤销成功返回当前回环端点。旧 Host 未协商此能力时，NSH 使用普通 HTTP 来源票据，关闭交互输入和混合帧。

Electron 申请票据时只连接现有 Host。Electron 先核对系统服务归属，认证并附着兼容的现有 Host。仅确认缺席后才启动独立 Host。普通关窗保留应用，退出只清理本端连接和资源。其他客户端、运行中的对话、定时任务与 Remote 可继续使用原代。

WS 只接受 `/host/socket`，拒绝 query，精确校验 Host authority 与单个 Origin。首帧为 `{version:1,id,method:"hello",params:{protocolVersions:[1],capabilities,ticket,expectedGeneration}}`。未协商时仅支持 `host.status`；加入 `gui-read-v1` 后返回协商能力、连接身份、方法与资源上限。Unix 的既有 hello 和未协商 Remote 客户端的方法、字段和限制保持原样。HTTP header 上限 8 KiB，升级、首帧和发送各限时 10 秒，连接最多 32 个，帧和消息最多 1 MiB。

回环连接上的工作台查询可与业务命令并发，响应按 `id` 关联，不保证返回顺序；写操作仍保留同连接的受理顺序。等待后台请求时继续处理会话读取和事件。每个连接最多保留 16 个在途或排队的业务请求，超额请求在派发前返回 `CAPACITY_EXCEEDED`；这不改变已派发命令的回执与 UNKNOWN 恢复规则。

普通 `side.create` 返回 `{requestId, threadId, turnId?}`。可写的本机桌面回环连接在 `hello` 协商 `sideCreateWatchV1` 后，可指定 `watch: true` 和项目的 `serviceGeneration`，后者独立于 Host 的 `expectedGeneration`。Unix 连接、未协商的连接或缺少服务代际的请求在创建前返回 `INVALID_PARAMS`。请求订阅时，成功创建的回执另含 `watch` 或 `watchError` 之一。按实际执行项目核验服务代际。订阅占用四个附加名额之一，超额、被替代、换代、读取或整帧超限分别返回 `MAX_WATCHED`、`SUPERSEDED`、`STALE_GENERATION`、`READ_FAILED`。迟到或未选中的订阅须通过 `subscription.close` 释放。客户端可按返回的 Thread 单独调用 `session.watch`，禁止重发创建。创建结果未知时通过 `side.recover` 查询原请求。

`gui-read-v1` 提供 `shell.subscribe`、`shell.unsubscribe`、`session.open`、`session.watch`、`session.history`、`subscription.close` 和 `artifact.read`。`session.watch` 为并排显示的会话建立独立订阅，连接内在途请求和已打开的观察合计最多 4 个，事件、历史和关闭都按 subscriptionId 区分。同一连接上，同一项目和线程的新观察会替换仍在打开的观察，复用其名额，旧请求收到 `RESYNC_REQUIRED`。默认实时读取要求提供执行项目及 serviceGeneration。同时协商 `persistedHistoryV1` 和 `sessionWatchPersistedV1` 后，本机已停止的项目可带 `mode: "persisted"` 读取与 `session.openPersisted` 相同的只读快照，省略代次时由 Host 核实，指定代次时必须匹配。读取不会唤醒项目。项目恢复后客户端按新代次重新观察，替换基线并继续接收增量，主会话选择独立。项目条目的 `taskRevision` 在该项目每次任务更新时变化，客户端据此重读任务目录而不轮询；`modelCatalogRevision` 在模型目录变化时更新，客户端据此重读 `project.models`；导航条目的可选 `providerRevision` 在供应商配置、凭据诊断或在线 Core 应用证明变化时更新，客户端据此重读 `providers.read`，无需设置页轮询；`settings` 是资料库里除导航排序、代理和工作树之外的应用偏好。清单为快照加递增序号增量，使用 Host 的 canonical projectId；首包只读取 Host 本地登记和导航缓存，不等待项目生命周期锁或在线 Core；新订阅在后台重新核验在线目录，核验前保持 cached/unknown，核验后通过原增量协议发布 fresh，避免沿用其他连接创建会话前的缓存。已停止项目只读现有导航缓存，不启动 Core。导航限定在已提交来源，过滤凭据和业务配置。会话以 `{threadId,view:"conversation"}` 打开，context 绑定项目；保留 Core 原生快照、归档与继承来源，不转换为旧 Remote 摘要。历史按 own、inherited、reference 分页，默认及最大 128 KiB。媒体绑定当前订阅与 Core generation，经 Core 校验所属 Thread 后按块读取，最多 16 MiB。连接就绪与数据新鲜分开表示；序号缺口或失效要求重新打开订阅，不重放写操作。

客户端将握手、等待目录基线和自动重连退避统一呈现为“加载中”；这些中间态不提供手动恢复入口。连接所有者确认不可用时，保留具体原因、前置依赖和原操作的恢复方式。项目空闲休眠可以复用当前连接的阅读状态；Host 或 socket 换代后，必须按新连接身份重新建立恢复状态，不能用旧连接的休眠判断跳过。显式停止不自动恢复调度，UNKNOWN 仍只核对原请求。

`providers.revealKey` 仅供本机认证 Unix 连接显式查看单个供应商的 API Key。Main 绑定可信桌面 profile，传入供应商 ID、配置 revision 和 Host generation；Host 解析已提交来源，读取前后核对配置 revision。该接口不走 journal，不向网页或远程公布，也不启动 Node 或 Core。

Remote 的新读方法和原生会话格式只在 hello 协商 `gui-read-v1` 后提供，仍受现有设备项目授权约束；基础方法表为 26 项（含 `project.activate`）。共享客户端通过 Noise 或本机 WS 使用同一读模型。具体消息、字段与边界见 `schemas/areal-host-protocol-v1.json`。

**Swarm V1（默认关闭）**　在启动隔离 Host 前设置 `AREAL_SWARM_V1=1`。Unix 客户端在 `hello` 提出 `swarmV1` 后可协商全部 12 个方法。回环和 Remote 还需 `gui-read-v1`，分别在 `methods` 和 `readMethods` 公告 `swarm.read`、`swarm.board.list`、`swarm.member.diff`、`swarm.subscribe`、`swarm.unsubscribe`。回环仅向协商了 `gui-write-v1` 且有提交权限的连接在 `writeMethods` 公告 7 个写方法。Remote 始终拒绝写入，原有 26 项 `methods` 不变。客户端读取 `error.code` 区分写入被拒的 `FORBIDDEN` 和未协商能力的 `CAPABILITY_UNAVAILABLE`。

使用 `areal swarm open` 从标准输入或 `--params` 传入含 `logicalProjectId` 和 `parentThreadId` 的 JSON 对象。其余子命令为 `update`、`close`、`read`、`spawn`、`send`、`control`、`diff`、`post`、`list`、`subscribe` 和 `unsubscribe`。订阅先返回快照，再逐行输出当前连接的事件。换代或事件序号跳跃时重新订阅。Host 持久化任务黑板与等待，只有显式的 `resolveAskId` 才能回答黑板问题。审批仍走 `interaction.respond`。关群返回 `closing` 后继续观察，直到 `closed`。工作树保留供审阅。

Remote 的三种订阅事件都在顶层携带 `event`、`subscriptionId` 和 `eventSeq`。本机和回环连接从通知的 `params` 读取这些字段。Remote 对不存在和未授权的群统一返回 `FORBIDDEN`。已认证的 Core 工具调用遇到业务拒绝时返回 `success: false`，具体原因见 `structuredContent.error.code`。

当群正在关闭、成员仍在工作、定时等待尚未到期，或成员在等待其他工作树上的活跃成员时，Host 与相关执行项目的 `ifIdle` 停机请求返回 `blocked`。

`desktop.command` 的 `connect` 由 Host 按逻辑项目和 Thread 解析执行工作区。显式 `resumeScheduling:true` 复用原 `project.ensure` 受理记录清除调度停止意图；遇到未决启动时只核对原回执，返回原 `activationId`，不会重发启动。结果使用原生激活状态，客户端重读共享投影并校验 Core 代际。

Host 在启动锁内清点旧安装并提交 `workbench/native/` 原生工作台。多个候选来源会阻止自动选择。后续启动使用已提交的状态，删除旧目录不会触发再次导入。

本机 WebSocket 协商 `persistedHistoryV1` 后，可对已登记且未运行的项目调用 `session.openPersisted`。Host 核对旧服务身份并取得启动、服务和 Store 锁，生成有大小上限的固定只读快照，不启动 Core 或 Runtime；响应标记 `access.readOnly` 和快照摘要，不改变项目状态或旧回执。历史分页及内容寻址附件绑定该订阅；不支持的继承视图和缺失资源明确返回错误。连接关闭、订阅关闭或项目归属改变后快照失效。此能力不授予发送、任务控制或项目接管权限。已发布导入但从未建立服务的项目，可在完整登记与迁移记录一致、无服务绑定且未指定执行代际时取得同样的锁读取历史；其 `persisted:<snapshotId>` 身份只用于只读订阅，不能充当执行代际。

Host 无法交接时，`areal host history-snapshot --service <service.json> --thread <id> --output <private-dir>/history.html` 可在取得同样的项目锁并验证服务身份后导出离线只读页面。输出目录须为当前用户拥有的私有目录；命令不连接或启动 Host、Core、Runtime，不改变原回执。页面不加载附件或引用会话，也不能发送或执行操作。

安装版使用 `~/.areal` 和标准 GUI 配置目录。启动提示旧空间时，先退出旧版应用，再运行 `areal host converge-spaces` 只读检查。只有 `areal host converge-spaces --confirm` 才请求空闲停机、冷备两处空间目录并封存旧 Host。请保留私有备份及其 SHA-256 清单，看到 `ready` 后再启动。受阻时先检查原停机回执和占用者，禁止把归档当成 Host 启动。

检查早于桌面所有者、设置与启动锁。活动指针损坏或短根未封存时进入修复模式。显式指定 GUI、Core、配置或服务目录时，桌面和封存命令跳过安装版空间发现，也不能确认安装版切换。Host 启动和暂存更新另按服务目录的规范路径检查。除显式隔离用户目录（`AREAL_CORE_USER_HOME`）外，目标为 `~/.areal` 时都须先完成封存，包括托管启动、重启和路径别名。空路径变量不构成隔离。冷备包含原指针、配置、工作区和 Host 目录。外置项目保留原处，默认目录沿用自己的项目、凭据和调度状态。

协商 `gui-write-v1` 的 Remote 连接可在模型目录、提交与回执查询等项目请求中使用共享清单的 Host projectId，也可沿用来源别名。Host 从当前配对来源解析为同一个别名后检查原设备项目授权，并使用同一回执范围；知道 Host ID 不授予项目权限。未协商的旧调用仍只接受来源别名。

提交因凭据不可用被 Core 明确拒绝时，Host 返回 `PROVIDER_CREDENTIAL_REQUIRED`；执行配置不可用返回 `EXECUTION_CONFIGURATION_UNAVAILABLE`。这些结果保留明确拒绝语义，不进入 UNKNOWN；公开错误消息不包含凭据环境变量或内部配置详情。

Host 发布包内与 Electron 相同的 Renderer。`areal web` 打开公开 origin，`areal web --json` 只返回不含秘密的 endpoint。浏览器在 IndexedDB 保存不可导出的 P-256 私钥，向同源 `POST /host/auth/challenge` 提交公钥。未授权返回有效 120 秒的请求；用户在本机执行 `areal host web approve REQUEST_ID`，再在浏览器检查批准状态。已授权公钥获取有效 30 秒的一次性 challenge，对 Host 身份、nonce 和 origin 签名，再向 `POST /host/auth/ticket` 换票。HTTP origin 本身不授予访问权。

`areal host web devices` 列出设备身份、公钥指纹和已授予的范围；`areal host web revoke DEVICE_ID` 持久撤销该浏览器，未使用票据和活跃连接随之失效。撤销和批准只在已认证 Unix 连接上提供。私钥、凭据和票据不进入 URL、进程参数、日志或诊断。省略 `web.approve.params.scopes` 时仅授予 `observe`，既有授权不自动扩大。该本机接口可显式授予 Host 全部项目的 `observe`、`submit`、`approve`、`manage` 范围（必须包含 observe）；CLI 默认只读；例如 `areal host web approve REQUEST_ID --scope observe,manage` 仅开放查看和管理。新浏览器还须协商 `gui-write-v1`，hello 仅列出授权内的方法，服务端逐次校验。`submit` 包含提交、附件及停止；`approve` 包含审批与回答；`manage` 包含资料库整理、统计导入和有界的管理操作，不隐含前两者；其中会推动或停止在途工作的管理操作（终端写入、上下文压缩、立即运行任务、恢复本次运行、取消执行、停止 Run）分别另需 `submit` 或 `interrupt`。跨项目资料库通过 `library.command` 写入，以 `commandId` 查 `command.read`，未知结果不重放。后台启动与原生能力边界见[工作台服务](../design/workbench-service.md)。

`providers.read` 读取 Host 的公开供应商配置投影；`providers.command` 接受保存、应用、默认模型、删除、发现和探测，要求本机浏览器的 manage 授权。写入以 `commandId` 查询原回执；草稿凭据不进入 journal 参数，浏览器不能调用 `revealKey`。保存、默认模型、删除和显式应用由 Host 统一准入。保存先写规范配置，不等待在线 Core；每个项目独立在空闲时应用，并按原请求核查回执。UNKNOWN 不重发，明确失败后可显式重试；未运行项目使用下次启动的配置。Node 只核验应用证明，不再写配置或全局回滚；发现和探测也由 Host 执行，不启动 Node 或 Core；保留来源网络设置、代理绕过及证书验证，30 秒超时，发现响应最多 4 MiB 和 512 个不同模型。基础路径没有 /v1 且 /models 返回 404 时，Host 在同一路径下重试一次 /v1/models。自动保存最多取前 64 个模型。探测接受已启用模型的 modelId 或旧字段 model，要求完整且非空的 SSE 文本成功终态，在成功回执中返回 latencyMs。模型草稿的 `reportedContextWindowTokens` 保留上游报告的上下文窗口，取 1–2,000,000 的整数，与用户覆盖的 `parameters.contextWindowTokens` 分开保存。保存要求 API Key 但既无输入也无已配置引用时返回 `PROVIDER_CREDENTIAL_REQUIRED`，原命令确定拒绝，不留待核对的提交。

本机桌面可显式调用 `providers.read` 的 `detectLocal`。Host 并发探测 Ollama、LM Studio 和 Magpie，单次限时 800 毫秒。`localSources` 仅返回 `{providerId, source}` 或 `{providerId, envVar}`。普通 `list` 不启动探测，非本机桌面主体无法获得本地来源。

本机桌面调用 `providers.command` 的 `importLocalSource` 时传入 `expectedRevision` 和 `localSource`，后者为检测到的环境变量名或 `codex-cli`。Host 从允许列表或 `~/.codex/auth.json` 读取 API Key，按内置预设创建连接并写入 Vault。调用方不能提供文件路径或自定义接收地址。Codex 的 ChatGPT OAuth 登录仅提示存在，订阅仍需通过原有登录流程授权。

`providers.command` 的 `resetStorage` 操作按持久化计划清除所选供应商的 SQLite 凭据，并以计划完成记录确认结果。如果重置已完成但供应商列表暂时无法读取，Host 返回 `submissionUnknown: false` 和 `receipt: {"storageReset": true}`。客户端可通过 `providers.read` 刷新列表。命令结算后，使用同一 `commandId` 可取回原回执。

只有确认主密钥丢失并持有全库重置锁时，Host 才会将历史导入中仍未确认的密文纳入归档。原回执保持未决。现役 Remote 身份和在途写入仍受保护。

`providerRevision` 同时覆盖应用证明的有效性：证明失效或重新有效时，即使证明内容相同也推进版本。保存回执是原命令的固定结果；界面按后续版本通知重读当前投影，不能用回执替代实时应用状态。

供应商列表通过 Host 的 `modelsCatalog` 只读取配置及凭据引用，不等待安全存储或项目配置对账。尚未核查的已存储凭据返回 `credentialStates: checking`；同一配置 revision 可复用最近一次凭据诊断。后台继续非交互检查凭据并核对原项目回执，客户端在 checking 或应用未确认时刷新投影。目录可见不代表凭据可用；保存、探测和执行仍走原校验路径。

工作台各域的读写（`library`、`worktree`、`tasks`、`trajectory`、`feedback`、`manage`、`providers`）与 `desktop.command` 都不需要客户端指定 `sourceId`：省略时 Host 用当前工作台后台的来源，后台未运行时返回 `CAPABILITY_UNAVAILABLE`；显式传入且不一致时返回 `FORBIDDEN`。

资料库非原生操作（含非导航偏好）统一使用 `library.command` 和原 `commandId` 回执。用量、任务目录、供应商、反馈和轨迹使用各自的 Host 方法。添加项目使用原生项目登记入口。 会话列表读取共享 Shell 目录。读取附加会话使用 `session.watch`，不改变主会话选择。

### 模式 A 独立管理页

公开 GET 路径为 `/settings`、`/tasks`、`/bots` 和 `/trajectory?projectId=P&threadId=T`。P、T 仅允许 ASCII 字母、数字、连字符与下划线。静态壳无授权，不设置 Cookie。主壳必须在首次导航前安装逐跳守卫并使用独立非持久网页存储。

只有经同用户控制套接字认证、仍在线且已协商 GUI 读写的原生 NSH 父连接才能协商 `surfaceV2`。当前 NSH 已使用原生界面，不再请求此能力。旧版 NSH 在挂载 WebView 前登记本机只读静态源的精确路由和导航策略。父连接在签发时以 `pageOrigin` 指定与 Host 不同的规范 IPv4 回环源，只能通过原 WebSocket 兑换。结果保留 Host 的 `origin` 和 `websocketUrl`，另带 `pageOrigin` 和 `surfaceProtocol: "surface-v2"`。拒绝 HTTP 兑换与 Cookie。仅有待消费票的页面源可升级。子连接只发送 `["gui-read-v1","gui-write-v1","surface-v2"]`，只接受唯一回显 `surface-v2`。四个独立连接名额，握手限三秒。同源连续失败三次，清除未消费授权和票据并冷却十五秒，已建立的连接不受影响。

父连接未收到能力回显时，按下述同源 v1 流程处理，省略两个扩展字段。v2 失败不得自动降级。

1. 已配对、协商读写且有 `manage` 的父 WebSocket 调用 `web.mintSurfaceBootstrap`，传入唯一 UUID `windowInstanceId`、正整数 `committedDocumentGeneration`、`surface` 和仅轨迹需要的规范 `projectId` 与 `threadId`。Host 绑定父连接、设备、本代 Host 与工作台来源，返回有效 15 秒的一次性 `bootstrapGrant` 和 `expiresAt`。
2. 主帧提交后，父连接用 `web.redeemSurfaceBootstrap` 传入授权、窗口 ID 与相同文档代次。原生壳也可用相同 JSON 调用 `POST /host/auth/surface-ticket`，须携带唯一且精确的 Host Origin。只有原父连接仍有效且授权匹配才能兑换。复核窗口、父连接、文档与路由后，通过主帧的 `window.arealAcceptSurfaceTicket(result)` 交付返回值。票据与授权只在内存中使用，禁止放入 URL、HTML 或浏览器存储。
3. 专用客户端用 15 秒内有效的一次性 `scopedWsTicket` 作为 `hello.ticket`，同时声明 `surface-v1`、`gui-read-v1` 和 `gui-write-v1`。兑换和限域 WS 均拒绝 Cookie。断线后等待父壳重新签发，不进入设备配对。关窗或换页时父连接用窗口 ID、文档代次调用 `web.revokeSurfaceBootstrap`。撤销覆盖该父连接和窗口下指定代次及更早的文档，保留更新的文档。新文档代次、撤销、父连接断开或设备撤权均清除对应未兑授权、未用票及活连接。限域连接不能再签发、兑换或撤销授权。

轨迹只用 `web.surfaceSession({})` 取得根线程摘要及 `manage.read` 的 `executionTrace`、`executions`。Host 裁掉执行子树与旧子线程，仅接受本连接根页返回的游标，拒绝全局订阅、采集状态、异项目和异线程访问。其余三页的 `shell.subscribe` 快照和增量均按页面过滤。设置仅可通过 `library.command` 的 `settings` 操作写入允许的偏好，回执不带资料库内容。代理地址、绕过列表和 CA 证书路径均不可读写。任务目录、管理和控制仅可访问当前来源，`task.pause` 要求管理权，`turn.stop` 另需提交权且只允许正在运行的任务线程，`taskRunNow` 等执行写入同时要求管理和提交权。仅 Bots 页接收 `bots.event`。越界调用返回 `FORBIDDEN`。页面发出的 `hint:refresh` 仅提示主壳从 Host 重读。

## 消息封装与公共类型

请求使用独立 envelope，与现有 service 控制协议分开。结构字段使用 camelCase，tagged enum 值使用本文的 wire 字符串。Rust serde 可用 envelope 加按 method 标记的 payload 表达。版本 1 拒绝未知字段与无效组合。除非特别注明，可选字段省略，不写 null。

```json
{"version":1,"id":"rpc-1","method":"hello","params":{"protocolVersions":[1],"capabilities":["projects"],"authToken":"<从私有 authFile 读取>"}}
{"version":1,"id":"rpc-1","result":{"version":1,"hostId":"host-uuid","generation":"boot-uuid","capabilities":["projects","stopOperations"],"executableVersion":"build-id"}}
{"version":1,"id":"rpc-2","error":{"code":"projectAmbiguous","message":"Select a projectId","details":{"projectIds":["p1","p2"]}}}
```

`id` 是关联单次传输响应的非空字符串，不是幂等键。有副作用的写操作另带非空 UUID `requestId`，在副作用前持久化。相同 ID 不得绑定不同方法参数。`expectedGeneration` 指 Host 启动代际，`serviceGeneration` 则指项目 Core 服务代际。旧 Host 代际在新副作用前返回 `generationMismatch`；新 Host 仍允许查询旧回执。已结算（`completed` 或 `blocked`）的操作回执至少保留 24 小时，Host 启动时删除更早的；未结算的不删。被删的 `requestId` 再次提交按新请求处理，`host.operation` 返回 `null`，所以客户端只应在 24 小时内用原 ID 恢复。

`ProjectRegistration` 独立于运行服务描述持久化。字段为 `projectId`、规范绝对路径 `workspace` 与 `dataDir`、`source`、`defaultBinding`。`source` 为 `{kind:"cli"}` 或 `{kind:"gui",profile,legacyProjectId}`。`defaultBinding` 是布尔值，为工作区选择默认登记。`projectId` 是稳定不透明标识，不等同于工作区路径。服务描述保留 service-v1 既有字段，仅在协商后的 Host-aware 契约中增加 Host owner。

原生工作台新增项目使用 `cli` 登记和规范项目 ID。状态目录为 `<hostHome>/projects/<sha256(projectId)>/state`。一次性迁移将旧 GUI 来源的 24 位十六进制别名映射到规范 ID，保留已登记的身份。同一来源别名不能改绑其他项目。

`ProjectStatus` 包含 `registration`、`state`、可选 `service` 和 `migration`。可选 `usesSharedModelConfig:boolean` 表示 Host 确认项目使用共享模型配置，客户端读取旧回复时缺省为 false。状态为 `stopped`、`starting`、`ready`、`stopping`、`unavailable` 或 `legacyPending`。迁移记录包含原 `serviceId`、`generation`、存在时的 owner、来源 profile 与阶段。`legacyPending` 不制造 Host owner，也不签发声称受 Host 监督的描述。等待迁移时，客户端原有旧连接可以继续运行。

监督 owner 为 `{kind:"host",hostId,generation}`，标识持有 service-host 生命期管道的进程。它与 Remote Noise peer 身份、设备授权分别建模。H1 与 H2 保留 `{kind:"gui",appRunId,profile}` 的运行支持，直到 GUI 生命周期迁移完成；之后只保留旧身份识别。旧 GUI 不能接管新 Host-owned 服务。不能静默改变严格 service-v1 的旧客户端解码行为，必须协商 Host-aware 描述或返回能力错误。

`LaunchInputs` 必须包含绝对路径 `workspace`、`cwd`、`configHome` 与 `options:LocalArgs`，另有可选绝对路径 `homedir`、`configPath`、`deploymentPath`，非秘密字符串映射 `environment` 和 `credentialNames:string[]`。外层字段使用 camelCase；`options` 保留 `core/local-service/src/spec.rs` 中的 snake_case 字段，可选参数值允许 null。它包含模型选择、权限、沙箱与 Runtime 限额、工作区/数据/配置路径，以及 `read_only_path`、`task_credential_command`、`no_deployment_mcp`。CLI 参数使用连字符。CLI 连接后通过 Core 配置 run-scoped MCP；Host 启动输入携带相应凭据名，不携带 `mcpConfigPath`。Skill 根目录属于部署条目，不另设 `skillsPaths`。

客户端发送前解析路径与启动上下文。Host 启动前校验登记一致性、绝对路径、允许的环境名与配置。秘密通过认证连接中的独立字符串映射 `project.ensure.credentials` 传递；`credentialNames` 标识所需条目，也包括生成的 MCP 秘密引用。凭据值不进入 Debug 输出、日志、状态或持久操作参数。H1 将它们保存在当前 Host generation 的项目私有内存中。模型配置引用的凭据缺失时，Core 管理服务仍可启动并读取本地历史，相关模型在执行边界返回 `MODEL_CREDENTIAL_UNAVAILABLE`；其他必要凭据缺失仍返回 `credentialsRequired`。密钥库持久化属于 H2。

重复 `project.ensure` 核实服务仍为 Ready、所有者和配置摘要一致且属于当前项目服务身份时，保留现有 Ready 状态与共享 Core 连接；实际启动或配置变化沿用原启动准入与代次检查。

发布 ready 前，Host 将部署 JSON 和引用的 Skill 树快照到 `<home>/host/launch/<project-id-digest>/`，保留嵌套资源和可执行位。重写后的路径保存在 `inputs.json`，部署与 Skill 路径包含内容摘要。Core 对同一 `id/revision` 保留显式部署的 Skill 根目录，自动发现及刷新不会覆盖该快照；不同 revision 继续按现有发现规则处理。CLI 随后可移除自己的临时部署目录。普通 TOML 保留原路径与既有配置监听行为，配置兼容性与安全重启规则继续生效。各子进程使用提交的 cwd 和环境，Host 不修改进程全局 cwd 或环境。`configHome` 保留调用端的配置、插件与 Hook 根目录，与 Host registry home 独立；Host 仅把 `AREAL_HARNESS_SERVICE_HOME` 指向自身 registry。

`noAutoRestart` 默认为 false。设为 true 时，ensure 不会自动重启已有但不兼容的服务；它仍是显式激活，可以启动已停止项目。自动重连只读取 `host.status`，配置变更需显式重新打开或重启。

`projects.register` 可在项目身份、工作区、数据目录和来源不变时更新 `defaultBinding`。普通登记只修改 Host 项目目录，允许登记忙碌的旧服务。`bindExisting` 默认为 false；兼容命令 `areal service bind` 设为 true，由 Host 核验停止状态与 Store 工作区归属，再提交旧工作区映射和默认登记。失败保留原操作回执。同一来源的导航别名须唯一。若 CLI 的 `projectId` 与另一 GUI 项目的 `legacyProjectId` 重名，即使两个 Store 不同，后到的登记也会在写入工作区映射前以 `aliasConflict` 拒绝，原项目保留。旧版已保存的重名登记和 Store 保持原样。Host 在受影响来源的 Shell 导航和工作台中隔离该别名，拒绝通过它写入，并记录脱敏的 `navigationAliasConflict` 诊断。同一来源的其他项目仍可使用。

## 方法参考

所有方法均可返回 `invalidRequest`、`unsupportedVersion`、`unsupportedCapability`、`unauthorized`、`internalError`。未知方法返回 `methodNotFound`。下表列出额外错误。缺少回执、断连和超时都不证明未受理。

| 方法                | 请求 params                                                                                                      | result                                                                                                      | 额外错误                                                                              | 幂等规则                                                                                                                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hello`             | `protocolVersions:number[]`、`capabilities:string[]`、`authToken:string`                                         | `{version,hostId,generation,capabilities,executableVersion,executableDigest?}`                                                | `versionMismatch`                                                                     | 只读握手。重连后重做，不按可执行版本推断能力。 `executableDigest` 是启动时实际可执行文件的 SHA-256，供桌面升级核对构建身份。                                                                                                                                                       |
| `host.status`       | `{}`                                                                                                             | `{hostId,generation,state,projects:ProjectStatus[],restartPending,stopIntent,capabilities}`                 | 无                                                                                    | 只读快照，不激活项目。                                                                                                                                                                               |
| `host.stopState` | `{}` | `{hostId,generation,state}` | — | 需要 `stopStateV1` 能力。只读本机接入判定。 |
| `host.activity` | `{}` | `{complete,projects:ProjectActivity[],totalActiveTasks}` | 无 | 需要 `activity` 能力。只读观察全部登记项目，不启动或停止 Core。 |
| `host.release` | `{requestId,expectedGeneration}` | `{requestId,generation,state:"armed"}` | `generationMismatch`、`requestConflict` | 需要 `idleReleaseV1`。登记最后一个客户端断开后的按需回收策略；返回不证明后台已退出。 |
| `projects.list`     | `{}`                                                                                                             | `{projects:ProjectRegistration[]}`                                                                          | 无                                                                                    | 只读持久登记，包含已停止项目。                                                                                                                                                                       |
| `projects.register` | `{requestId,expectedGeneration,registration:ProjectRegistration,bindExisting?:boolean}`                          | `{registration,created:boolean}`                                                                            | `projectConflict`、`dataDirConflict`、`defaultBindingConflict`、`migrationConflict`、`aliasConflict`、`sourceNotFound`、`sourceConflict`   | 在 Host 锁下持久化键、规范参数与结果。同键同参数返回原结果，参数变化返回 `requestConflict`。仅本机。                                                                                                 |
| `project.ensure`    | `{requestId,expectedGeneration,projectId,launchInputs?:LaunchInputs,credentials?:object,noAutoRestart?:boolean,resumeScheduling?:boolean}` | `{project:ProjectStatus,service?:Service}`                                                                  | `projectNotFound`、`workspaceMissing`、`configurationConflict`、`migrationBlocked`、`credentialsRequired` | 显式用户激活。定时激活抑制仅在 `resumeScheduling:true` 时解除。同键返回原受理或结果。同一绑定的并发 ensure 收敛到一个服务。只有核验后的 ready Host-owned 服务返回 `service`。`legacyPending` 只返回状态，不声称已接管。 |
| `project.runtimeDrain` | `{requestId,projectId,expectedServiceGeneration,expectedRuntimeEpoch,expectedHostGeneration?,strategy:"ifIdle",timeoutMs}` | `RuntimeDrainReceipt` | `requestConflict`, `generationMismatch` | 仅本机，详见下文。 |
| `project.stop`      | `{requestId,expectedGeneration,projectId,serviceGeneration,strategy:"ifIdle"\|"cancel",suppressScheduling?:boolean}`                         | `StopReceipt`                                                                                               | `projectNotFound`、`generationMismatch`、`requestConflict`                            | drain 前持久化。重复键读取同一操作，不重复 drain。忙碌或结算未知用回执状态表达。                                                                                                                     |
| `host.stop`         | `{requestId,expectedGeneration,strategy:"ifIdle"\|"cancel"}`                                                     | `HostStopReceipt`                                                                                           | `requestConflict`                                                                     | 分发前冻结目标代际并持久化逐项目子操作 ID。重复键返回原汇总，不存在全局事务。                                                                                                                        |
| `host.operation`    | `{requestId}`                                                                                                    | `{operation:ProjectMutationReceipt\|StopReceipt\|RuntimeDrainReceipt\|HostStopReceipt\|UpdateReceipt\|ClientStateReceipt\|null}` | 无                                                                                    | 跨 Host 重启只读核查。`null` 是缺少证据，不授权重放。                                                                                                                                                |
| `host.subscribe`    | `{}`                                                                                                             | `{subscriptionId,generation,sequence:0,status:<host.status result>}`                                        | 无                                                                                    | 每次请求在当前连接建立观察，断连释放，不停止工作。                                                                                                                                                   |
| `host.update`       | `{requestId,expectedGeneration,action:"prepare"\|"apply",targetVersion,strategy?:"ifIdle"\|"cancel"}`            | `UpdateReceipt`                                                                                             | `updateUnavailable`、`invalidUpdateTarget`、`requestConflict`、`generationMismatch`   | `prepare` 登记已在本机安装且验证的目标。`apply` 必须携带 strategy，且目标与准备记录匹配，排空前持久化。回复丢失后只查询。不下载或执行客户端任意路径。                                                |
| `host.updateStatus` | `{}` | `{restartPending,targetVersion,prepareRequestId,operation:UpdateReceipt\|null}` | 无 | 只读当前准备记录与原升级回执；不重新提交排空或重启。 |

`host.stopState` 返回已认证连接的 `hostId`、`generation` 和 `state`。`attachable` 表示可接入，`stopping` 表示当前 Host 正在执行停止或退出，`unsettled` 表示原停止或更新停止预约仍须核对。响应仅含两个 UUID 和状态枚举，读取不刷新项目，也不展开回执。客户端在接入和发布完成前核对同一代际；新停止仍由 Host 在代际锁内重验。旧 Host 只在同代 `host.status` 明确报告 `running`、`stopIntent:false`、`restartPending:false` 且私有停止记录允许接入时放行。

NSH 通过本机认证后的 `hello` 和系统服务安装记录判断 Host 的启动者。外部桌面持有 `appRunId` 时，NSH 只观察停机并在换代后重连。受管服务由服务管理器升级。独立 Host 的空闲重启先持久化原请求、服务目录、Host 身份、代际和 PID，只发送 `ifIdle`。活跃人工浏览页或在途打开、控制命令会返回 `blocked`、`hostBlocked: true`、空项目列表和 `activeBrowserPages`。仅当所有已派发项目均已完成或已拒绝、未派发项目均已拒绝且至少有一个拒绝时，`partial` 才表示已结算拒绝。其余情况继续查原请求。换代前须确认完成回执、原 PID 退出和原代锁释放，随后核对新代身份。

`host.status.state` 为 `running`、`stopping`、`stopped` 或 `crashLoopStopped`。`restartPending` 与 `stopIntent` 均为布尔值。能力是可加性的字符串，包括 `projects`、`activity`、`stopOperations`、`subscriptions`、`updates`、`legacyMigration`，只声明已实现的契约。缺少 `updates` 的 Host 在副作用前拒绝 `host.update`。Host socket 关闭后，本机发现层通过 `areal host operation` 读取持久终态回执，不启动或恢复停止操作。

状态事件为 `{version:1,method:"host.statusChanged",params:{subscriptionId,generation,sequence,status}}`，不带 RPC `id`。sequence 在单订阅内严格递增，每个事件都包含完整快照。代际变化、序号缺口或断流后重新握手并订阅，不持久重放事件，不自动重试写操作。

自动重连只读取 `host.status` 中经验证的现存服务描述，不调用 `project.ensure`，不清除停止意图。需要重新激活时由用户显式打开项目。`ProjectMutationReceipt` 包含 `version:1`、`requestId`、`method:"projects.register"|"project.ensure"`、`hostId`、`generation`、`projectId`、`state`，以及可选 `result` 与 `error`。状态为 `acceptedPending`、`blocked`、`admissionUnknown` 或 `completed`。查询返回原操作结果；旧 ready 结果不证明该服务当前存活，连接前仍核验实时身份。回执不包含凭据值。

Host 为 `project.ensure` 先持久化 `preparing` 和调用来源。迁移排空、重启、提交配置或启动服务前，Host 把目标身份与 `dispatchStarted` 一起原子写入原操作。预检发现已登记目录消失会以 `blocked` 和 `workspaceMissing` 结算，同一 ID 和参数返回原拒绝。派发后失联保留 `admissionUnknown`，只按原操作、owner、服务代际、配置或清理证明核对。Host 启动、激活、查询和停止共用这套规则。旧版无目标记录须能验证原请求摘要、明确的空证据、旧写入顺序、无待处理调度或迁移以及原服务已清理，才能认定未派发。

Host 内部共享 Core 连接的监督器在状态探测暂时失败后，仍按原退避重新探测当前 Host 持有生命周期且启动结果已确定的服务，即使项目的定时激活已被抑制。恢复前重新核验服务身份与 owner；探测不调用 `project.ensure`，不启动新 Core，也不解除停止意图。已停止、失去生命周期持有权、owner 不匹配或启动结果未确定的项目不通过这条重试路径恢复。

Main 每次建立父连接时调用 `host.shellSettings.read`，订阅 `host.shellSettings.changed` 和 `host.notice`，版本不连续时重读快照。

临时环境变量仅使用 `host.sessionEnv.names` 指定的名称，通过 `host.sessionEnv.replace` 传入，随连接释放。

Main 将硬件加速和早期网络策略缓存到 `<userData>/electron-shell-prefs.json`，供 Electron 就绪前及修复模式使用。Host 持有权威设置。

使用原请求身份调用 `lifecycle.read`。原生写入丢失响应时，以原 `commandId` 查询 `native.receipt`，无法确认的结果保留 UNKNOWN。

同一网关连接最多同时接收 4 个未完成的 `attachment.upload`。每个 `uploadId` 绑定原项目、线程、服务代际、云端租约（如适用）、MIME 与文件大小。Core 确认保存后，Host 保留最近 64 份成功回执。重发已确认的末块，或从头重传并核对完整文件摘要，可取回原回执；目标或内容冲突时不能取得回执。交付仍需当前提交授权和原服务身份。健康状态暂不可确认时，Host 可以重新观察原服务，但回执本身不证明服务已就绪。只有确认服务已换代或租约已更换，才释放旧上传占用的名额。

若 Host 未能与 Core 建立连接，或 Core 明确答复已停止受理，本次上传返回 `RESOURCE_UNAVAILABLE`。用户可在服务恢复后重新上传。若中断发生在网关收到末块之前，Host 在原错误上标记 `submissionUnknown:false`，保留云端断连等诊断。此标记只证明该连接和该上传 ID 没有向 Core 派发过附件。

如果附件已经发往 Core，但 Host 没收到可确认的结果，原 `uploadId` 保留 `SUBMISSION_UNKNOWN`，重试不会再次写入 Core。这样不会把其他窗口已释放的附件重新加回线程。显式发起新的上传使用新的 ID；每条连接最多受理 4096 个不同的上传 ID。成功回执淘汰后，重发旧 ID 也不会再次写入；达到身份上限后，新上传需要新连接。连接关闭时释放这些记录。

本机 GUI 和网页通过 `attachment.read` 读取尚无消息条目标识的附件及轨迹原始结果。需要 `gui-write-v1` 与 `manage` 授权。请求携带原执行项目和 Core 代际、`threadId`、`uri` 及从零开始的 `offset`。Core 验证原会话的内容引用，Host 核验摘要并在同一连接内每次返回最多 256 KiB 原始字节，响应中的 `nextOffset` 为空表示读完。已提交消息的媒体继续使用绑定订阅及条目的 `artifact.read`。清单和释放由 Host 定位到原执行项目，释放沿用 Core 回执，归档会话保持只读。

本机网页通过 `worktree.project.add {root}` 登记用户选择的项目目录，需要 `gui-write-v1` 与 `manage` 授权。Host 核对当前 GUI 来源并规范目录，在同一来源重复登记同一路径返回同一 `projectId`。界面收到项目 ID 后刷新 Shell，登记失败时保留当前选择。

GUI 来源的新项目登记由 Host 生成首次 `LaunchInputs`，不等待 Node 写入启动记录；运行中代际继续使用原启动输入；服务停止后的下一次启动从当前 GUI 来源重建工具快照与网络配置，保留普通 MCP 和 hooks，旧生成文件中的退役字段不再送入 Core。首次准备带有绑定项目和输入摘要的只读空闲证明，实际启动准备前持久撤销；缺少证明的既有输入仍按未知启动历史处理。已导入但缺少启动记录的 GUI 项目可从同一来源经校验的启动选项准备；CLI 的首次激活仍须显式提供输入。配置根、执行目录与数据目录独立绑定，凭据值仍经 Host 内存通道注入。默认 Profile 和内置 Skill 来自共享资源，固定清单与摘要校验后物化；用户与项目 Skill 选择复用定时准备的同一物化器，显式外部部署保留自身契约。代理与补充证书使用来源设置，附加 CA 保留原系统信任根。资源、钩子或网络准备失败时，启动输入标记为仅历史模式，不因此开放执行。

项目外目录的 `projectless` 命令与本机附件的 `projectless.command` 共用 Rust Host 所有者。Host 先将原 requestId 和规范目录写入来源的预约文件，再创建目录与登记项目；重复请求只能恢复原目录，不能改绑，已有普通项目目录不能被转成项目外任务。预约与登记跨异步调用串行处理。模型目录复用 Host 的配置与订阅投影，响应不含端点或凭据值。

Electron Main 为每个 WebContents 分配正整数 `windowEpoch`，与本次应用实例的随机 `clientInstanceId` 一起绑定到一次性 `web.ticket`。Host 从认证票据取得这两个字段。Renderer 通过带 `guiOwned: true` 的 `manage.command` 和 `manage.read` 操作终端。已登记的 Thread 决定执行工作区。Host 按窗口和项目独占 Core 连接。启动响应丢失时，用原请求 ID 查询 `processSubmission`。其他窗口可核对已清理的历史回执，不能接管运行中的句柄。

隐藏窗口保留连接。最后一条连接断开后，原窗口可在 30 秒内重领取租约。销毁或退出时，经 Unix 控制连接以原 Host 代际和窗口身份调用 `terminals.settle`。Host 关闭该窗口代际的新准入，等待在途启动完成，同时释放专用连接，再核对 Core 清理回执。只有 `cleanupConfirmed: true` 才能确认成功。取消式 Host 停机仍需独立核对项目退出回执。

显式新建终端可按需唤醒空闲休眠的项目，保留手动停止状态。创建尚未发出时，关闭标签会取消启动。已发出但结果未知时，须先查原请求。

资源入口的 `inspect` 和 `status` 只读当前来源的 Host journal 与 Core 连接，不启动停止的项目。进程只公开可执行文件名；失效连接和不完整观察保留为 unavailable，未决提交公开原线程与等待状态。独立会话创建公开经核对的原请求 ID，诊断据此在原执行项目查询回执。诊断不包含提交参数或草稿。状态读取也能显示停机导入保留的原创建记录。它们只作诊断展示，不加入运行日志或后台活动判断。`status` 省略已退休 Node 后台的客户端数和活动命令数，不用控制连接数或空值冒充这些计数。

远程设置的 `desktop.command(remoteControl)` 直接复用 Host Gateway 状态与控制回执。未启用时读取状态不创建身份或凭据；首次控制才准备身份并交接所有权。旧调用方的未决引用按原来源和回执核对，未知写入不重放，也不阻塞状态读取。配对结果返回 payload，由共享客户端生成二维码。

Cloud 会话由 Rust Host 管理原来源的 `cloud-sessions.json` 绑定，并复用原生提交 journal。Shell 使用 `cloud-session:<sourceId>:<recordId>` 作为逻辑项目下的执行子项目，显式标记 `kind:"cloud"` 与 `cloud.connectionState`（`connected`/`connecting`/`disconnected`/`error`）及脱敏 `lastError`。协商 `sessionOpenAutoV1` 后，`session.open` 支持可选 `mode:"auto"` 与 `reconnect:true`（回环与远程网关均在可取消任务上非阻塞执行，并在端到端预算内结算）：复用已建立的健康 Cloud 租约只需 `observe` 权限，新建或重置租约在回环与远程网关上均要求 `submit` 权限；本地会话由 Host 原子决定实时观察或持久化历史回退；连接断开时客户端保留已读正文为 `stale`（且不投影过期队列与交互），绝不误入本地 `session.openPersisted`。远程授权只继承原来源和逻辑项目的 grant。凭据修订变化使旧观察与媒体失效；没有原创建受理证据的历史记录保持 UNKNOWN，不重新创建。Cloud 连接归 Host 生命周期，Node 投影退出不关闭它。所有回环与远程错误对象保留脱敏的 `stage`、`detail`、`diagnosticId` 与 `retryable`，并写入脱敏 Host 诊断日志，不再把 Cloud 鉴权/过期/超时/网关错误统一压成 `CORE_UNAVAILABLE`。

## 定时项目激活与准备

启动时优先载入非空、有效的默认桌面资料，否则按项目数与对话数之和、最近修改时间选择。未选目录保留原位，切换回执的 `skippedLegacyProfiles` 与 `skippedImportIds` 分别列出其他有效目录和已失效的来源。首次切换前仍可使用 `host cutover-workbench --list` 及 `--source <path> --confirm` 指定来源。

持有 Host、项目和 Relay 排他锁时，启动可从登记重建损坏的清单，或隔离损坏的调度库。备份和审计保存在服务目录的 `recovery/` 中。同一域在健康启动前再次损坏会停止自动修复。`schedules.list` 和 `schedules.subscribe` 的可选字段 `schedulesRecovery` 包含 `backupPath` 和毫秒时间戳 `recoveredAt`。原任务保持暂停。更新遇到活动工作须确认取消。空闲停机已完成但退出卡住时，原进程可在五秒后自行发送 TERM，两秒后复核身份再发送 KILL。安装仍须验证原代退出及锁释放。

Host 负责调度时钟，在 `host/schedules.db` 保存定义、水位、用量与回执。Core 用同一准入门受理运行和取消。仅凭查无回执不能确认取消。

桌面断开后，健康提供方继续支持定时浏览器工具。准备、审批及单次执行始终绑定原 Core 连接、Turn、调用、计划摘要和代次围栏。提供方失联后结算本次运行，后续运行不再发布不可用工具。定时只读 describe 仍按发现处理，显式询问预设下的 describe 走审批流程。

`scheduledActivation` 能力表示 Host 承担定时项目激活。`host.status.projects` 的 `scheduleActivationSuppressed:boolean` 与可选 `scheduleActivationError:string` 是 GUI 的只读投影来源。错误仅包含领域错误码，不公开子进程 stderr 或秘密。

本机 Unix 和不限域桌面连接通过 `schedules.list`、`read`、`subscribe`、`unsubscribe`、`receipt` 读取，项目无需启动。订阅返回基线，收到 `schedules.changed` 后重读，序号不连续或 `viewEpoch` 变化时重订。同前缀的写方法有 `create`、`edit`、`pause`、`resume`、`runNow`、`stop`、`delete`。写入携带 `requestId`、`expectedRevision`（创建为零），停止另带 `expectedRunId`。通过 `status` 识别持久拒绝。手动执行保留下次计划时间。CLI 用 `areal schedule create --global --title ... --objective ... --schedule-file plan.json`，项目任务改用 `--project <ID或路径>`。文件内容为第一版 ScheduleIntent。Host 离线时读写均返回 `HOST_OFFLINE`。

项目任务的 `projectId` 使用 Host 注册 ID，桌面端在界面层转换本地别名。Agent 创建的任务通过 `sourceThreadId` 标识授权来源，每次运行使用独立会话和已保存的模型及参数。绑定会话缺失或注册发生变化时，任务标记为 `orphan`，所有者仍可查看、暂停和删除。配对浏览器和远端设备无权访问定时任务。

用 `schedules.runHistory` 传入 `taskId` 和 `runId`，读取该次运行的公开回答。通用任务使用 `host/global-schedule-sandbox` 下各自的私有目录，不登记为项目，不开放文件、浏览器、MCP 和委派工具。

显式 `project.stop` 在原生命周期请求中持久化定时激活抑制。维护停机传 `suppressScheduling:false`，只跳过新增抑制，不解除已有用户抑制；该字段默认 true。Host 重启、状态读取和普通 `project.ensure` 不解除抑制；显式恢复使用 `resumeScheduling:true`，与启动操作共享项目锁及回执。`host.stop` 保留全局停止意图，不把所有项目改为独立停止。旧 GUI 的 lifecycle 目标抑制通过来源与项目映射导入一次；后续状态由 Host 管理。

GUI 的 `LaunchInputs.schedulePreparation` 显式选择 `managed` 或 `external`。`managed` 携带绝对路径 `resourceStatePath`、`userManagedSkillsRoot`、`projectManagedSkillsRoot`，以及 `projectResourceScope` 和 `defaultProfile:{id,revision}`。Host 按现有用户/项目优先级及启停偏好生成部署，并保留历史 Skill revision。Skill revision 沿用 GUI 的目录、名称与描述摘要；只修改正文或附属文件不会生成新 revision，同一 `id/revision` 继续使用已保留的快照。`external` 只携带可选 `defaultProfile`，使用原部署和 Core 默认配置。CLI 可省略此字段；GUI 缺失准备描述时不推断资源来源。

启动准备核对当前 Task、Run、来源线程、旧独立目录预约和工作区作者记录。固定共享 Scratch 按真实直接子目录保存作者及原创建请求身份，Core 登记根不变；省略 `cwd` 的任务使用原 requestId 的规范 UUID 子目录。恢复须唯一匹配原 Core 创建回执，兄弟目录活动仅在完整有界快照可归属且前后状态一致时放行。资源 profile 变化时，Host 保存原重启请求 ID、MCP 及可信 plugin 连接，确认 `restartSafe` 后执行 drain 和受控重启。重连核对原回执并恢复精确连接后才注册调度宿主。原 Core 回调不返回新代际的 profile；`resume` 保留已冻结的执行配置。GUI 后续启动也合并 Host 已保存的 managed Skill 版本，避免旧 profile 引用丢失。

本机 WebSocket 对业务写入、独立查询、原命令查询与停止请求分别限流。共用 Gateway 方法的通道由 Host Schema 的 `x-lane` 声明。需要原观察会话状态的分页请求（如 `session.body`）沿用串行会话处理。业务写入额度耗尽不占用读取与恢复额度；准入前的容量拒绝返回 `submissionUnknown:false` 和具体队列原因，已受理但结果不明的命令仍只按原 ID 查询。项目状态探测超时保留原执行身份；连接关闭、权威归属变化或服务回执另行确认失效。连接关闭诊断记录项目、代际、连接与原因，不记录凭据。

工作台通过 `manage.read` 的 `server` 操作读取项目 Core 状态。`readReady` 和 `executionReady` 分别表示可读和可执行；`resources` 与 `unresolvedTools` 保留 Core 报告的准备、运行和待清理项目。只有单项任务准备可以带 `preparationId`；聚合计数不能归到某一个请求。`manage.command` 的 `serverDrain` 使用 `ifIdle`：忙时仍拒绝排空，返回的状态必须表明 Core 已停止受理新工作；这并不证明进程已退出或资源已清理完毕。

## 全局活动

`host.activity` 返回全部已登记项目，包括由 CLI 或 TUI 启动且 GUI 尚未连接的项目。`ProjectActivity` 是以下两种结果之一：

- `{projectId,state:"observed",activeTasks,activeTurns,activeGoals,pendingQueueItems,idleAllowed}`。计数来自认证 Core 的 `areal/server/status`。`idleAllowed` 使用 Core 的 `lifecycle.ifIdle.allowed`，不能仅根据任务数推断。
- `{projectId,state:"unavailable"}`。正在迁移或启动、身份不匹配、无法核查锁或清理回执、状态查询失败均保留为不可用，不填零。

尚未启动且没有服务记录、生命期不确定性或占用锁的项目返回空闲零计数。V2 清单已核对登记、保存的启动输入匹配工作区和新数据目录时，迁移后首次启动前也按此规则观察。已停止项目还必须有匹配原代际的清理回执及释放的服务与 Store 锁。查询不创建锁文件、Store 或服务记录，也不清除停止意图。

并发的活动与状态查询共享项目读锁，不因另一个只读查询而报告不可用。启动、停止和凭据切换仍独占项目，期间无法完成的观察保留为不可用。

`complete` 仅在每个项目都可观察时为 true。`totalActiveTasks` 只合计已观察项目的 `activeTasks`，不叠加轮次、目标或队列；不完整时只是已知任务数。结果是逐项目观察，不是跨项目原子快照，不能作为后续停止操作的授权。停止仍由 `host.stop` 在执行时核查。

`host.release` 的原请求回执只证明回收策略已登记。Host 在最后一个认证客户端断开、所有项目可安全空闲停止、没有启用定时任务、远程接入、自启服务和在途凭据或工作台操作后，使用独立的原停止请求完成清理。新 GUI 的票据或后台启动会撤销尚未执行的退出策略。活动工作继续运行，UNKNOWN 不取消、不重放。项目连续空闲十五分钟时单独按 `ifIdle` 休眠，不改变调度启停意图；已登记退出且客户端与工作台写入均释放后，空闲项目立即进入该回收流程。Host 每三十秒检查 published 目录，在下一次触发前一分钟内唤醒项目；Core 仍负责触发准入、错过处理与 Run 去重。即将到期、尚未结算或目录不完整的任务阻止休眠，未来计划只保留 Host。

## 停止回执与部分结算

本机 Relay 纳入 `HostStopReceipt.localRelay` 的结算。该字段的 `state` 为 `acceptedPending`、`settlementIncomplete` 或 `completed`；后者要求服务关闭、受监督子进程退出并释放 writer 锁。项目全部完成仍不足以结算尚未退出的 Relay。旧回执缺少此字段时保留原语义。

Host 换代后，没有原子进程退出证明的未完成 Relay 目标保持 `settlementIncomplete`。新 Host 没有子进程句柄或观察到锁已释放，均不构成原请求成功结算；已经持久化的 `completed` 保留。

`StopReceipt` 包含 `version:1`、`requestId`、`projectId`、`serviceId`、`serviceGeneration`、`strategy`、`state`，以及可选 `message`、`lifecycle`。状态沿用既有服务停止语义，即 `acceptedPending`、`blocked`、`admissionUnknown`、`settlementIncomplete`、`completed`。

`HostStopReceipt` 包含 `version:1`、`requestId`、`hostId`、`generation`、`strategy`、`state`、`projects:StopTarget[]`。`StopTarget` 包含 `projectId`、`serviceId`、`serviceGeneration`、子操作 `requestId`、`dispatch:"notStarted"|"started"` 和可选 `receipt:StopReceipt`。`notStarted` 只表示 Host 尚未下发，不能伪装 Core 已受理。Host 在发送前持久化 `started`；崩溃后没有下层回执时按 UNKNOWN 对账，不假定未发送。汇总状态为 `acceptedPending`、`blocked`、`partial`、`admissionUnknown`、`settlementIncomplete` 或 `completed`。`partial` 表示至少一个目标完成且至少一个未完成；每个目标保留精确状态。`completed` 要求所有目标完成，且 Host 退出交接已持久化。已知忙碌拒绝为 `blocked`，不算 UNKNOWN。`admissionUnknown` 表示尚不能判定受理。UNKNOWN 只能用原 ID 查询，不能重放或自动改成新请求。

切换后，Host 按已提交的项目映射核对旧代多项目停机的每个相关目标。新旧服务的启动锁、服务锁和 Store 锁均可独占，且没有存活进程或冲突中的生命周期操作时，才解除该目标对当前项目的准入限制。原停机回执仍为 UNKNOWN。

全局退出先封闭新准入，再持项目锁检查原操作和当前资源。旧代启动的目标身份和配置证据必须匹配，启动锁、服务锁和 Store 锁均须空闲，且没有活跃写端或迁移。已发布的服务须有 Runtime 清理证明。首次派发且无前代服务时，只有在安全目录中确认服务描述与控制套接字均不存在，没有待定调度意图，并能证明该请求未获启动授权或对应服务已退出且完整清理，才可在锁内持久写入 `host/retirements/` 下的 `retiredForHostStop` 审计。同一项目的多条判定共用一组锁。全部目标通过核验后，同一停止的多条判定在一个文件的 `retirements` 数组内原子提交。仅本次停止可排除该目标，下次必须重验。缺少子树证明时保留 `cleanupUnconfirmed` 并阻断退出。原 `admissionUnknown` 保留，禁止重放。协商本地 `stopBlockersV1` 的客户端收到持久的预检拒绝时，`state` 为 `blocked`，`hostBlocked` 为 true，`projects` 为空。顶层 `requestId` 属于新停止，`blocker` 包含原操作的 `projectId`、`method`、`blockerRequestId`、`generation` 和 `stage`。原阶段不可考时返回 `unknown`。用新 ID 查询原停止拒绝，用阻塞 ID 核对原项目操作。未协商的连接仍收到 `admissionUnknown` 错误，并将该停止 ID 查询为 null。

同时协商 `stopBlockersV1` 和 `stopDiagnosticsV1` 后，`host.stop` 与原 `host.operation` 的停止回执可附带 `stopDiagnostic`。其中 `category` 区分 `activeWork`、`unresolvedStartup`、`missingCleanupProof`、`globalStopPending` 和 `legacyUnknown`。诊断保留 `blockerRequestId`、`generation`、`method`、`phase`，适用时带 `projectId`、`projectLabel` 或 `missingProofCategory`。仅未结算的停止使用 `globalStopPending`。旧端缺少诊断时，未结算的停止保留原停止 ID 和代际，已结算的拒绝按未知原因处理。

Host 启动时从 `operations` 重建请求和项目、服务、数据目录、工作树的反向索引，原账写入后同步更新。超过 24 小时的未结算操作仅在后台退避核查，最长间隔 15 分钟，保留原账及受保护引用。显式启动、停止和查询仍查原始记录。创建会话、发送与查询命令先恢复原命令关联，再为新写入核对资源冲突，数据目录和工作树别名也参与检查。定时唤醒先在项目写锁内核对原操作，再判断能否准入。索引失配时重建，无法确认读取成功时返回读取错误，全局归属不明仍阻断。

停止准入在等待项目锁前保存策略与准备标记。原请求查询只有取得停止锁并证明未派发任何目标后，才把中断准备结算为拒绝；字段缺失的旧回执只从身份完全匹配的停止快照补全，快照缺失或不匹配仍保持未确认。恢复不会重放停止。

Host 在排空前保存并 fsync 汇总目标集合与各子操作身份。停止意图禁止停止过程中的新激活。Core drain 仍负责权威空闲检查、取消与结算。Host 在冻结项目准入后取得目标集合，不承诺跨 Core 原子 drain。一个项目可能已结算，另一个才报告忙碌；Host 保持可查询并返回部分结果。空闲停止被拒绝后，只有所有已受理目标核查完成才可解除激活屏障。显式 Host 停止成功后保留耐久停止意图，防止服务管理器重启；后续显式本机启动可清除该意图。

完成要求现有 Runtime 清理证明以及服务锁和 Store 锁释放，或在这些锁下核验后继代际。PID 退出和 socket 消失不足以证明。回执位于私有 home 中，不随代际清理。Host 核对原回执并解除停止屏障后，客户端可显式发起新意图。未结算时继续查询原操作。

`UpdateReceipt` 包含 `version:1`、`requestId`、`hostId`、`generation`、`targetVersion`、`action`、`state`，以及可选 `stopRequestId`、`message`。状态为 `prepared`、`acceptedPending`、`blocked`、`partial`、`admissionUnknown`、`settlementIncomplete` 或 `completed`。apply 沿用逐项目停止回执与证明要求。新 Host 保留稳定 `hostId`、更新 `generation`，并暴露原升级回执。运行中的 Turn 不原地切换二进制。

受控更新支持由原桌面签名团队签署、已登记且清单和摘要匹配的 macOS 暂存运行包。非暂存方式支持当前安装器的版本目录与 Homebrew 同 formula、同 tap/channel 的已安装目标。安装器稳定入口或 `opt/<formula>/bin/areal` 必须已经指向目标，完整 manifest、平台、文件清单、摘要和实际版本均校验通过；开发构建布局返回 `updateUnavailable`。执行前再次校验目标字节，按保存的规范路径执行，避免入口改变后执行另一份文件。

准备登记写入中断后，只查询原准备 ID 补齐本地登记；存在另一个准备指针时，尚未完成的原请求结算为 `blocked`，历史 `prepared` 不回退。未派发停止的 apply 在原调用退出后按原 ID 结算为 `blocked`，不重新执行停止。新 Host 必须完成必要恢复并发布可连接描述符后，才将原 apply 结算为 `completed`。

`apply` 在排空前保存原升级回执、唯一 `stopRequestId` 及派发阶段。只有该原停止请求的 `completed` 证明、当前停止意图及目标身份全部匹配才进行同 PID 受控 exec，保留受管身份与崩溃预算；新 Host 按原请求结算。忙碌的 `ifIdle` 在停止受理前返回 `blocked`。GUI 显式重启暂存运行包前会提示中断所有客户端的工作，确认后按 `cancel` 提交。桌面安装更新需要停服时使用 `ifIdle`。CLI 的 `cancel` 需要显式 `--confirm-cancel`，并先核对原 `prepared` 回执、目标版本及代际；不以旧失败的 apply 重放取消。GUI 将原升级请求身份写入现有控制引用；回复丢失后只按同 `hostId`、原 ID 与原代际核查，`null` 保持 UNKNOWN。登录开关读取真实安装状态；卸载先结算原停止，再以 `--stopped-only` 注销，遇到新启动的 Host 则拒绝。

## 项目登记与迁移

CLI 提供显式 `projectId` 时按该 ID 解析。否则先按规范工作区和显式 `dataDir` 匹配，再选择唯一默认绑定。存在多个候选且没有唯一默认项时返回 `projectAmbiguous` 与候选 ID，不能按显示名、目录顺序或首条登记选择。同一工作区、不同数据目录保留独立项目。同一规范 dataDir 不得产生第二写者。不兼容绑定返回 `dataDirConflict`。

Host 持久保存已发布的 `(profile,legacyProjectId) -> projectId` 映射、Worktree 关联和默认绑定。Remote 授权与原请求沿同一映射定位。工作区缺失时保留项目身份与只读历史，新执行仍要求有效工作区。

本版本已停止自动迁入 Host 启用前的 GUI 项目、提交日志、Remote 身份和凭据。没有 Host 登记的旧目录不能作为全新来源打开。请保留原目录和备份，另行离线处理。桌面端不会解密、覆盖或删除原文件。

旧无 owner 服务有活动任务时保持 `legacyPending`，原连接继续。迁移先空闲排空或显式授权取消，再核查持久停止回执、清理证明和锁，最后启动新的 Host-owned generation。修改登记元数据不能转交管道或进程所有权。旧 GUI-owned 服务同样要求原生命周期 owner 排空并结算后再替换。

Host 监督身份与 Remote Noise 身份相互独立。保留原设备 pin、授权、撤销记录和 journal 关联，不能合并不同的 Noise 身份。

## 提交 journal 与 Remote 接口

仅允许已认证的本机客户端调用。Host 通过自身目录确定项目身份。

| 方法               | 请求 params                                                                   | result                                                                            |
| ------------------ | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `journal.read`     | `{projectId}`                                                                 | `{projectId,revision,sha256,byteLength,snapshotPath}`。固定私有槽位中的完整快照。 |
| `journal.prepare`  | `{requestId,expectedGeneration,projectId,expectedRevision,sha256,byteLength}` | `{requestId,state:"prepared",slotId,writePath}` 或 blocked 回执。                 |
| `journal.commit`   | `{requestId,expectedGeneration,slotId}`                                       | 原提交的 completed 或 blocked 回执。必须使用 prepare 的连接与 requestId。         |
| `remote.read`      | `{}`                                                                          | `{revision,sourceId,config,owner?}`。`owner` 为 `legacy` 或 `native`；包含秘密的配置只返回可信本机连接。 |
| `remote.acquire`   | `{sourceId}`                                                                  | `{leaseId,sourceId}`。执行租约绑定当前连接，断连释放。                            |
| `remote.replace`   | `{requestId,expectedGeneration,expectedRevision,sourceId,config}`             | 持久替换回执，以 revision 校验写入冲突。执行租约不限制本机配置写入。              |

每个 journal 范围（项目、工作台命令、任务）的待决与已结算记录合计上限 4096 条，满额拒绝新准入。超过 3072 条时，Host 在读取或写入快照时按结算时间从旧到新回收已结算回执，降到 2048 条；结算不满 24 小时、仍被待决记录引用，或作为 Goal 控制授权依据的 `goalCreate` 回执不回收。回收后的 `commandId` 重新提交会被当作新命令，因此客户端只应在 24 小时内用原 ID 恢复。

历史登记和发布记录继续存放在 `host/imports`。Host 复核原提交摘要（含已有的 `priorBootAdoptions`）或逐项发布证明。未发布项目仍保留项目 ID 和 Store 占用，禁止激活、访问 journal 和调度，包括复用 CLI 登记的项目。已发布的其他项目仍可使用。

Host 或项目监督进程崩溃后，`project.ensure` 等待该项目的执行租约和 Store 写锁释放。其他项目可同时启动。启动方在 `start.lock` 内复核原服务身份，再启动后继。恢复保留用户显式暂停的调度意图。服务不可用或 owner 已换代时，冷读历史继续避开 SQLite WAL。

GUI 初始化或重连 Host 后，为 `ready` 的外来项目建立只观察连接并加载会话目录。发现项目不启动已停止的 Core，也不覆盖 CLI 的配置。同代际重发现保留正在建立的观察连接。历史配置解码接受 Core 的 `automaticSessionName` 字段；GUI 创建命令的输入字段限制不因此扩展。

凭据引用保留已撤销的槽。Host 仅用已确认的历史回执初始化尚未物化的槽，当前 Vault 版本与撤销优先。缺少原槽回执时读写返回 `migrationPending`，不能使用环境变量代替，其他槽仍可独立使用。后台读取不触发系统授权弹窗。

原来源的退役证明仍用于订阅接管。证明不全时保持阻塞。重连不会重放秘密写入或推进退役计划。

没有已导入或新建 Remote 配置时，`remote.read` 返回 `{revision:0,sourceId:null,config:null}`，不访问密钥库。已发布来源可用 `expectedRevision:0` 首次写入；一旦存在 Noise identity，后续替换不能改变它。首次写入未决时，原来源仍占用该身份，其他来源不能覆盖。授权范围包含该来源的原别名、新 GUI 登记和其他 Host 项目的稳定本地别名。GUI 的 Gateway 使用独立租约连接，连接失效关闭入口，迟到的 Direct listener 也会关闭。

### Rust Gateway 交接

网关预算拒绝通过既有 stderr 写入固定字段的 `gateway.budget_exceeded` JSON 诊断；客户端启动的共享 Host 将 stderr 保存到私有 `<Host home>/host.log`。每个连接的请求数和写入预算拒绝各只记录首次。记录包含拒绝类型、准入时的窗口经过毫秒数、请求计数、写入令牌账面余额、白名单方法名、传输类型和内部连接及网关代际标识；请求数拒绝发生在写入令牌刷新之前。未知方法记为 null，不记录请求参数或请求 ID。日志写入失败不改变请求响应。这些本机记录不自动进入 GUI 反馈导出。

原生 Gateway 复用同一 Noise 身份、grants、Remote revision 与 Host journal。旧执行者先关闭入口、排空已接受的工作并释放租约，再提交交接；Host 在现有状态所有者中原子核对来源、revision 和无租约条件并保存原回执。持久交接后，`remote.acquire` 与通用 `remote.replace` 返回 `nativeGatewayOwned`；设置写入只经过原生 owner。原生入口启动失败时报告不可用，不恢复旧 JS 执行者。客户端以 `remoteGatewayV1` 能力决定是否使用原生 GUI 门面，不能按版本号推断。

| 方法 | 参数 | 结果 |
| --- | --- | --- |
| `remote.gateway.handoff` | `{requestId,expectedGeneration,sourceId,expectedRevision,assetRoot?}` | 包含原 `hostId`、`generation`、`sourceId`、`revision` 的 `completed` 交接回执。 |
| `remote.gateway.status` | `{}` | 原生 owner 的连接与可用状态，不含秘密。 |
| `remote.gateway.state` | `{sourceId}` | 既有 GUI `RemoteStatus` 投影，不返回私钥、Relay capability 或 push token。 |
| `remote.gateway.subscribe` | `{sourceId}` | `{subscriptionId,generation,sequence:0,state:RemoteStatus}`；在同一认证连接上建立来源状态订阅。 |
| `remote.gateway.control` | `{requestId,expectedGeneration,sourceId,request,assetRoot?}` | 沿用本机 `RemoteRequest` 与响应形状；配对二维码由 GUI Main 生成。 |
| `remote.gateway.replace` | `{requestId,expectedGeneration,expectedRevision,sourceId,config}` | 沿用 `remote.replace` 的持久回执与 CAS 语义。 |

本机 Relay 控制沿用 `relayServiceStartLocal`、`relayServiceStopLocal` 及 `relayUse`（含 `origin`）。原请求回执的 `completed` 证明配置意图已保存，不能单独证明监听就绪或子进程退出；实际阶段读取 `RemoteStatus.relayService.local`。`relayUse` 只选择已登记 profile，本机 profile 必须已由 Host 运行，外部 profile 仍要求 HTTPS。包内运行时不可用时报告启动失败，不查找系统 Node。Host 在 `writer.lock` 内核验原来源标记，持久占住原桌面、服务及管理写者的锁。完整数据库与接管回执在 `host/local-relay` 落盘后才启动 runner。缺少原库时阻止接管。

本机 Relay 优先使用局域网接口的私有 IPv4 或 IPv6 地址，其次使用 VPN 接口的私有地址。虚拟机和容器网桥不作为配对入口。保存的地址失效后，重新开启内网连接并生成新邀请即可，已有设备身份和授权会保留。

`remote.gateway.subscribe` 需要 `remoteGatewayV1`。初始快照与订阅在同一连接中建立，后续 `remote.gateway.stateChanged` 通知使用 `{version:1,method,params:{subscriptionId,generation,sequence,state}}`，只发送实际状态变化。客户端核对原订阅 ID、Host generation 和连续递增序号后替换投影；缺口或身份变化关闭原连接并重新读取快照。断连即撤销订阅，旧投影不能接收新连接的事件。配对请求和在线状态通过该通道更新 GUI，秘密不进入通知。

Direct 现为纯传输监听器，仅提供 `/remote/socket`（保留原 Host、Origin、准入与 Noise 校验）与 `/health`，`/` 及其他 HTTP 路径返回 404，不再读取 `remote-assets.json` 或提供静态 PWA 资源；可选线字段 `assetRoot` 仍可接受并被忽略。来源的原 GUI 别名由 Migration 映射解析；其他 Host 项目使用稳定 Host 别名，不因另一个 profile 复用旧 ID 而扩大授权。

控制请求复用原 Remote 回执目录，以 `controlDigest` 绑定原设置请求。该值使用当前 Host generation 的既有认证 token 做 HMAC，按方法、来源与 requestId 分域，并绑定规范化请求字节；认证 key 只留在 Host 与已认证本机 Main 客户端，不返回 Renderer 或另建密钥存储。临时配对操作的回执标记 `ephemeral:true` 并绑定原 Host 身份，不保存邀请秘密；重启、消费或取消后的查询不重建邀请。GUI 持久保留未确认请求引用，只核查原 ID。`null` 不允许重放。Remote `interaction.respond` 的原生 `requestId` 是交互领域标识；其日志 UUID 不替换该 ID，也不产生独立的 `areal/request/read` 受理证明。回复不确定时保留 journal UNKNOWN，交互当前状态作为单独观察，不据此推定本命令受理。支持原生请求回执的其他提交方法仍按原 ID 核查。

`interaction.respond` 的允许操作须完成原内容审阅；其预检发现审批摘要变化或原目标不存在时返回 `TARGET_CHANGED`。Core 声明 `interactionRead` 时，`attention.read`（已纳入 Cloud 虚拟项目白名单并受 `bound_thread` 约束）、`interaction.respond` 预检及回执观测均改用 Core 点查分页 `areal/interaction/read`（以 `bodyVersion` 绑定 `reviewToken`），绕开整表 4 MiB 上限；旧 Core 自动回退 `areal/interaction/list`。问答须覆盖当前问题的全部且仅有的键，保留原选项与自由文本规则，每个答案最多 4096 UTF-8 字节。`deny` 可直接提交精确原 thread、Turn、交互 ID 与摘要，由 Core 原子核对目标、类型、状态、到期时间和摘要；它不依赖完整交互列表的读取预算。Core 明确拒绝与未收到结果分别保留 rejected 和 UNKNOWN，不据当前状态补造受理。

只读路径（`session.open`、`session.openPersisted`、`session.watch`、`session.history`、`artifact.read`、`attention.read` 及 `session.invalidated`）透传 Core 确定性读取错误码 `HISTORY_BUDGET_TOO_SMALL`、`HISTORY_ITEM_CHANGED`、`HISTORY_CURSOR_STALE` 与读取响应的 `RESPONSE_TOO_LARGE`（保留 `retryable` 与 `coreError`），不再误包成 `CORE_UNAVAILABLE` 或 `PERSISTED_HISTORY_UNAVAILABLE`。

空参数的 `session.create` 创建普通 `ask` 会话。新会话沿用同项目保存的默认 Profile：外部部署使用保存的引用，managed 部署只选择保存目录中唯一且具有对应 base 的 `resources-` 派生版本，并核对同一 Core 目录已加载该不可变引用；缺失、歧义或尚未加载时拒绝，不生成资源或刷新目录。默认 Profile 引用 Workflow 时，保留 `UNSUPPORTED_PROFILE` 拒绝。请求将原手机命令绑定到 Core 的 `areal/thread/start`、原 `creationAdmission` 与创建受理回执；结果不确定时只核查该原请求。恢复仅在 serviceId、principal identity 与持久 journalEpoch 相同时跨 Core 代际查询，读取前核对当前绑定，结算前复核完整连接范围与授权。匹配的 completed 回执结算 accepted；没有任何回执时，仅原 requestId、方法、身份、journalEpoch、coreInstanceId 全部一致的 `creationAdmission.notAdmitted` 负证明，且当前 Core instance 已不同，才能结算 rejected。缺失或冲突的证据继续 UNKNOWN，恢复不重新创建会话。同一 peer 的两个连接重叠提交同一个 `commandId`，在最后一次前置异步读取后重新核对 journal，复用同一原操作。`interaction.respond` 同样在读取当前交互后核对原操作，副本不另行提交审批。

配对 Host 声明 `ready.sessionCreateFirstMessage` 时，手机可通过 `session.create` 提交 `firstMessage: {text, model?, parameters?, options?}`，按设备授权选择模型、推理强度与权限预设。Core 将新 Thread 和首个 Turn 一起持久化。已受理回执包含 `threadId` 与 `turnId`。回复丢失后，使用原命令 ID 查询 `command.read`。查不到回执时保留未决状态。

`project.activate` 只需目标项目的 `submit` 权限，接受空 `params` 与仅含 `projectId` 的 `context`。Host 用保存的可信启动输入唤醒执行实例，复用原 `project.ensure` 生命周期与回执；客户端断开后，Host 继续结算已受理的原启动。已有未决启动只核对原请求，不新建或重放。结果为 `{projectId,state:"ready"|"pending"|"blocked",activationId?,serviceGeneration?,reason?}`，`ready` 同时等待共享 Core 连接就绪。该操作可按需唤醒已停止项目，不提交消息，也不解除定时调度抑制；消息在重新读取实时会话后走独立的原提交回执，启动待确认不能被当成消息已受理。

协商 `activationErrorV1` 的连接在 `project.activate` 和桌面 `connect` 收到确定的启动阻塞时，可获得 `error.code`，取值为 `credentialHostRestartRequired`、`storageLocked`、`storageAuthorizationRequired`、`migrationBlocked` 或 `workspaceMissing`。只有显式恢复调度才解除暂停。

`project.models` 是仅需 `observe` 的只读方法，接受空 `params` 和仅含 `projectId` 的 `context`。返回 `{projectId,gatewayGeneration,grantRevision,serviceGeneration,models}`，最多 200 项、128 KiB；每项公开模型身份、名称、参数、能力、默认选择与凭据可用性；不公开端点、凭据引用或密钥。在线项目立即返回原连接已核验的内存目录；首次读取或模型目录版本变化时先返回 Host 本地配置目录，尚未核验的可用性保持 checking。共享 Core 连接在后台补齐模型、能力和配置档，仅原连接、代际及目录版本仍匹配时发布，并推进 `modelCatalogRevision` 触发客户端重读；读取失败在原连接内延迟重查，断连即取消。普通模型来自当前 Core 已应用目录；ChatGPT 名称、模型与可用性来自同一 source 的 Host 订阅 owner。仅已认证且目录 `checking` 时，补入当前 Core 的 `lastAcceptedModel` 和本连接已经观察的当前会话配置；候选省略 `available`，不宣称可用。此集合不恢复旧 GUI 曾加载的全部会话或跨项目历史偏好。读取前后核对授权、Gateway/Core 代际、共享连接和订阅目录；已停止项目直接解析 Host 保存的启动配置返回脱敏目录，不启动 Node 或 Core，不读取钥匙串；此时省略 `serviceGeneration` 和实时 `features`，安全存储凭据只标为检查中。变化返回 `RESYNC_REQUIRED`。读取不启动项目、不创建会话或观察订阅，也不要求 Core 刷新执行目录；旧 Host 不声明该方法。 `session.open` 和 `session.updated` 的 `snapshot.models` 复用后台核验的目录和公开字段投影，不额外等待 Core 模型读取；尚无核验缓存且本地模型配置损坏时，只省略候选模型，不阻塞历史正文，模型设置页仍报告配置错误。候选取自本次已观察的会话配置；发布前再次核对原观察连接，完整快照（含目录）仍受 192 KiB 限制。

协商 `gui-write-v1` 的配对设备可用 `session.create` 提交普通草稿，携带 `requestId`、`model`、`profile`、Core 模型参数 `parameters` 和 `options`。Host 将草稿绑定到原 `commandId`，并单独分配 Core 请求 ID。`options` 只允许 `permissionPreset`、`readOnly`、`appendInstructions` 及空的 `approvalTools` 和 `preapprovedTools`。创建需要 `submit`，`autoReview` 还需要 `answer`，`fullAccess` 还需要 `manage` 或 `answer` 以及 Core 支持。`worktree` 和 `browserEnabled` 仅限本机。新建请求必须携带 `context.serviceGeneration`，缺失或过期时返回 `RESYNC_REQUIRED`。

本机协商 `gui-write-v1` 且绑定 GUI 来源后，`session.create` 接受原桌面 `requestId/parameters/options/profile/model/worktree/browserEnabled`。Host 先在独立工作台命令 scope 保存完整原请求，再调用原 worktree 创建流程；Host 在项目原生 journal 保存 typed Core 请求，同一 requestId 不变；不先创建再配置。`command.read` 只读原创建记录，未完成保持 UNKNOWN；完成回执的 `result.executionProjectId` 是 Host 登记的执行项目 ID。该入口的 `project.models` 读取共享连接后台核验的 Core 模型与配置档、已保存的默认配置，附带 `profiles/defaultProfile/lastAcceptedModel`、模型参数、能力和 `features`（按 Core 公开声明的方法与功能投影出界面入口，如侧边聊天、预测、进程；不据此授权），不公开 provider 端点或凭据；未协商客户端保留精简目录与空创建参数。`session.control` 的 `steer` 同样保留附件、引用与 MCP 内容。

**待发送协议**　Remote 和可写本机 WebSocket 客户端同时声明 `gui-read-v1`、`gui-write-v1` 和 `deferredSendV1` 后可协商待发送能力。未协商时，Host 对 `session.sendDeferred` 和 `command.cancel` 返回 `CAPABILITY_UNAVAILABLE`，在准入前拒绝，不写入命令记录、不派发、不推送。拒绝响应原样返回有效的 `commandId` 和 `submissionUnknown: false`。旧端继续使用 `session.send`。

在本机 WebSocket 上，队首的 `session.sendDeferred` 可以在同连接的 `project.activate` 等待启动期间先落盘。激活仍占用写入额度，待发送不能越过排在前面的其他写入。取消继续使用独立的控制通道。

协商启用后，客户端在点击时冻结 UUID `commandId`、逻辑项目 `context.projectId`、`params` 中的 `executionProjectId`、`threadId`、`draftRevision`、正文和已上传的不可变附件引用。可省略 `serviceGeneration`。显式改动使用 `model`、`parameters.reasoningEffort` 和 `options.permissionPreset`。缺少 `expectedConfigRevision` 时须有可核验的 Host 基线或完整选择，不能推断权限。

`attachments` 最多包含 16 个引用。每项必填 `type`（`image`、`audio` 或 `file`）和符合 `^areal://blob/[A-Za-z0-9_-]+$` 的 `url`（最多 256 个字符）。可选字段仅有 `name`（最多 255 个字符）和 `mimeType`（1–128 个可打印 ASCII 字符）。

发送响应、`command.read` 结果和 `command.updated.receipt` 共用回执。查询工作树命令时，即使 `executionProjectId` 不同，配对的 Remote 客户端也须以原主体查询，`context.projectId` 仍填写原授权逻辑项目，`params.commandId` 填写原命令 ID。Host 根据原命令绑定定位执行项目。按执行项目、线程和原命令核对 `receiptSequence` 与落盘时间 `storedAtMs`（Unix 毫秒）。

`preparationPhase` 从持久化后的 `stored` 经 `preparing`、`dispatching` 到 `accepted`，仅此时返回真实的 `turnId` 或 `queueItemId`，二者互斥。`cancelled` 和 `rejected` 表示确定终态。仅 `rejected` 必须携带 `RemoteError` 类型的 `error`，其中包含 `code` 和 `message`。其他阶段禁止携带 `error`。`unknown` 或响应丢失只查原命令，不重发。准备阶段不写 Core 的 `admissionState`。

`command.cancel` 在顶层携带原 `commandId`，沿用原逻辑项目和认证主体，`params` 指定原执行项目和线程。取消在派发前赢得持久化竞态时才返回 `outcome: cancelled`。已越过派发边界则返回 `cancelRequested`，回合或队列项的 `accepted` 回执也可保留 `cancelRequested: true`，不能据此显示已撤销。已有结果如实返回 `accepted`、`rejected` 或 `unknown`。按响应中的原 ID 和回执序号核对，拒绝取消请求不会改变原发送结果。

`session.send` 沿用 `{threadId,expectedConfigRevision,text,enqueue?,expectedTurnId?}`，使用当前项目、Gateway、grant 与 Core 代际的写入 `context`。发布版远端客户端的正文非空，正文上限为 64 KiB。可选字段显式 `null` 非法，省略 `enqueue` 与显式 `false` 的命令语义摘要不同。

Core 声明 `ordinaryTurnSubmit` 时，`session.send` 省略 `enqueue` 或传 `true` 都使用 `areal/turn/submit`。Core 在锁内核对普通归属与配置，空闲且无待处理项时直接启动，否则追加队尾并恢复队列。传入的 `expectedTurnId` 仍参与命令摘要，但不绑定活动轮次。显式 `enqueue: false` 始终使用受保护的 `areal/turn/start`，要求空闲且无待处理项。没有 `ordinaryTurnSubmit` 时，省略该字段按观察到的活动轮次选择启动或排队，显式 `true` 必须为受保护的 `areal/turn/enqueue` 提供匹配活动轮次的 `expectedTurnId`。空闲但有待处理项时，显式 `false` 在准入前返回 `TARGET_CHANGED` 与 `submissionUnknown: false`。忙碌、目标变化与不支持的 Workflow profile 分别保留 `TURN_BUSY`、`TARGET_CHANGED`、`UNSUPPORTED_PROFILE` 语义。 Core 在展开附件和上下文后拒绝超过 1 MiB 的输入时，原命令回执返回 `INPUT_LIMIT_EXCEEDED`；这与并发容量不足不同。

`session.control` 的 `queueSteer` 和桌面 `queueEdit` 的 `steer` 都使用 `areal/queue/steer`。可指定确切的活动轮次 ID，或传 `expectedTurnId: "idle"` 在空闲线程启动选中的待处理项。空闲目标要求 Core 同时声明该方法和 `features.idleQueueSteer=true`，否则 Host 在准入前返回 `CORE_INCOMPATIBLE`。两种目标均要求当前队列版本，成功后恢复剩余队列。重排保留暂停状态。空闲跳队的 `session.control` 回执保留 `turnId`、`receipt.queueItemId` 和 `receipt.queueRevision`。空闲跳队结果未决时，工具挂载和新发送受 `SUBMISSION_UNKNOWN` 保护。绑定旧轮次的跳队在观察确认该轮次不再活动后允许普通发送，原回执仍保持未决。

`session.control` 支持 `configure`、`goalCreate/goalPause/goalResume/goalClear`、`queueUpdate/queueRemove/queueReorder/queuePause/queueResume/queueSteer` 和 `steer`，参数为 `{threadId,operation,expectedRevision,values}`，使用同样的写入 `context` 与 `submit` 授权。其中 `configure` 的 `values` 仅接受 `model`、仅含 `reasoningEffort` 的 `parameters`，及原 Remote 白名单 `options`。Host 核对普通会话、空闲轮次及预期配置 revision，并从同一 Core 的权威 `thread/inspect` 配置合并参数和选项，保留 Fast 等未改字段；Core 原子核对配置 revision。新命令摘要使用固定外层字段顺序与按键排序的 `values`，不依赖客户端 JSON 属性顺序；原操作写入现有 journal 后只派发一次。重复命令与 `command.read` 读取原结果，丢回复仅核查同存储、同 principal 与原 typed 摘要的 Core 回执。旧 JS configure 的原 `command.read` 保留原 semanticDigest；旧 pending 仅在已提交 source/migration/project/dataDir 与原 typed Core 回执一致时结算，不重新配置或补造派发绑定。手机恢复只查询原命令，不重新提交旧控制。目标控制除原生根会话条件外，还要求当前 Goal 来自同 Host、设备、项目的 accepted `goalCreate` 回执；观察投影与准入使用同一 journal 归属。队列编辑保留原队列 revision 和项目身份，拒绝改写有附件或已截断的排队正文。直接 `steer` 绑定确切活动 Turn，成功后用 `turnId` 和 `receipt.messageId` 标识该轮和本次追加的用户消息。Goal 与 queueSteer 使用原 typed Core 摘要，普通队列编辑使用去掉 requestId 的 management 摘要；旧 pending 同样只读相应原回执，保留 goalCreate 的 goalId/revision。`steer` 沿旧映射不添加原生 requestId，仅明确 Core 回答可结算；丢回复保持 UNKNOWN，原命令查询和副本都不再次追加输入。

| operation | values | expectedRevision |
| --- | --- | --- |
| configure | model?（显式 null 清除模型覆盖）, parameters?, options? | 当前配置 revision |
| goalCreate | objective, inferLimits? | 当前 Goal revision |
| goalPause / goalResume / goalClear | goalId | 当前 Goal revision |
| queueUpdate | queueItemId, text | 当前队列 revision |
| queueRemove | queueItemId | 客户端观察到的队列 revision，允许已过期 |
| queueReorder | queueItemIds | 当前队列 revision |
| queuePause / queueResume | 空对象 | 客户端观察到的队列 revision，允许已过期 |
| queueSteer | queueItemId, expectedTurnId (`idleQueueSteer` → `"idle"`) | 当前队列 revision |
| steer | text, expectedTurnId；gui-write 下还可带 attachments、conversationQuotes、mcpContent、contextParts | 保留非负安全整数输入，Core 依据确切 Turn 判定 |

`review.read` 的历史文件 diff 仅使用同一已完成 Turn/Item 中已确认成功的 Runtime 原生文件结果，核对路径、完整 before/after 字节及 SHA-256 链。它在隔离临时目录生成 Git hunks；当前工作区后续编辑不参与重建，临时路径不进入响应。缺少完整历史或确认来源时返回 `diff.state:unavailable`，不使用当前磁盘内容补齐。

`review.read` 首页面包含最多 16 个原生媒体引用；`artifactRef` 是绑定原 Thread/Turn/Item、连接、grant、Gateway 和 Core scope 的认证不透明选择器。`artifact.read` 要求 `review` 及 `{artifactRef,offset,length}`，重新核对原媒体，只读取获权 Core blob，校验完整长度与 SHA-256，每次返回最多 48 KiB 的 base64 分片。图片最多 16 MiB，沿用静态 PNG/JPEG/GIF/WebP 的 raster 预算。不接受任意 URL 或文件路径，不启动项目；连接或授权变化使原引用失效。

`task.read` 只读取原 `{taskId,runId?}`，分别投影暂停可用性、当前 Run/revision 和 worker 结算状态，不证明命令受理。`task.pause` 要求 `pauseTask`、原 `{taskId,expectedRunId,expectedRevision}` 和正常写入 context；Core 原子核对该 Run 与版本，accepted 暂停回执不代表 worker 已清理。`task.question.read` 接受 `{taskId,runId,questionId}`，只读该 Task 和独立 Channel，不打开或替换前台会话观察；最多读取八页、每页 100 条、累计 4 MiB，完整题目最多八题、32 KiB。`task.question.reply` 要求 `answer`、同一目标与 `answers`：键和选项对应原问题，每个 UTF-8 答案非空且最多 4096 字节，问题仍待回复、未过期且 Run 未终结。暂停的 Task 仍可回复原问题；回复不恢复 Task 或新建 Run。

两种写入在派发一次 Core 请求前持久化原命令关联。暂停使用 typed `TaskControl`，回复使用 typed `ChannelReply`。结果不确定时，以原 requestId、不带 thread scope 读取原 Task 回执，核对 method、typed 摘要、principal、持久存储和 Task 目标。导入的旧 pending 另需已提交的 source/migration/project/dataDir 证明；保留原 Remote semanticDigest，不补造派发绑定。新回复的语义摘要按答案键排序。 旧回复重试遇到原 JSON 键序不同，须核对原 typed pending 参数或已验证的原 Task 回执/证明后才复用结果；本次重试无法核实时返回 UNKNOWN，已保存的 accepted 历史和原 semanticDigest 不变。原回执或来源无法确认时继续 UNKNOWN，不重派；确证同一命令 ID 对应不同内容时返回 `COMMAND_CONFLICT`。保存结果可离线 `command.read`；独立 `observedState` 仅描述当前 Task/问题状态，标注 `provesCommandAdmission:false`，不能从已回答或 worker 已结算推断本操作受理。

`turn.stop` 接受 `{threadId,expectedTurnId}` 与同样的写入 `context`，要求 `interrupt` 授权。Host 核对普通会话及确切活动 Turn，再由 Core 的 `turn/interrupt` 与 `ordinarySession` guard 原子核对原目标。命令先写入现有 journal；同 peer、同 `commandId` 的副本复用原操作。仅明确的 Core 回应确认 accepted 或 rejected；连接丢失继续 UNKNOWN，原 `command.read` 和重复命令都不再次停止。该 Core 方法没有独立受理回执，结果不暴露 `nativeRequestId`，不以 Turn 已结束推断本次停止已受理。项目离线仍可读取已保存的原结果；受理停止不代表 Runtime UNKNOWN 工具已经得到成功结算。

带 gui-write-v1 能力的客户端可以在普通会话的 `session.send` 中传入已安装插件的 `command` 引用，正文可以为空。此时省略 `enqueue` 和 `expectedTurnId`，Core 在同一次原子提交中展开命令并决定直接发送或排队。原命令回执保留对应的 Turn 或队列项 ID。

`session.send` 直接或排队发送时，Host journal 在派发前保存原 `operationId`、typed Core 请求摘要、来源项目/设备/手机 `commandId` 与 Core 存储绑定。同设备并发副本在最后一次前置异步读取后核对原关联，只派发一次；错误分支也以已存在的原关联为准。直接发送的受理结果保留原 `threadId`/`turnId`；排队结果保留原 `receipt.queueItemId`，不猜测将来的 Turn。`command.read` 在项目离线时仍能读取原日志；UNKNOWN 恢复只读原 `areal/request/read`，核对请求、方法、typed 摘要、目标与原存储身份。相同 serviceId、principal identity 与持久 journalEpoch 可跨 Core 代际查询原回执；存储不符、没有回执或证据不完整继续 UNKNOWN，不重新派发。同一会话还有未结算的非控制提交且无对应 outcome 时，即使 Core 当前 idle，新命令也返回 `SUBMISSION_UNKNOWN` 与 `submissionUnknown:true`；精确停止/交互控制按原关联识别，已结算 outcome 优先。会话创建的 outcome 持久化发生 I/O 错误后，只有重读到与原已持久化 pending 完全一致的记录时，才返回原 commandId/operationId 的 `admissionState:"unknown"` 与 `submissionUnknown:true`，不附带受理回执或 Thread。pending 未落盘、重读失败或记录已变化时保留错误，不推断未提交；授权仍在返回前复核。原发送仍在等待回复时，只读查询可显示 `pending`；进程退出不将这项临时等待状态当作受理证明。

`session.create` 和 `session.send` 可在准入前返回明确拒绝。项目未就绪时，Host 只有在按原设备、项目和命令 ID 验证没有日志关联后才返回 `CORE_UNAVAILABLE` 与 `submissionUnknown:false`。过期的请求代际在确认没有原关联时返回 `admissionState:"rejected"` 与 `RESYNC_REQUIRED`。单独查询返回 `notFound` 时仍保持结果未知。

本机客户端查询 `configure` 等 `desktop.command` 提交时，`command.read` 找不到原编号会转入同一 Host 的原请求 `reconcile`。精确核对返回该请求的工作台回执，仅使用原执行工作区的日志与已经就绪的 Core 连接。

原生记录按原 typed 请求摘要和 Core 存储绑定恢复。旧 JS 远程网关写下的远程记录（`nativeDigest` 与 `coreScope` 两字段都缺席）在加载时丢弃，只保留作为长期授权事实的目标创建回执。Host 不再核查或恢复旧格式记录。

`enable` 沿用原 Relay origin、一次性 `code` 与 `confirmed` 输入。非法 origin、无效 code 或缺少必要登记信息在受理前返回 `invalid-origin`、`invalid-code` 或 `enrollment-required`。Host 在唯一 HTTPS `/enroll` POST 前持久化原 `remote.gateway.control` 的 `outcomeUnknown` 回执，绑定来源、Host 身份、代际、原 revision 与 HMAC，不保存登记码。禁用客户端重试和重定向。可证明拒绝授权的 403/429 响应，以及发送阶段明确发生在 TLS 连接建立前的未知签发者、过期或域名不匹配证书错误，结算为原 `blocked` 回执。证书分类仅接受 typed TLS 校验原因，并返回不含凭据的 HTTPS 诊断；其他连接错误不据此认定未受理。断流、超时、异常状态或无法解析的成功响应保持 UNKNOWN。确定成功后，只有当前内存延续可以将同一原 ID 转入既有 Remote CAS/Vault 提交链；不从 UNKNOWN 查询触发另一次登记。GUI 仅按原 ID 核查已确认拒绝；未知结果保留原引用。

`remote.gateway.state` 在 Relay Host 被替换或服务声明的协议/传输预算不可用时，提供白名单诊断，要求用户显式重新启用。其他不可用原因使用通用说明，不回传原始网络错误。重新连接及 ready 状态清除该终态诊断；诊断不改变原重试和代际规则。

`device.push.register` 与 `device.push.unregister` 是无项目 `context` 的设备命令，仍需有效 `observe` 授权，并共用写入速率预算。登记参数为 `{platform:"apns",token,environment:"production"|"development"}`；token 为 64–200 位十六进制，保存为小写。注销参数为空对象。原 `commandId` 是 UUID；加密 Remote 配置中的 `pushCommands` 按设备保存原语义摘要与 `{registered}` 回执，同 ID 不同参数返回 `COMMAND_CONFLICT`，容量为 4096 条。token 更新不改变 grant revision。内部保存操作另按来源、设备与原命令 ID 关联；保存结果未知时返回 `submissionUnknown:true`，只查询原命令，不重新提交。无项目 `context` 的 `command.read({commandId})` 即使项目离线也可返回原设备回执；找不到时为 `notFound` 且 `submissionUnknown:true`。公开快照和错误不包含 token 或内部存储路径。

Relay 的实际 `Ready.push` 决定 `pushSupported` 与连接描述中的 `push` 能力。Host 使用既有 Core 连接扫描审批和问题提醒，完整分页及摘要就绪后建立基线；Core 连接代际改变时重新建立基线。在线设备的提醒被抑制且计入已观察集合，离线后不补发这些历史提醒。离线提醒经原 Relay 通道发送，并在实际出队前重新核对 grant、token、项目映射、Core 连接与 Gateway 代际；帧只含不透明定位 ID、类别、计数和合并 ID，不含正文。Relay 注销通知只移除当前仍匹配的 token，保留轮换后的新 token 和原命令回执。完成提醒绑定原 `session.send` 的受理结果：直接发送只观察原 Turn，排队只从原 queueItemId 的权威条目解析 Turn。新受理后的首份快照已终结时仍发送提醒；历史受理恢复的首份终态快照不补发。观察归现有 Host Core 连接，浏览器关闭不释放该观察；完成提醒只要求 `observe`，审批提醒仍要求 `answer`。终态为 completed 时发送 `turnCompleted`，failed、interrupted、cancelled 时发送 `turnFailed`，每条原命令只有一个固定合并 ID。

### journal 与操作回执

journal 快照为 `{version:1,pending:object[],outcomes:object}`，保留条目内的未知字段。固定文件槽位承载大于 1 MiB 的快照，控制帧仍受传输上限约束。prepare 或 commit 的 CAS 冲突通过 `result.state:"blocked"` 与 `result.error.code:"revisionConflict"` 表达，不是顶层 RPC error。只有该明确冲突允许重读并重新计算修改。断连、超时或未决 commit 只允许查询原 requestId，不重新执行修改 closure 或 Core 派发。

已发布普通项目首次 `journal.read` 或 `journal.prepare` 时，Host 仅在记录缺失时创建 revision 0 的空快照。这也适用于先由 CLI 登记的项目。已有导入数据、revision 与操作回执保留。损坏记录不会被空快照覆盖。未知项目及未提交迁移保留项目在初始化前被拒绝；离线回执查询不初始化 journal。

在线 `host.operation` 与离线 `areal host operation <request-id>` 可查原来源登记、历史交接、journal、Vault 与 Remote 回执。历史未决操作保持 `acceptedPending`。离线查询不启动 Host、不访问 Keychain、不创建或修改目录和记录。

历史 `ClientStateReceipt` 保留原 `requestId`、`method`、`state` 和非秘密结果。历史方法名只标识原回执。

离线查询优先使用已持久化的提交证据，包括原子 journal、vault 槽和 Remote 状态内的最终回执。独立回执文件缺失或仍为 pending 时，已存在的最终证据仍可返回 completed。只写入秘密 entry 而未提交状态的操作保持 acceptedPending，等待在线 owner 核查。未提交 journal slot 保持 prepared，不因离线查询而过期。`null` 始终表示缺少证据，不证明未受理，也不授权重放。Remote 状态在线恢复仍依据原稳定 vault entry 与 revision 核查，不使用新 requestId。

## 本地供应商设置

双方在同用户、已认证的 Unix 连接上协商 `providerSetupV1`。客户端未提供该能力时，严格 v1 握手不增加字段或能力。旧 Host 未回送能力时，客户端停止保存。远程网关和桌面 IPC 不转发这些请求。

- `setup.commit` 接收 `requestId`（规范 UUID）、`expectedGeneration`、`expectedConfigRevision`、`expectedSlotRevision`、`providerId`、`modelId` 和完整 `endpoint`。首次创建默认域槽的预期版本是 0。可选的 `apiKey` 与 `apiKeyEnv` 互斥。前者通过私有连接一次提交，后者仅配置环境变量名。新建免认证供应商可省略两者。保存密钥时可指定已就绪的 `sourceId`，多个来源时必填。
- `setup.receipt` 只接收原 `requestId`。成功的响应带 `requestId`、原 `generation`、`state: completed`、`configRevision`、`slotRevision`。已结算拒绝带 `state: rejected` 和 `code`。证据不足返回 `state: unknown`，未查到操作时没有代际。回执不含秘密。
- 受理前可能返回 `generationMismatch`、`sourceConflict`、`sourceNotFound` 或 `revisionConflict`。重复提交已受理的 ID 返回 `requestConflict`。超时或断连后只查原回执。发布、恢复和作用域见 [ADR 0018](../adr/0018-detached-host-and-unified-vault.md)。

## 固定凭据槽

`credentialVault` 只服务已发布 GUI 来源。槽位为 `{kind:"providerCredential",sourceId,reference}`、`{kind:"subscriptionAccount",sourceId,providerId}` 、`{kind:"subscriptionTransport",sourceId}` 或 `{kind:"cloudAccount",sourceId}`。`reference` 使用原 `AREAL_CREDENTIAL_*` 名称。不同来源的同名引用独立。Cloud 槽把服务地址与 token 保存在同一修订中，设置页只接收地址和是否已配置；连接时 Host 校验目标与原凭据修订，再发布远端 lease。Vault 修订为零且 `cloud.json` 仍含密文时，Host 阻止 Cloud 配置读写。用户确认并归档原文件后可重新配置。Remote 身份仍归 `remote.read/replace`；通过 vault 访问 `remoteIdentity` 返回 `remoteStateRequired`。

| 方法            | 请求 params                                                  | result                                                                                                          |
| --------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `vault.read`    | `{slot,interactionAllowed?}`                                 | `{revision,value}`。已发布来源中尚无值的槽返回 revision 0 与 null。                                             |
| `vault.replace` | `{requestId,expectedGeneration,slot,expectedRevision,value}` | 原写入回执，包含 `requestId`、`method`、`slot`、`previousRevision`、`entryId`、`state`，完成时包含 `revision`。 |

provider 值是非空字符串或 null；subscription 值是完整记录对象或 null。null 是持久撤销值，并增加 revision。原导入回执只初始化尚不存在的槽，不覆盖后续替换或撤销。过期 expectedRevision 在写入前返回顶层 `revisionConflict` 错误，客户端不得重做远端 OAuth refresh。

Host 将供应商 API Key、订阅账户和订阅传输凭据保存在 `host/host.db`，保留原槽修订和操作回执。首次启动时，Host 在后台非交互读取旧条目，每条凭据和迁移标记一起提交。原文件和钥匙串项保留为冷备。无法读取的条目报告 `storageAuthorizationRequired`，不影响保存新凭据。显式调用 `authorizeStorage` 会重试待迁移条目，没有待迁移条目时直接成功。

macOS 的旧凭据导入、Cloud 账户与 Remote 身份仍由独立凭据进程访问钥匙串。凭据进程继承 Host 锁，在系统调用结束前保留所有权。同槽操作串行，按原 ID 查询在途操作只返回原回执。

Remote 授权读取已成功加载、且与持久来源和版本一致的已提交配置；持久化与投影发布处于同一临界区。冷启动尚未加载或状态不匹配时拒绝授权，撤销提交后旧授权立即失效。并发凭据 I/O 不撤销已提交的授权，授权修改仍须安全存储成功。

`credentialVaultNoninteractiveV1` 支持 `interactionAllowed:false`，在本次槽读取的 state、恢复与值读取整条同步路径中禁止安全存储交互；缺省值保留原交互语义。需要交互时返回 `storageLocked`，不当作 null 或已撤销。GUI 初始读取使用该模式；旧 Host 缺少此能力时，将对应槽标为不可用，不退回交互读取。单槽 `storageLocked` 或 `storageMissing` 仅使引用它的 provider 凭据不可用；后续刷新重新核查可恢复的槽。工作台 `providers.read` 的可选 `credentialErrors` 按 provider ID 返回 `storageLocked`，供设置页提示安全存储不可用；不包含凭据或原始诊断。其他传输或协议错误继续向上返回。

Host 项目启动也采用非交互凭据读取。槽不可读时本次启动不注入该凭据，并移除项目内存中的旧值，保留 vault 原状态和恢复回执；模型凭据不可用不会阻止历史读取。

写入先保存非秘密 acceptedPending 回执，再保存稳定 vault entry 并读回验证，最后原子提交槽版本和 completed 回执。恢复根据原 entry 与版本结算；系统存储锁定仍返回 `storageLocked`，不推断为缺失。明确缺失的 entry 可结算为 `blocked/storageWriteNotApplied`。操作回执不含秘密值或秘密的普通哈希。丢失响应只查询原 requestId。

每次激活已导入项目或已提交来源的新 GUI 项目时，Host 从该来源的当前 vault 获取固定 provider 引用。撤销会移除 Host 的旧缓存值，客户端提交的旧值不能覆盖 vault。缺失或歧义 GUI 来源返回错误，不回退到客户端旧值。普通 CLI 项目与非固定引用沿用既有按启动输入提供凭据的方式。GUI 设置与订阅消费者通过这些槽位读取和保存凭据。固定引用 `AREAL_CREDENTIAL_areal_openai` 取该来源 `subscriptionTransport` 的 token；其他环境凭据通过独立的 `project.ensure.credentials` 传入，不写进启动环境快照。撤销不会自动移除已注入运行中 Core 的凭据。

## 原生订阅来源 owner

`subscriptionOwnerV1` 提供按已发布 GUI 来源隔离的账号、OAuth、刷新与本机流式传输。Core 保留模型执行权威，GUI 只消费安全状态与登录 URL。`accountEpoch` 标识账户生存期，独立于 vault revision；普通 token 刷新或保存未激活的新账户不会取消当前账户的流。切换或注销撤销旧 epoch，迟到的刷新和回调不能恢复旧账户。

| 方法 | 参数 | 结果 |
| --- | --- | --- |
| `subscription.read` | `{sourceId}` | 来源 owner、安全账户状态、目录、模型 catalog 与传输 endpoint，不含 OAuth 或 loopback Bearer token。 |
| `subscription.handoff` | `{requestId,expectedGeneration,sourceId,migrationId,expectedAccountRevision,expectedTransportRevision,network}` | 原交接操作回执。校验同一已提交且已退役来源、两个槽 revision 和原端口可绑定后才持久接管。 |
| `subscription.command` | `{requestId,expectedGeneration,sourceId,expectedAccountEpoch,action}` | 原命令回执；后台完成后按原 ID 查询。 |

`subscription.read.owner` 为 `legacy` 或 `nativeV1`，始终包含 `sourceId`、`generation`、`accountRevision` 与 `transportRevision`。原生状态另含 `accountEpoch`、既有账户状态、`accounts`、`catalog` 与 `endpoint`。`login` 中的 `{loginId,authUrl}` 供本机 UI 打开授权流程。`applied` 按 Host projectId 记录 `{accountEpoch,serviceId,generation,connectionId,providerRevision}`；来源已就绪不表示每个 Core 已应用成功。

从未初始化订阅的来源（无 owner、账户与传输 revision 均为零）只读返回 `signed_out`；普通启动和状态读取不创建传输凭据或发起交接。已接管但未登录且没有账户的来源也只读现有状态，不重新配置传输网络。空来源的首次 `subscription.command`（`begin`，无指定账户，epoch 为零）经持久准入、来源退役及双槽零版本核验后初始化传输。已有订阅数据的来源仍需通过 `subscription.handoff` 接管。已有账户恢复与未决原操作的恢复规则不变。

action 为 `begin`（`target:{kind:"current"|"newAccount"|"saved",accountId?}`）、`cancel`（`loginId`）、`select`（`accountId`）、`logout`、`forget`、`refreshCatalog`（`force?`）、`probe`（`model`）或 `configureNetwork`（`network,expectedTransportRevision`）。新账号授权可在 Core 忙碌时保存为未激活账户，保留原流。切换与注销沿用每个原 Core 的实时空闲检查，不承诺跨 Core 原子预留。

`network` 为 `{proxies,extraCaPem,proxyUnavailable}`。`proxies` 仅接收 `HTTP_PROXY`、`http_proxy`、`HTTPS_PROXY`、`https_proxy`、`ALL_PROXY`、`all_proxy`、`NO_PROXY`、`no_proxy` 与 `AREAL_CHATGPT_SYSTEM_PROXY`。这些来源网络输入只保存在加密 transport 槽，不进入状态或普通操作日志。订阅意图同样使用当前 Host 认证 key 的分域 HMAC，操作文件不保存带代理密码等秘密的普通 SHA 摘要。OAuth 和模型目录有请求期限，推理 SSE 沿 Core、来源与账户 epoch 取消，没有覆盖整个推理的全局短时限。

交接前先排空旧来源的活动流、刷新与原槽写入。Host 复用原 token 和端口以保持已有 Core 的 transport 引用；新 Core 的保留凭据引用由 Host 从精确来源解析，GUI 不传回旧秘密。接管后通用 `vault.replace` 对该来源的账户与 transport 槽返回 `subscriptionOwnerRequired`，已受理的原回执仍先于 fence 返回。原生私有 CAS 继续使用原 vault revision、immutable entry 与请求 ID，不另建凭据账本。

交接和命令回执的 `method` 为 `subscription.handoff` 或 `subscription.command`，状态为 `acceptedPending`、`completed` 或 `blocked`，终态带 `result` 或 `error:{code,message}`。丢回复只查询原 `host.operation`；不重做 OAuth exchange、推理 POST 或不确定的 Core 提交。

重启恢复在原交接 marker 的请求 ID 匹配且来源恢复成功时确认交接完成。交接受理前持久关联 `migrationId`、原 transport CAS 请求 ID 与原端口 CAS 请求 ID。缺少 marker 时，Host 只有核验原 Vault 回执、精确槽 revision 和 immutable entry、旧来源退役及原端口绑定后，才继续同一原交接的本地步骤；端口最初为零时同时核验原端口写入链，不重做 OAuth exchange 或推理 POST。证据不全的旧记录继续保留未知及不可用的只读来源投影。

丢失后台任务的原命令以 `blocked/outcomeUnknown` 表示历史效果未知，保留原 `acceptedPending` 回执、身份与恢复证据；它不表示未执行。GUI 保留原请求并展示未知结果，连接与账号读取仍可用，当前状态不能证明旧动作的受理或效果。存在未知请求时不自动交接、配置网络或重发该来源命令。刷新重新查询原操作；已获证明的终态可以解除对应限制，当次只读取来源状态，不附带目录刷新、网络配置或旧动作提交。

## Host 休眠保护

`powerV1` 提供只读 `host.power({sourceId})`，返回 `{enabled,active,error}`。来源必须已提交。Host 读取该来源原 `core_home/library.json` 的 `settings.preventSleep`，默认启用；保存的 `false` 在 GUI 退出后继续生效。GUI 保存原 library 设置后读取此接口确认；不提交任务活动布尔值，也不创建第二份偏好。

Host 仅通过已存在的共享 Core 连接读取 `areal/server/status`。活动 Turn、Goal、上下文压缩或 `running` workgroup 需要保护；未来定时 Task、队列项与持久终端本身不算活动。已有服务的状态暂不可用时保留保护并报告诊断，读取不会启动或重新激活项目。来源偏好按既有项目绑定生效，未绑定 GUI 来源的 CLI 项目使用默认启用策略。

macOS 由 Host 持有 `caffeinate -i -w <HostPID>`，Linux 使用 `systemd-inhibit` 与随 Host 关闭的标准输入租约。没有受保护活动或来源关闭该选项时释放对应保护；正常 Host 停止关闭并等待 helper，Host 崩溃时通过进程或管道生命期释放。helper 不可用只更新保护诊断，不停止 Core 业务。GUI 的通知仍仅在 GUI 在线时通过 Main 显示；此接口不负责手机推送。

## 退出与服务管理器契约

描述发布使用同目录固定的 `.<服务名>.tmp`，以独占创建和私有权限写入、同步后原子替换。同一 home 的安装重试使用相同临时路径，便于按精确路径授权。已有临时文件或链接一律拒绝覆盖；写入或发布失败后的残留保留并报告路径，需核查归属后再清理。创建被拒绝且未留下文件时，可在系统授权后重跑同一安装命令。

`areal host install` 在没有活动 Host 时注册当前 home 的用户级服务；已有 Host 持锁时先拒绝，要求显式停止后再安装。服务名为 `org.areal.host.<home摘要前16位>`，macOS 描述位于用户 `Library/LaunchAgents`，Linux 位于用户配置目录的 `systemd/user`。描述固定可执行入口和两个 Host home 环境变量。安装器或 Homebrew 的稳定 `bin/areal` 符号链接保留为启动入口，不固化它当前指向的版本目录。安装回执保存描述路径及摘要；不覆盖或删除无法与原回执匹配的描述。路径相关的安装错误标明失败阶段和路径，并保留底层原因；服务管理器错误保留其输出。

安装本身保留已有停止意图。普通 `areal host run` 检测到已安装服务时，在原锁内确认显式启动、清除崩溃预算，再请求原管理器任务启动；既有 CLI/GUI 的主动连接启动复用此入口。管理器使用 `areal host run --managed`，该入口及状态读取均不清除停止意图。`areal host uninstall` 先按原 Host 身份执行空闲停止；原停止未确认完成或锁未释放时保留服务登记。退注册只移除该安装回执覆盖的描述，不删除 home、身份或操作回执。

Host 离线时，`areal host status` 读取持久服务状态，标记 `live:false`。尚未结算的活动记录显示 `unavailable`，耗尽预算显示 `crashLoopStopped`；离线视图不证明旧进程或未知操作已完成。版本升级能力仍由 `updates` 单独协商。

`areal host run` 全生命周期持有 `host.lock`。并发竞争的输家在 macOS 退出 0，在 Linux 退出 73，systemd 配置 `RestartPreventExitStatus=73`。正常显式停止退出 0；异常失败退出非零并消耗有界重启预算。macOS 使用 `KeepAlive.SuccessfulExit=false`。持久显式停止意图禁止自动重启，新的显式本机启动可清除它。五分钟最多自动重启五次，退避 1、2、4、8、16 秒；用尽后持久化 `crashLoopStopped`。

Host 崩溃关闭它持有的生命期管道，既有 service-host、launcher、Core、Runtime 清理链仍是权威。后继等待清理证明与旧锁。上述保证仅适用于 Host-owned generation，不适用于 `legacyPending`。注销、关机与休眠不保证可达。安装包、launchd、systemd、真机验收均需独立证据。

仅显式执行非托管的 `areal host run` 可恢复无法解析的私有 `host/service-run.json`。Host 持有命名锁并核对停机和更新证据后，在原目录备份原始字节，记录 `exitProof:"unknown"`。损坏记录中的崩溃计数和退避历史会丢失。自动拉起、托管重启和受控交接仍要求原证据完整。

`areal host paths [--json]` 显示各规范路径及来源，不创建目录、不加锁、不启动 Host。CLI 的 `configHome` 取自 `AREAL_HARNESS_HOME` 或用户默认目录。`AREAL_HARNESS_SERVICE_HOME` 只覆盖 `serviceHome` 及其 socket。输出包含 Core 和 Runtime 二进制路径，以及显式指定的 GUI 配置目录和 Core 目录。

## 桌面附着与显式停机

Main 不继承或夺取现有 Host 的生命周期。旧版通过 fd 3 和 `appRunId` 持有的 Host 仍随原 Main 退出，菜单标明这一限制。旧客户端仍可能请求停机接管。当前客户端不会以锁忙、认证失败、父进程变化或未知状态推断缺席。

写入要求各连接的身份、代际与必需能力一致，`host.stopState` 为 `attachable` 且没有待核查的更新。协议不兼容时用原版本管理，不打开活 Store。仅协商 `runtimeMetadataV1` 后传递运行包元数据。macOS 暂存运行包有可用新版本时，菜单可显式重启。候选登记不改选择器，切换沿用 `host.update` 的 prepare、apply、原停止回执和受控换代。

Main 只在启动、连接断开和明确的生命周期操作时异步调用以下命令，不轮询 CLI。应用换包后，新 CLI 根据现有 Host 的 v1 `hello` 版本和能力协商，沿用上一版的 `host.stopState`、`host.updateStatus`、`host.release`、`host.stop` 和 `host.operation` 等控制方法。

- `areal host ensure-running --json` 校验运行包和附着状态，仅在确认缺席后启动独立 Host，返回获准连接的目标身份。等待超时时，若启动者仍持有 Host 锁且尚未发布认证绑定，返回 `HOST_STARTING`。Electron 和 Node 客户端在首轮后最多再以 `--attach-only` 等待 4 轮，每轮超时 140 秒。达到上限后保留最后一次 `HOST_STARTING` 回执并报告不可用。启动者退出、认证失败或调用方取消时立即停止等待。
- `areal host status --json [--request-id UUID]` 返回身份、活动、准入状态以及可核实的原操作或阻塞项。
- `areal host settle --json --intent quit-interface|stop-host|prepare-install [--strategy if-idle|cancel] [--request-id UUID] [--timeout-ms N]` 默认按空闲准入。退出只解绑本端，可登记空闲回收。安装在停止包内运行体前核查活动工作。经验证的外部运行包在两次包占用核查通过后可以继续工作。仅用户明确确认的停机或重启可请求取消。

`prepare-install` 的 `--check-only` 在桌面四秒探测时限内核对认证代际、可用的活动和停止状态及暂存元数据。没有 socket 但 `host.lock` 忙时阻止安装。旧 Host 缺少 `activity` 时，状态返回 `null`，停止包内 Host 仍须通过服务端 `ifIdle` 准入。安装交接时另加 `--verify-runtime`，在两次包占用检查前核验暂存文件、签名和可执行文件。两种探测均不归档待办。无请求编号的 `host status` 先认证在线 Host，再在内存中读取旧意图，不取生命周期写锁。历史证据无法核实时，`warnings[].source` 标明异常来源。已认证的 `live:true` 可以与 `outcome:"UNKNOWN"`、`settled:false` 同时出现。指定请求编号或检查安装时仍须核对原意图，导入后在联系 Host 前释放 `lifecycle.lock`。

用户确认后，Rust 复核规范 home、`hostId` 和 `generation`。派发停机或重启前，先把原请求编号、目标、意图、策略和进程实例持久化到 `host/lifecycle.json`。重启还会把准备与应用编号绑定到目标版本和摘要。派发前先持久化 `apply` 阶段。若仍处于 `prepare` 且无应用回执，匹配的准备回执为已准备或已阻止时，按拒绝结算。缺少准备回执时，须确认原代可附着、已认证后继代或已取得离线独占锁，才可按拒绝结算。变更意图或策略须使用新的请求编号。CLI 一次性导入旧配置目录的 `host-intents.json`，仅在引用持久化后删除旧文件。桌面不再写入该文件。

恢复只查询原请求回执。在线时由 Host 通过认证控制连接提供。离线读取须独占命名锁 `host.lock`，且只访问 Host 操作文件。缺少证据、断连或超时保持 `UNKNOWN`，不重放写入。项目和 Relay 均结算后，仍须核实原代干净退出及锁释放。受控 `exec` 可保留 PID，此时还须认证新代并核对版本与摘要。Host 在放锁前将干净退出证明写入原停止操作，后继换代不会覆盖这份证据。

离线运行 `areal host recover-pointer stop` 或 `areal host recover-pointer update` 诊断损坏的指针。核对文件摘要和原操作后，用同一命令加 `--confirm-sha256 <摘要>` 确认。仅独占 `host.lock`、未决生命周期操作为空且原文件不变时，才把原件带摘要和唯一编号归档为 `.corrupt`。若更新指针仅引用已缺失的准备回执，不存在停止指针，且完整账本扫描能排除应用和停止派发，同一流程也可将可读的孤立指针归档为 `.orphan`。其余情况用 `areal host update-status --json` 和 `areal host operation <requestId> --json` 核对原编号。派发证据断链时仍阻止冲突操作、回执裁剪和换代，不重发 apply 或 stop。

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

## 浏览器运行时管理

本机 Unix 管理连接与回环 WebSocket 单独协商 `browserRuntimeV1`。读 `browser.runtime.status` 不启动浏览器或下载。手动写入 `browser.runtime.install`、`browser.runtime.import`、`browser.runtime.cancel` 和 `browser.runtime.prune` 需要显式 `userIntent: true` 和唯一 `commandId`。Unix 请求携带 `expectedGeneration`。回环请求携带项目、服务代际、网关代际和授权修订号，并要求写权限。主体由认证连接确定。远程网关不提供安装管理接口。

唯一的自动写入是回环 `browser.runtime.install`，携带独立 `commandId`，参数仅含 `params: { "trigger": "desktopPrefetch" }`，禁止与 `userIntent` 或 `mirror` 混用。Host 要求本代 Electron 单次票据、可写连接、无配对设备且项目上下文仍有效。HTTP 来源、配对、Unix 和远程调用均不可预取。状态可选字段 `canPrefetch: true` 表示已配置固定来源且符合条件。加入下载的安装请求返回原 `operationId`，共享完成或取消结果。

本机 Electron 使用本代 Host 签发的单次 `areal-ui://app` 票据协商可写页面通道。外置运行时热安装就绪或冷启动后，Host 在请求时按当前项目、工作区和服务代际核验该通道的桌面权限，无需重新连接或预置授权文件。已有的桌面项目策略仍优先。普通 Unix 连接、HTTP 来源票据和配对设备不继承此权限。

本机配对设备还须具有 observe、submit、manage 权限，在 Host 私有 `host/browser-permissions.json` 中匹配当前 `hostGeneration`，并在 `projects[projectId]["browser-" + deviceId]` 中匹配工作区和服务代际且同时授予 `manage`、`runtimeManage`。安装授权不授予浏览、截图或接管权限。始终按原命令查询状态，连接中断后不要自动重新提交。

## Runtime 维护与可选投影

同用户本机控制连接通过 `project.runtimeDrain` 请求空闲轮换。UUID 与原参数绑定，`timeoutMs` 为 1–60000 毫秒的响应等待预算。先查原回执，再校验新请求的代际。异参冲突或代际失配不创建回执。受理前持久化 `acceptedPending`。活跃轮次、进程、未决工具或不允许空闲停止时返回 `blocked` 和 `blockedCounts`，不取消工作。仅旧子进程成功退出、Store 可用且读回新 epoch 开放准入后返回 `completed` 和 `cleanupConfirmed:true`。丢包或未决时只按原 ID 对账，禁止自动重放。Host 停止的 `partial` 须逐个检查项目回执。确认前断连且监督进程确认未派发时，回执为 `blocked`。首次读回超时时，监督进程在同代服务上继续探测新 epoch。离线查询只读合并身份与摘要匹配的轮换凭据。未决轮换只约束原服务代际，不阻止显式 `cancel` 停止。

限域设置握手与视图可选 `scopedSettingsCapabilities`，仅列页面和允许写操作，不授予权限。只读 `browser.provider.effective` 投影对应 `browserProviderEffective`，配置损坏时 configuredMode 为 null。缺少 `recoveryAction` 时仅展示诊断。原生桌面交互票据不增加设置写权限。

限域 Settings 的请求和脱敏结果按 schema 的 `x-current.loopback.scopedSettings.methods` 查找。标为 `ScopedSettingsReadRequest` 的请求包含 `version`，其余沿用工作台的 Remote 封装并在回环传输时增加 `version: 1`。对普通工作台继续使用原方法的完整结果契约。

### 会话能力与模型摘要分页

在 GUI hello 中分别请求 `sessionCapabilitiesV1` 和 `modelsCatalogV1`，按本连接返回的 `negotiatedCapabilities` 启用。回环沿用 `gui-write-v1` 的项目查询通道，远程在 `readMethods` 公布分页。旧连接保持原方法表、响应与 `project.models` 预算（菜单 128 KiB，完整响应保留 4096 字节帧余量）。

协商后，`session.open`、创建和发送回执以及模型页可带 `sessionCapabilities`。其中 `backendId` 标识后端，`capabilitiesRevision` 为不透明版本，`capabilities` 逐项给出历史、恢复、回执、取消、审批、工具、附件、观察、浏览器、终端、任务和模型参数支持，降级时可带 `degradedReason`。创建和发送可在 params 回传版本，过期返回 `TARGET_CHANGED`，原命令重试只恢复原回执。缺审批能力不得自动批准。创建省略后端或指定 `areal-core` 使用原生服务，未配置的后端返回 `CAPABILITY_UNAVAILABLE`。

`project.models.page` 使用 `context.projectId`，可传 `params.backendId`、`catalogRevision`、`cursor`、`maxBytes`。默认 128 KiB，最多 1 MiB 减 4096 字节。每页返回 `models`（每项含 `id`、`displayName`、`provider`、`available` 和 `supportedParams`）、目录版本和可选 `nextCursor`。续读在同一连接原样带回版本和游标。项目、授权、后端或目录快照变化时丢弃部分结果并从首页重读。单项超限返回 `LIMIT_EXCEEDED` 和字段位置。分页不传配置指令、技能或工作流。目录失败保留已选模型，发送仍由服务校验配置。

回环连接的 `session.create` 因目标、代际或能力不匹配在准入前被拒绝时，Host 核实原命令没有持久记录后，才在错误中返回原 `commandId` 和 `submissionUnknown: false`。已有记录或无法核实时，客户端须按原标识查询回执。
