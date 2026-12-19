**中文** | [English](core.en.md)

# Core API

Core 提供固定 Codex app-server 0.145.0 的子集与 AReaL 扩展，不代表官方客户端全兼容。原始基线见 [schema](../../schemas/app-server/codex-0.145.0.json)，认证与产品新增接口见[桌面 API](desktop.md)。

`Turn` 包含可缺省的 `startedAt`、`completedAt`（Unix 秒）和 `durationMs`（毫秒）。开始时间在准入时保存，结束时间与最终时长随终态保存并发布；`durationMs` 使用单调时钟，覆盖激活后的模型、工具、审批等待和清理，不包含尚未准入的排队时间。客户端只刷新运行显示，不把工具时长相加或从打开窗口时重新计时。旧记录与异常重启后无法确认的结束时间/时长保持缺省，不能当作零或用重启时间填补。正常停止和失败结算也保存最终时间。

`Turn.interruption` 可选取 `userPause` 或 `coreRecovery`，记录主动暂停或重启修复的事实。旧记录缺省时不猜原因。可选 `continuedFromTurnId` 只标记用户显式继续所创建的新 Turn，不表示旧模型调用或进程恢复。暂停仍结算原 Turn，UNKNOWN 和失败分类保留。打开会话、重连和重启不自动继续；普通会话的提交与继续见[桌面提交契约](desktop.md#submissions)。

## 命令收尾回执

Turn 结束时，Core 在关闭本轮 Scope 后、原 Runtime 退出前，按原生句柄查询工具最后
一次观察仍未结束的命令。结果随原 Turn 持久保存为可选 `processReceipts` 数组，并由
`turn/completed` 和现有历史读取接口返回。每条包含模型使用的 `processId`、原生
`runtimeProcessId`、`scopeId`、`state`（`exited` 或 `unknown`）、`exitCode`、`signal`、
`stopReason`、`cleanupConfirmed` 和 `error`。已结算的工具结果不重复收集，原始工具输出不改写。

`exited` 必须具有退出码或 POSIX 信号之一，并确认资源清理；查询失败、身份不符或
缺少真实终态记录为 `unknown`，该 Turn 失败。信号退出和非零退出仍是命令失败，
不自动等同于整个任务失败。`processReceipts` 不说明输出分页已读完，也不证明验证通过。
已存在的模型、预算或清理错误保留原分类与消息，额外的未知进程事实记录在回执中。
普通取消只有在进程终态已确认时保留 interrupted；未知终态使其失败。
历史缺省数组为空，不能据此推断旧命令成功。恢复仅读取原回执，不恢复过期句柄或重放命令。

JSON 保持向后兼容；直接构造 Rust `Turn` 时需要初始化 `process_receipts`。

## 下一条提示词预测

`areal/thread/prediction {threadId,sourceTurnId,operation:"request"|"cancel"}` 是显式桌面需求驱动的变更方法。Core 只接受普通主会话或 Side 最新成功结算的用户轮次；活动轮次、目标、任务、委派子会话、归档及未确认结果不生成预测。完成时仅保留该轮实际模型实例，后台 CLI 或隐藏会话不会自动请求模型。Core 重启后不重建模型、不补发预测。

每个 `Thread.desktop` 最多保存一个可选 `promptPrediction`。它包含 `status:"pending"|"ready"|"unavailable"`、`sourceTurnId` 和 `configurationRevision`，`ready` 另含 `text`。Core 在请求模型前持久化 `pending`，同源重复请求返回原槽；失败、超时、取消或不确定结果不重试，重启读取 `pending` 时投影为 `unavailable`。`ready` 原样恢复。新轮次、配置变化、手动压缩或归档清除候选并取消旧请求；发布前还要核对源轮次和当前 Cell。槽更新通过 `areal/thread/predictionChanged {threadId,promptPrediction}` 单独投影，不替换消息或使历史视图失效；普通快照仍是恢复依据。

预测使用独立 `promptPrediction` 请求目的、同一模型、空工具及 `max_calls=0`，不复用 Solve continuation。输入只含最近最多四个本地轮次的文本，合计最多 8 KiB，每条消息最多 2 KiB。模型容量忙时直接跳过；新的普通模型请求会抢占在途预测。总期限 20 秒，输出上限 128 tokens、512 UTF-8 bytes，并验证为最多 240 字符的单行文本。无有效建议时保留 `unavailable`。预测指令、未接受候选与用量不写入 Turn、Item、正常模型历史或当前 Turn 用量。

GUI 默认开启，可在“预测下一条提示词”设置中关闭。关闭抑制需求、隐藏候选并取消已观察到的在途请求，已有 `ready` 可保留。候选位于真实编辑器文档外，只有空编辑器及无附件、选择、审批、队列编辑或执行阻塞时显示。自行输入隐藏、删空恢复同一候选；非 IME 的裸 Tab 只填入可编辑草稿，用户明确发送后才成为普通历史。

## 传输与会话

每个 WebSocket 文本消息承载一条请求、响应或通知。Core 入站消息和帧上限为 4 MiB，出站完整 JSON 消息上限为 64 MiB，按编码后的 UTF-8 字节计量。`areal/capabilities` 的 `limits.frameBytes` 和 `limits.responseBytes` 分别报告这两个上限。请求 `{id,method,params}`，id 为字符串或整数，params 为对象；可省略 jsonrpc，响应 result/error 二选一，不支持批处理。先请求 initialize，再发送 initialized 通知。若响应带有 `toolCallbackItemId:true`，接受账本项身份的客户端在首次 `initialized.params` 中回显该字段。仅此连接的工具调用与浏览器准备回调会附带 `itemId`；省略时保留原回调格式，重复通知不改变协商结果。

响应超限时，Core 返回相同 RPC ID 的 `-32001` 错误，data 为 `{reason:"RESPONSE_TOO_LARGE",limitBytes:67108864,retryable:false,delivery:"resultUnavailable"}`，连接继续可用。`thread/resume` 或 `areal/thread/observe` 的基线超限时，同一订阅停止转发，已排队的后续事件也不送达。该错误只表示结果无法送达，不表示命令未执行；变更请求沿用原 requestId 查询回执，不自动重放。通知或服务端请求超限时，Core 以关闭码 1009 和固定原因 `RESPONSE_TOO_LARGE` 断连，不丢弃消息后继续提供不完整投影。单次发送仍有 5 秒期限。

上述上限约束 JSON 编码输出，不约束此前的完整历史还原和 JSON Value 构造。桌面共享服务的聚合投影另有 256 MiB 上限，多条大历史的合计仍可能超限。协议不协商分块，也不保证旧客户端能接收大于其自身上限的消息。

| 方法 | 参数 |
|---|---|
| `model/list` | `{}` |
| `thread/start` | `{cwd?,model?,dynamicTools?}` |
| `areal/thread/start` | `{requestId,agentProfile?:{id,revision},cwd?,prepareTaskDirectory?,model?,parameters?,options?,dynamicTools?}`；原子保存初始配置，自动启动 Profile 绑定的 Workflow |
| `thread/list` | `{cursor?,limit?}`; 1–100, default 30 |
| `thread/read` | `{threadId,includeTurns?}` |
| `thread/resume` | `{threadId,mode?:"bounded",maxBytes?}` |
| `areal/thread/tools/set` | `{threadId,expectedToolsetRevision,dynamicTools}`；当前工具宿主替换空闲普通 Thread 的完整工具列表 |
| `turn/start` | `{threadId,input}` |
| `turn/steer` | `{threadId,expectedTurnId,input}` |
| `areal/thread/prediction` | `{threadId,sourceTurnId,operation:"request"|"cancel"}` |
| `turn/interrupt` | `{threadId,turnId,admissionGuard?}` |

Core 拥有 Thread/Turn/Item 的稳定 ID 与历史。read 不订阅，resume 原子读取快照并建立增量边界，先返回基线再发事件。每连接最多 128 订阅，发送队列 256（未发出的同条目流式文本/思考增量在队尾保序合并）、Thread 事件窗口 1024；落后时断连，重连后重新 resume。普通观察断连不取消任务。

目录读取保留原有 `Thread` 元数据字段，`turns` 为空且不包含 checkpoint、冷历史清单；`thread/read(includeTurns:false)` 使用相同的元数据投影。`thread/list` 与 `areal/agent/list` 按 UUID 升序，后者可按 `parentThreadId` 过滤；[桌面会话目录](desktop.md#side-chat)的 `areal/conversation/list` 按 `(createdAt,id)` 升序。权限、会话类型及归档过滤先于页大小计算，`nextCursor` 仅在还有符合条件的会话时返回。既有游标格式、默认页大小与参数保持兼容。

目录后端由部署配置选择，默认 `memory`，显式 `sqlite` 仅索引身份与创建顺序。按需历史模式可选 `memory-lazy`（JSON 元数据缓存）或 `sqlite-lazy`（SQLite 元数据缓存），两者均沿内存有序目录查询；使用相同授权、当前元数据、状态和游标，目录/`includeTurns:false` 不加载正文。首次需要完整历史或控制会话时恢复事实，可能增加首次访问延迟；内部未加载状态不作为新 RPC 状态暴露。Rust 嵌入方新增 `Engine::list_conversations`、`ConversationFilter` 与 `ConversationView` 来共用视图过滤；原有接收过滤闭包的方法保持签名与行为，`SessionCatalog` 的穷尽匹配需覆盖两个新按需变体。 完整列出 `Limits` 或 `ResolvedCoreConfig` 字段的 Rust 构造代码需补上 `session_catalog`；`Limits` 使用 `..Default::default()` 的构造沿用原默认。索引失败回退内存，不增加 RPC 参数或客户端迁移要求。授权 ID 在取得会话锁前筛选，无权访问的会话锁不会阻塞目录。详见[配置](../guides/configuration.md#会话目录后端)。

分页使用不可变排序键推进，不提供跨页一致快照：并发新建或分类变化仍可能影响后续页。名称、归档、配置和权限读取当前会话状态；查询会等待实际检查的会话锁，但不先复制全部历史或收集重排整个目录。

配置创建、Fork、Side 创建和浏览器附件以身份、方法与 `requestId` 核对原请求。同键并发只提交一次；不同请求只等待相关来源或目标会话。Side 准备期间允许来源状态变化；若归档、授权或容量在提交前失效，拒绝新 Side。排空后的 GC 不会删除尚在提交中的派生快照。

`areal/thread/fork` 的 `anchor:{turnId,boundary}` 必须明确选择 `before` 或 `after`，并使用 `workspaceMode:"sharedCurrent"`。`before` 排除所选轮次及之后的全部历史，包括活动轮次；`after` 只接受已终结轮次。纳入前缀中的失败、中断状态按原样保留；未结算工具或 hook、未经来源核查的工具、hook 或插件 UNKNOWN 返回 `HISTORY_UNRESOLVED`。核查只记录事实，历史 UNKNOWN 不改写为成功。锚点不存在返回 `ANCHOR_NOT_FOUND`，委派 Worker 或 Side 来源返回 `SOURCE_KIND_UNSUPPORTED`，活动轮次的 `after` 返回 `TURN_NOT_TERMINAL`；错误的 `data.reason` 可用于呈现恢复路径。分支只继承对话历史，项目文件仍是当前共享工作区。完整请求与来源元数据见[桌面 API](desktop.md)。

Fork 的模型兼容检查同时接受旧版 Responses 单项上下文与 `areal_response_output` 完整输出封装，按原顺序保留供应商字段。它们只允许 Responses 适配器回放；切换到无法保留该上下文的协议仍返回 `MODEL_CONTEXT_INCOMPATIBLE`，不通过丢弃不透明历史放行。

`areal/task/host/ready` 的 `recoveredAt` 是本代 Host 开始服务的 UTC Unix 秒。Core 在同一次提交中标记严格早于该时点的窗口为错过并推进游标。达到或晚于该时点的窗口按原调度策略处理，包括项目延迟唤醒的情形。暂停的计划保留游标，已受理的运行保留原 ID。

`features.taskPrepareCreate` 表示 Host 可在 `areal/task/host/ready` 中发送 `prepareCreate: true`。该能力绑定登记的 Host 连接及主体；Host 为 GUI 来源启用目录预约，CLI 来源继续使用原准入。省略时保留原行为。启用后，Core 在定时任务校验之后、持久化与发布之前发送 `areal/task/prepare {intent:"create",preparationId,requestId,requestDigest,threadId,sourceThreadId?}`。`requestDigest` 为完整规范化创建参数的摘要；Host 以原请求和执行锚点预约目录，冲突或断连会阻止本次创建。相同主体和请求 ID 的并发创建共用一次准备；其它请求可以并行。准备占用一个 Task 名额并阻止空闲排空，回调返回后须重新核对原 Host 连接、会话权限和准入状态。`preparationId` 是本次回调独有的 UUID。同一 Core 在状态盘点期间只有这一项稳定的准备时，才在 `resources` 的 `taskPreparation` 行返回该标识。检查独占目录时，Host 只排除原项目中与本回调匹配的这一个准备；无法归属、并发或来自其他项目的活动仍阻止预约。首次取得独占目录前，Host 在目录锁内复核本项目和同目录项目的定时任务。若只写成了目录作者记录，只有请求 ID、摘要和锚点均相符的原创建可以恢复。已完成原请求直接返回保存的回执，不重复预约。`start` 与 `resume` 回调合同不变。`areal/task/create` 与 `areal/task/draft` 使用现有有界并发槽处理，等待回调时同一连接仍可读取状态并响应回调；已受理写入在连接断开后仍结算原记录。

`features.taskDirectoryPreparation` 表示 `areal/thread/start` 支持可选 `prepareTaskDirectory: true`。Host 仅为已核对固定无项目任务工作区归属的任务创建设置它；Core 要求 `cwd` 为工作区的直接子目录（名称最多 128 个 UTF-16 单元，不以点开头，不含路径分隔符），拒绝符号链接和越界。目录在原请求准入后以私有权限创建；查询相同已完成请求不重复创建。省略或 `false` 不改变原请求摘要，也不自动准备目录。

input 为有序 text/image/audio/file 等内容，UTF-8 文本合计最多 1 MiB，仍受历史预算约束；认证客户端上传媒体 Blob，不传宿主 localImage/localAudio 路径。模态由 adapter/模型能力校验。原有 thread/start 的 model 需匹配服务默认；产品模型选择使用 areal/thread/start/configure。

事件包括 thread/started、turn/started/completed、item/started/completed、item/agentMessage/delta；AReaL 媒体通知为 areal/item/agentMedia/available。终态 completed/interrupted/failed 在保存后发布。steer 保留已输出文本，取消当前模型请求后在同一 Turn 继续。

可选 `admissionGuard: {ordinarySession: true}` 要求指定 `turnId` 在 Core 获得 Thread → Tasks 锁时仍是活动 Turn，且当前所有权属于普通会话；锁持续到队列持久化和取消完成。目标已结束/更换或属于 Task、Goal、协调者/子会话时，在任何队列、Goal 或取消操作前返回冲突（-32009）；`ordinarySession: false` 无效（-32602）。能力标志为 `features.turnInterruptAdmissionGuard`，依赖此保证的客户端在缺失时必须拒绝停止。

省略 guard 时，若已有活动 Turn，只有匹配的 `turnId` 才能停止它；未知 ID 或误指其他活动 Turn 均返回冲突。普通会话空闲时，请求可引用本会话已知的任一终态 Turn 来暂停队列，包括较早的 Turn。已暂停的队列保留原原因和 revision。这个操作不改写任何 Turn，不影响新 Goal、仍可恢复的 Goal 或 Task 预留；仅保留已完成 Goal 的历史不妨碍暂停普通队列。成功响应不是原 Turn 因这次请求而中断的证据；请查原 Turn 的终态事件或历史。本方法没有独立的受理回执。

上下文压缩可能将活动 Turn 的前缀移入冷历史，因此 `turn/started` / `turn/completed` 的 `turn.items` 不能视为完整历史替换。客户端按稳定 Item ID 合并已观察条目，更新同 ID 内容与阶段，追加新条目，并保留事件中省略的旧条目及其顺序；已有 Turn 的重复开始回执不能覆盖已显示消息或把终态回退为运行中。`areal/model/completionDiscarded` 才显式移除指定的未提交模型响应。`thread/read(includeTurns:true)`、旧模式 `thread/resume` 和 `areal/thread/observe` 还原冷历史，作为可替换本地投影的权威完整基线。压缩、正常完成、停止和失败均不应隐藏已保留的用户输入、steer 或 Agent 回复。

`features.boundedObservation` 和 `features.boundedHistory` 支持协商后的有界显示读取。`areal/thread/observe {threadId,mode:"bounded",maxBytes?}` 在同一个 Thread → Tasks 锁内捕获显示基线、所有权与订阅；旧调用方不传 mode 时保持完整基线。默认 256 KiB，上限 1 MiB，预算覆盖完整 JSON-RPC 响应（包括 RPC ID、权限/模型字段、Thread 元数据、队列、交互、所有权和历史）。内部 `desktop.receipts` 在显示投影中为空，回执只经 `areal/request/read` 查询；权威记录不变。必要元数据本身放不下时返回确定性的 `HISTORY_BUDGET_TOO_SMALL`，不截断配置、队列或交互。

`mode:"conversation"`（及 SQLite 首屏基线与只读持久快照）在保留 `mode:"bounded"` 原契约的同时，仅投影对话首屏所需的有界元数据：剥离已有独立读取入口的 `permissionGrants`、`processes`、`executions`、`hookRuns`、`uploads`，仅保留活跃队列项（`pending` / `running`）与 `status:"pending"` 交互的轻量引用（剥离仅供后端 `respond` 使用的 `grant` 与 `runtime`，超大 `effectiveArguments` / `questions` 分别标注 `effectivePermissions.argumentsDeferred:true`（附 `argumentsBytes`）与 `questionsDeferred:true`（附 `questionsBytes`）），零条目进行中 Turn 同样使用轻量 Turn 头。支持 `features.interactionRead`（并在 `initialize` 返回 `interactionRead:true`）的 Core 提供 `areal/interaction/read {threadId,turnId,requestId,offset?,maxBytes?}`，按 `(threadId,turnId,requestId)` 点查单条交互规范审阅正文的 UTF-8 分片与 `bodyVersion`（SHA-256），元数据中省略 `effectiveArguments` 与 `questions`，正 `maxBytes` 不足以容纳下一个多字节 UTF-8 字符时返回 `-32602`，不依赖整表 `areal/interaction/list` 预算。

`features.boundedResume` 允许 `thread/resume {threadId,mode:"bounded",maxBytes?}` 使用相同预算、投影与所有权字段；该入口仍按原语义重绑定动态工具 Host，再原子捕获快照与订阅。活动会话或仍在线的其他 Host 绑定仍按原规则冲突；只读观察继续使用 `areal/thread/observe`。不传 mode 的 resume 保持完整旧响应。

有界结果附带 `history:{snapshotId,nextCursor,complete}`；`thread.turns` 只承载最近显示窗口。`areal/conversation/history {threadId,view:"own",cursor?,maxBytes?}` 读取更旧窗口，沿用 `{snapshotId,data,nextCursor,complete}`；每页条目按时间顺序排列，`nextCursor` 指向更旧页。own 只含目标会话自身历史，不合并 Fork inherited 或 Side reference 来源。超大条目在原位置表示为 `{type:"historyDeferred",id,originalType,cursor,version,totalBytes}`；该 item cursor 返回完整条目 JSON 的 UTF-8 分片，包含 `offsetUtf8/nextOffsetUtf8/totalBytes/version`，只在版本一致且重组完整后替换占位符。条目分片读完的 `complete:true` 只表示该条目完成，不替代旧页的 continuation。

游标绑定 principal、Thread/session、own 视图、观察时最新持久用户输入和封口上界。正常追加、归档段移动保持游标有效；删除成员边界的编辑返回 `HISTORY_CURSOR_STALE` 与目标 `threadId/view/reset:true`，客户端重取该会话的基线。分片中的条目版本变化返回 `HISTORY_ITEM_CHANGED` 和 `restartCursor`；客户端丢弃旧字节并从该条目重读。活动模型输出留在当前窗口；已持久用户输入或结束工具可以作为进行中 Turn 的封口上界。基线先于后续增量发送，广播落后仍关闭连接并要求新观察。显式归档会话从持久 Record 读取，不先 hydrate 整段历史。每次读取仍可能解析一个最大 64 MiB 的既有归档段；线上的字节预算不承诺同等内存上限或总查找工作量上限。 Store 最多保留一个编码后不超过 128 MiB 的超大 own-history 条目及其完整比较值；每次读取先校验游标作用域与历史边界，再比较当前完整内容，仅完全一致时复用序列化和版本摘要。此缓存不拥有历史或执行权威，不持久化；编码载荷上限不是进程 RSS 上限。

### 会话名称

`Thread` 增加可选只读字段 `name`（自动总结的名称）和 `nameAttemptTurnId`（已领取命名请求的来源 Turn）。旧记录缺失时保持兼容；`preview` 仍保留原始首条输入的预览。普通、非临时的 `appServer` 根会话在首个成功用户 Turn 后异步尝试一次，排除子会话、Side、TaskRun 和 Goal 流程。名称通过 `thread/list`、`thread/read` 和 `areal/thread/edited` 返回。不会在启动时批量为已有会话补名。Workgroup 内部 worker 不参与命名，避免占用父 Goal 或 Workgroup 的模型预算。

自动名称概括用户的任务或问题，避免直接引用或截断提示词。例如，输入包含重复数字并要求回复 `1` 时，可以概括为 `单字符回复测试`。

`options.automaticSessionName=false` 显式关闭展示用命名推理；省略或为 true 时保留既有行为。Core 在提交请求前同时检查当前配置和来源 Turn 的冻结配置，关闭时不领取请求、不调用模型，不改变会话历史、预览、任务结果或恢复。首个成功用户 Turn 已关闭命名时，后续启用不会补发该请求。请求已在途后关闭配置不会撤销已发生用量，但会拒绝提交迟到名称；原有领取标记和 UNKNOWN 保留。

Core 使用该 Turn 的模型和共享模型容量，仅发送有界文本，不提供工具。用户与 Agent 文本各最多 2048 字符，输出预算为 96 tokens，总时限为 20 秒。有效名称为单行、最多 60 字符；空白、控制字符、多行、超长、工具和二进制结果不提交。命名请求会产生额外模型用量，但不改写已完成 Turn 的历史、状态或 usage。沿用模型传输层的现有重试策略，不新增命名重试。

Core 在请求前持久化领取标记。失败、取消、UNKNOWN 或重启均不再次自动提交，继续使用原有预览。提交只合并当前 Thread 的名称，并拒绝已删除、已归档或来源被修改的结果。GUI 显示优先级为手动名称、Core 自动名称、原有输入预览；自动总结不覆盖手动改名。

### 结构化终止原因

`Turn.error` 保留 `message`，增加可选 `outcome:{code,class,source,details?}`。Core 在错误产生处保留类型，在 Turn 结算时生成 outcome；`turn/completed`、`thread/read`、持久化及重启恢复使用同一对象。旧记录没有 outcome 时按原样读取；消费者不能通过 message 猜测分类。Rust 构造旧 `TurnError` 时需填写 `outcome: None`。

| code | 含义 |
|---|---|
| `LLM_CONTEXT_WINDOW_EXCEEDED` | 本地 context 预算超限（`source=core_context_budget`，附字节/估算 token 与限额），或 Provider 明确返回 `context_length_exceeded`（`provider_http` / `provider_stream`） |
| `LLM_OUTPUT_TOKEN_LIMIT_EXCEEDED` | Provider 报告 length/max_tokens/max_output_tokens；不证明实际生成量达到客户端请求上限 |
| `LLM_RESPONSE_TIMEOUT` | 模型请求或响应流超时，`class=timeout`；网络重试策略保持原样 |
| `AGENT_MAX_TURNS_EXCEEDED` | 配置的 `maxModelRounds` 已耗尽，或收尾轮仍请求工具；`class=agent`、`source=core_model_round_budget`，details 包含轮数和上限；正常收尾不算失败。未配置上限时不启用此限制 |
| `AGENT_RUN_TIMEOUT` | 显式 Goal 或研究 worker 时间预算到期，`class=agent` |
| `LLM_RESPONSE_FAILED` | 其他已识别模型故障，具体原因由 details 表达；非法 tool index 保留 `invalid_tool_call_index`，不归为 context overflow 或 invalid tool JSON |
| `MODEL_REQUEST_TOO_LARGE` | 实际请求字节限额；`core_request_budget` 在发送前拒绝，`provider_http` 为已发送的 HTTP 413。本地拒绝的 details 保留阶段、字节/下界、上限与 requestSent；供应商 413 保留 HTTP 状态与已发送标记 |
| `MODEL_SHARED_BUDGET_EXHAUSTED` | 模型服务明确返回 `budget_exhausted`，`class=agent`；不自动重试或解除预算。带合法最终零 usage 的拒绝按已知零结算，未提供最终 usage 仍保持 UNKNOWN |
| `HARNESS_INTERRUPTED` | 本轮已停止且没有完成；`class=interrupted`。运行时观察到取消的来源为 `core`；恢复时发现缺少终态的来源为 `core_recovery`。 |
| `HARNESS_INTERNAL_ERROR` | 未分类 Core 错误、持久化失败或恢复到 UNKNOWN 工具结果，`class=infrastructure` |

`details.reason` 说明 Core 实际观察到了什么：

| 观察点 | reason |
|---|---|
| 本轮停止请求；受管执行停止；暂停 Goal；服务排空并取消活动轮次 | `stop_requested`、`managed_stop_requested`、`goal_pause_requested`、`server_drain_requested` |
| 停止任务 worker；关闭 Side；定时审批过期 | `task_worker_stop_requested`、`side_close_requested`、`scheduled_approval_expired` |
| Core 正在关闭；关联父轮的取消信号已触发；原因未记录；停止操作未能持久化后停止执行 | `core_shutdown_observed`、`parent_cancellation_observed`、`cancellation_origin_unknown`、`stop_persistence_failed` |
| 重新打开 Store 时上一轮仍为 `inProgress`，没有终态且没有更具体的失败 | `unfinished_turn_on_recovery`（只证明缺少终态） |

Core 接受最终答案与接受停止或 steer 使用同一 Thread 锁。子会话已接受最终答案后，即使父轮停止并取消正在运行的 `SubagentStop`，其 Hook 回执仍记录取消，已接受的子回答不会因此变成中断；已受理的停止不会把迟到的正文发布成最终答案。共享观察者断开不等于停止。HTTP 200 和推理增量只能证明请求已开始；`interrupted_or_unfinished` 也不能指出哪端先断。已读到的具体模型错误、预算到期、无法确认的工具或进程结果均有独立的失败结算。Core 停机中断正在执行的 Turn 时，Turn 记录 `interrupted`，工具与进程保留各自的 UNKNOWN 回执。清理时同时观察到的问题见 `details.settlementIssues`；已有模型失败不会被清理覆盖。终态写入本身失败时，当前进程只能报告 `core_store/persist_failed`，不可将内存中的结果当成持久回执。

`initiator=unknown`：知道是哪个操作停止了执行，不代表知道是哪位用户或哪个外部组件发起的。`coreShutdownObserved` 单独记录结算时是否已观察到 Core 关闭。保留本轮的部分输出和执行记录；继续会创建新 Turn，不会自动重放副作用。

Provider HTTP 错误体最多读取 64 KiB、等待 2 秒，仅保留白名单 code/type/reason；原始响应体、Provider message、鉴权信息不写入 outcome。HTTP 状态码保留在 `details.httpStatus`。错误分类不启用重试、不将失败转换为成功、不自动续轮或评分；未识别的 code 应保留为未知原因。

Responses 在成功终态确认协议完整后，将参数交给与 Chat 共用的工具边界逐个校验；畸形 JSON、非对象参数和 schema 不符均作为工具错误反馈。截断参数不执行，也不抢先遮住后续真实 usage。合法终态携带的最终 usage 在工具额度、回放冲突或推理快照校验失败时仍按已知用量结算。缺少最终 usage 保持 UNKNOWN。`function_call` 显式非 `completed` 状态不得执行；省略或为 `null` 的状态字段保留兼容行为。终态同一调用的状态可更新先前快照，调用名称与参数冲突仍拒绝，不重放工具。

Rust 模型适配器的完整 `ToolCallLimits` 结构体字面量需包含 `require_call`；默认值为 `false`。显式 Goal 报告阶段将其设为 `true`，HTTP 适配器在已授权工具目录内要求结构化调用，其他请求保持原行为。

外部平台通过原生 CLI `exec --output-format stream-json --include-native-events` 消费 Core 通知及终态结构化错误，原始字段保持不变，见 [CLI 契约](claude-cli.md)。输入物化、进程期限、结果投影、产物收集和部署用量统计由平台负责。仓库不再提供旧 EnvArena Python runner 或 zipapp；已发布的平台不可变版本仍独立管理。

<a id="agent-message-phase"></a>
### Agent 消息阶段

`agentMessage` 增加可选 `phase`：`commentary` 或 `final_answer`。Core 创建流式消息时标为 commentary，在 `item/completed` 中提交最终阶段。工具调用前、steer 前或还需消费子任务/Workgroup 结果的正文保留 commentary；确认模型轮次无需继续后才标为 final_answer。这是执行元数据，不依赖正文关键词或供应商思考字段，不改变上下文回放与计费。客户端替换完成 Item 时需接收阶段变化，是否成功仍以 Turn 终态为准。

```json
{"type":"agentMessage","id":"message-id","text":"Observed result","phase":"final_answer"}
```

失败或取消可能留下部分 commentary；TUI 保留最后一条非空部分回复并标记未完成。旧记录缺失阶段时正常反序列化并保留正文；快照和事件只增加可选字段，不提升版本。忽略字段的客户端保持原行为。Rust 调用方构造 `Item::AgentMessage` 时需为未分类旧消息填写 `phase: None`，或填写适用阶段。

### 思考进度

模型适配器将可展示的思考转换为独立的 `reasoning` Item，不等待正文或完整流终态。Item 生命周期为 `item/started` → 思考增量 → `item/completed`；开始时 `summary: []`、`content: []`。客户端按索引补齐空字符串，再将增量追加到对应段：

| 模型协议数据 | 客户端事件与位置 |
|---|---|
| Chat Completions `delta.reasoning_content` | `item/reasoning/textDelta`，`contentIndex=0` |
| Responses `response.reasoning_summary_text.delta` | `item/reasoning/summaryTextDelta`，`summary[summaryIndex]` |
| Responses `response.reasoning_text.delta` | `item/reasoning/textDelta`，`content[contentIndex]` |

Responses 按供应商 item ID 在每次请求内映射为稳定的 Core Item ID，保留多个 Item 和各自的 summary/content 索引，不拼成一个无边界字符串。`output_item.added` 和 `reasoning_summary_part.added` 可以在增量之间重复报告同一段的初始前缀。后续文本可以续写或从头重流；`part.done` 或 `text.done` 提供的全文必须与此前增量一致；只有身份没有正文的 `output_item.done` 不裁决歧义。若两种拼接仍可能，等待 `response.completed` 的实际正文；最终仍无正文时只保留与已确认项相容的最短文本。已确认的快照只补未发出的后缀，重开后也只回放一份。互相矛盾的文本或密文是协议错误。密集重复的快照若超出对齐计算预算，返回单独的 `reasoning_alignment_limit`，不派发待定工具。第 65 个推理 Item 或分段不会仅因序号被拒绝。Responses 按结构预算（4 MiB）限制项、段和稀疏索引引起的内存分配；普通消息与工具调用不计作推理 Item。Chat 和 Responses 每次回复的可展示思考文本仍限 1 MiB，同时受回复和 Turn 的输出字节上限约束。

```json
{"method":"item/reasoning/summaryTextDelta","params":{"threadId":"THREAD_ID","turnId":"TURN_ID","itemId":"REASONING_ITEM_ID","summaryIndex":0,"delta":"检查依赖关系"}}
```

Responses 摘要通过可选 `reasoning_summary` / `reasoningSummary` 显式开启，见[配置](../guides/configuration.md)与[桌面参数](desktop.md#submissions)。默认不附加摘要请求参数，避免改变现有模型/兼容端点的请求要求；端点未返回可展示文本时，客户端仍显示通用等待提示。其他供应商自定义字段或原生协议不在此适配范围。

`thread/read` 和 `thread/resume` 的快照包含已收到的思考前缀；resume 后以快照替换客户端基线，再接增量，不能把快照再次追加。停止或 steer 保留已收到内容；失败响应被重试时，`areal/model/completionDiscarded.itemIds` 同时移除其思考与正文。`item/completed` 只表示该 Item 不再更新，成功与否以 Turn 终态为准。

思考文本计入现有 Turn 文本输出字节上限，不拼入 `agentMessage`，不算最终答案；仅有思考而没有正文、媒体或工具调用仍按空回复处理。历史回放由 `model.history_thinking` 决定，默认 `preserve`：Chat 的明文 `reasoning.content` 合并到对应 assistant 的 `reasoning_content`，旧 `modelContext.value.type=chat_reasoning` 仍可读；Responses 只回放 `modelContext` 中原始 reasoning 一次，显示 Item 不重复回放。`omit` 只过滤请求中的历史 reasoning，完整输出仍存档。Responses 保留模式不改 summary、encrypted_content 等供应商字段；客户端只展示明文段，不解密或显示加密内容。

这是新增的 Item 类型和通知，客户端须识别或忽略 `reasoning`，Rust 的 `Item` / `ModelEvent` 穷尽匹配需增加对应分支，`ModelOptions` / `ModelParameters` / `SelectedModelConfig` 新增可选摘要字段。字段见 [Core schema](../../schemas/areal-core-v1.json)，本地客户端显示行为见[客户端指南](../guides/clients.md)。

<a id="recovery"></a>
统一委派的结算回执若已通过工具结果完整提供给当前模型请求，Core 不因自动汇总再次出现相同回执而额外请求一次最终答复。比较只忽略等待标记与剩余工具额度；执行身份、状态、资源清退、正文、验证、制品和交付事实仍须一致。新结果、失败、未知状态或未完成交付继续走原有收尾检查，不重放工具。


`features.operationOutcomes` 声明结构化受理事实。错误的 `data.outcome.kind` 为 `noMutation`、`rejected`、`unconfirmed` 或 `admitted`。后两者携带 `operation:{method,requestId,target}`，其中 target 指向项目、Thread 或 Task。`admitted` 证明已受理，但不保证执行成功或没有部分副作用。`data.recovery.kind` 为 `retryRead`、`queryOriginal`、`needsUser` 或 `none`。管理操作最终回执落盘失败保留原始身份并返回已受理；初次保存若不能确认发布结果则保持未确认。完成的错误回执记录执行失败，不能作为零副作用证明。缺失回执、超时和普通 mutation RPC 错误均不能证明未受理。客户端仅从后两种 outcome 派生 `submissionUnknown`，不自动重放。已确认未受理的拒绝包装保留原始 `data.reason` 和诊断字段，同时补充结构化 rejected 事实；例如 `SIDE_POLICY_VIOLATION` 仍可与普通请求拒绝区分。工具宿主断开导致的新请求拒绝保留 `-32602`，并以 `data.reason: TOOL_HOST_UNAVAILABLE` 区分，客户端不能把它解释为参数错误。 回执重放还须在 JSON 持久化往返后精确保留有限浮点用量值。

`areal/capabilities.methodSemantics` 为每个已声明方法提供 `effect:read|subscription|mutation`，可恢复写入还声明 `receipt:thread|task|management`。Core 的方法定义同时生成这些语义。协商成功后客户端以此分类，未知方法保持保守；只有初始化和明确的旧版兼容路径使用本地分类。读取失败仅在传输故障或明确可重试时自动重试；权限、参数及 `RESPONSE_TOO_LARGE` 等确定性错误不触发重试。`delivery:resultUnavailable` 仍只描述响应无法取得。

## 执行与恢复

工具只在完整模型流终态后执行。dynamicToolCall 保留原始 arguments、有效参数 effectiveArguments、callId、execution 后端与 running/succeeded/failed/cancelled/unknown。本地工具另记 epoch/scope/operationId；外部工具不伪造 Runtime 事实。hooks 和插件嵌套操作分别 journal，成功写入不因外层失败抹掉。

参数/schema 确定错误可返回模型修正；持久化失败或 UNKNOWN 停止自动执行。`areal/tool/acknowledge {threadId,itemId,inspection}` 只在空闲时记录 1–1024 字节检查说明，历史仍为 unknown，不重放、不扩权。

`execution.backend` 为 runtime/command/client/mcp/plugin/agent/coordination/core。可选 `modelArguments` 保存 hooks 之后、Runtime ID 展开之前的模型回放参数；`effectiveArguments` 保留真实 ID 供审计，旧记录回退使用后者。回放按 completion 保留一个 assistant 文本/工具调用批次，再接有序工具结果；不合并不同 completion。工具图像在结果批次后作为关联 callId 的 user 图像。Chat 与 Responses 的历史 reasoning 遵循同一 `model.history_thinking` 策略，保留的 Responses 不透明上下文保持顺序。非空初始推理快照后的增量可从头重流或仅续写；Core 按同一 item ID 和 part 序号核对终态后回放。终态未给正文时保留已确认项的一致摘要。未确认的 Responses 思考可以展示，但不作为 Chat 思考回放；即使流失败、未完成或成功返回空 `output`，重开后也遵循这一规则。

`Limits.watchdog_disable` 默认 false，Core 对已分类的网络故障无限次重试当前模型请求，包含传输错误、HTTP 408/429/5xx、提前断流、请求/流空闲超时与明确的 SSE 限流/不可用；不把长度、空回复、鉴权、额度或参数错误当成网络故障。启动配置与关闭方式见[配置指南](../guides/configuration.md)。主 Agent、子 Agent 与独立 Workgroup Engine 继承宿主开关；嵌入式调用方显式传入 Limits，Engine 不读取进程环境。Rust `Limits`、`NativeFactory` 和 `NativeExecutor` 新增 `watchdog_disable` 字段，显式结构体初始化需同步更新；`Limits::default()` 与 `NativeExecutor::new()` 默认启用。

`Limits.network_retry_mode` 新增 `areal_config::NetworkRetryMode`，默认 `Persistent`；`Bounded` 对当前求解和摘要请求最多恢复五次，不改已确认工具和用量。显式 `watchdog_disable=true` 仍关闭网络 watchdog。子 Engine 通过宿主 Limits 继承该模式；Rust 显式构造 Limits 的调用方需增加字段或使用默认展开。公开通知形状与持久化状态版本不变。


隔离 worker 的模型失败状态只保留当前调用的结果；Engine 已恢复的旧网络错误不能在最终成功后触发新一代执行。恢复请求仍完整计量，历史 UNKNOWN 不会因恢复成功而清零。

watchdog 保留同一请求的 messages、tools、采样参数与模型轮次，不消耗 `max_completion_retries`；重试不会再次预留 Agent 逻辑请求额度，Workgroup 仍计入每次实际请求及部署预算。250 ms 指数退避封顶 30 秒，释放失败流持有的共享模型许可后等待；取消与显式任务预算仍能结束等待，求解请求还响应 steer。Core 审计并丢弃失败响应的文本、上下文与未执行工具调用，恢复该响应占用的输出字节额度，保留此前已执行工具和已观测 usage。发布 `areal/model/completionDiscarded`（新增 `retryKind=network|completion|goalReport`）及 `areal/model/watchdogRetry {threadId,turnId,purpose:solve|summary,retry,delayMs}`。这里的丢弃不回滚已执行工具，也不重启整个 Turn。 这两个事件也包含在 `areal/capabilities.notifications` 与公开 JSON Schema 中；摘要重试的 `turnId` 可为 null。

HTTP 拒绝、WebSocket 握手拒绝与 SSE 错误使用同一套结构化标签：鉴权、额度等永久类别，以及未识别的错误码，都优先阻止重试。HTTP 408/429/5xx 没有结构化错误码或只有已知暂态类别时，仍可恢复。带用量的流式错误独立记录已观察消费，不放行该响应的工具候选。分类只决定网络 watchdog 的候选范围，不绕过 Goal 的未知消费检查。

Goal 请求先检查共享预算与用量是否已知，再决定是否重试。请求失败或超时留下未知消费时，保留预留并将 Goal 置为 blocked（usageUnknown）；不进入 watchdog 退避或有限响应重试。Turn 错误同时保留 `GOAL_USAGE_UNKNOWN` 与原始请求失败原因，避免用量检查覆盖接口、鉴权或超时诊断。摘要请求同样受此约束，保留旧 checkpoint，不写入降级摘要。已计量的 HTTP 请求禁用传输层内部重试，避免同一预留隐含多次消费。

Goal 的根线程与子线程共享账本。子模型失败后缺失最终用量，会阻止其他线程继续提交模型或工具；根线程诊断保留已观察到的子请求终止分类、账本请求 ID 和所属 thread/turn，避免把上游错误误报为无来源的内部故障。账本只新增可选的脱敏分类字段，兼容旧记录；旧记录可能无法还原失败来源。检查失败请求后，可在 TUI 使用 `/goal-resume` 确认未知消费的保守预留并继续；不会自动重放失败工具或将未知用量改为零。

`max_empty_completion_retries` 默认为 3，接受 0–8；它与默认同为 3 的 `max_completion_retries` 共用 Turn 计数，空白响应取较大上限。两个字段都设为 0 时关闭完成恢复。成功工具不清零计数；恢复仅丢弃本次未接受响应，不重放已执行操作；失败原文与 usage 留档，所有实际请求仍受硬预算和取消限制。
Responses 的函数参数在成功终态结算最终用量后才进行 JSON 校验。输出中途的截断参数不会执行，也不会先于 `response.incomplete` 遮住错误类别或消费。成功终态仍含畸形参数时，解码器保留原始参数并交给普通工具边界；工具调用先写入 journal，再返回结构化 `INVALID_ARGUMENT` 结果供模型修正，不提交 Runtime 操作。模型修正沿用普通工具循环，不依赖或消耗完成恢复额度；失败调用和后续请求仍计入原有调用、轮数与用量预算。无终态的请求仍保持消费未知。Goal 完成还要求当前计划不存在 `pending` / `inProgress` 步骤；未完成的计划应据真实结果更新或明确取消，不能只凭完成报告结束。


`max_completion_retries` 默认 3，可为已分类的长度截断、非法工具 index、空回复等提供有限恢复（仅 reasoning 不算最终回复）；关闭 watchdog 后，已分类网络错误也沿用此有限额度。每次恢复继续计入物理请求、usage 和时延；工具仍只在完整成功流后执行；UNKNOWN、持久化错误、取消与显式任务预算错误不重放。

完成恢复开启时，活跃根 Goal 的无工具回复若尚未提交本 Turn 的 `goal_update`，也可使用同一有限额度获得一次协议提醒。Core 只丢弃该回复并要求模型读取当前 Goal、报告真实进度；不代写报告、假定完成或重放此前工具。收尾轮、输出交接及待观察的验证优先沿用各自约束；恢复额度耗尽后仍保留 `max_unreported_turns` 暂停保护。默认 3 次额度和普通 Turn 行为均受上述恢复边界约束。

Chat 工具 index 缺失、null、非整数类型、负数、超出 u64 范围或片段非对象时，使用明确的内部协议错误，只进入上述有限恢复，不进入网络 watchdog，也不作为 Workgroup 推理检查点。Core 不猜测编号或片段归属；数量、参数和缓冲预算错误不自动恢复。失败响应的模型视图被丢弃，已有确认工具、steer 和已观测 usage 保留。解析错误在已排队事件交付后立即传播；同事件或前序事件的已解析 usage 只累计一次，直接 EOF 保留原始错误类型。

`limits.max_goal_report_rounds` 默认为 0，范围 0–8，显式启用独立的有界 Goal 报告阶段。活跃根 Goal 在无工具结束且本 Turn 缺少报告时（含纯推理或空白回复），Core 仅保留已授权的 `goal_update`；若 `limitsPending` 则先仅保留 `goal_set_limits`。内置 HTTP 使用 `tool_choice="required"`、禁止并行且最多一次调用；自定义 Model 通过 `ToolCallLimits.require_call` 获得此要求。成功流完整结算后，Core 在执行前拒绝目录外调用。当前 Goal revision 随请求提供，报告仍须满足既有计划、验证和输入检查；有效报告后恢复正常结算、Stop hook 与最终交接。额度耗尽明确返回 `GOAL_PROGRESS_UNREPORTED`，不把缺少报告的回合记为正常完成。报告检测不依赖通用响应恢复额度，所有请求仍计入原根预算，不代写报告、增加权限或重放已确认操作；默认 0 保留旧行为。

Rust `Model::chat_with_limits(messages, tools, purpose, ToolCallLimits, cap)` 显式传递请求预算，内置 HTTP、共享池和 Worker 包装器均转发。可选的输出 token 上限与工具预算一起经过 Goal 计量传递。默认实现委托 `chat_limited`，保持已有自定义 Model 实现可编译，并拒绝不受支持的非空 token 上限；自定义模型自行约束内部缓冲，Engine 仍在工具执行前检查其输出。摘要使用零调用预算。`Limits` 新增 `max_tool_buffer_bytes`，`NativeFactory`/`NativeExecutor` 新增 `tool_call_limits`，显式结构体初始化需补充字段；构造器提供默认值。Rust Limits 同时区分可选累计预算与单响应资源保护。

`Limits::default()` 的上下文窗口兜底为 131072 token。内置 HTTP 模型每次请求的输出上限默认 16384 token，`ModelOptions.max_output_tokens=None`（包括旧模型快照中的省略值）同样采用该默认；显式正数可调大或调小，Goal 与摘要专用限制仍取更小值。自定义 `Model` 不因此获得 HTTP 输出限制，需正确声明自身 capabilities 并落实请求额度。配置覆盖与输入空间计算见[配置指南](../guides/configuration.md)。

内置 HTTP 的可选 `ModelOptions.summary_preserve_prefix` 控制 `Model::supports_prefix_summary()`：省略保持 Responses 前缀复用，显式 false 走现有引用式历史；Chat 始终不启用。该值随选中模型配置、重载和 Workgroup 保留，旧模型快照省略此字段时保持原指纹。它不改普通请求缓存、工具权限、摘要重试上限或检查点提交不变量。

Checkpoint 的 `retainedInputs: [{itemId, content}]` 与 `evidence: string[]` 是完整请求预算内的原文和历史回执投影，不另设固定额度。最新真实用户请求在前缀内时完整保留，其他输入优先较近修订；首问不享有永久优先。输出仍按权威原文顺序排列，旧附件超额时保留可容纳的文字并明确标记附件省略，完整原文通过 `read_history` 回取。自动 Goal 续轮不是新用户要求。旧 checkpoint 未含 retainedInputs 时保留原重放语义，直到下一次成功压缩；不批量改写用户历史。摘要是可出错的历史证据，不能覆盖后续用户指令。

当候选的必需投影已经达到软 token 目标，较早的纯文本修订可继续使用硬窗口与既有字节额度内的余量；不扩大旧附件或可选回执的额度。`targetMet=false` 如实报告软目标未达成，不据此省掉仍可容纳的修订；完整请求仍须通过硬窗口门禁。摘要不能把所有旧要求必然单独重放当作前提。

压缩使用与实际求解相同的完整输入计量，按完整工具轮次切分，未完成或 UNKNOWN 副作用不得进入前缀。候选须通过净缩减、完整输入硬上限、前缀身份和工具配对校验后才原子提交。摘要等待期间的新 steer 会参与重新规划；实际求解仍重建请求并预检。摘要输入预检会显式标记证据省略，摘要文本最多 16 KiB。仅已收到但不合格的摘要允许一次验证重试；HTTP 400 等永久请求错误直接失败。失败或取消保留旧 checkpoint，不提交降级摘要，已观察用量仍持久保存。只有存储滚动可使用历史摘录归档不可回放记录，不用于摘要失败回退。旧投影可容纳当前完整请求时允许继续，超限则报 `LLM_CONTEXT_WINDOW_EXCEEDED` 并保留摘要失败原因；计量与取消错误不能绕过。没有可缩小的合法前缀时不付费摘要。

每次请求先在内存组装完整动态提示，按完整请求与历史投影的估算差预留附加开销，再规划压缩；未被预检接受的新提示不写入历史，避免挡住已完成工具尾轮的安全切点。压缩或历史变化后重建请求；提交锁内重新核验历史边界、执行硬预检并持久化接受的提示，防止与新 steer 错序。恢复提示在接受请求前保留，本地重建不增加求解轮数；真实摘要请求仍正常计量。已发送提示、工具事实、窗口和执行预算不改写。

`areal/context/compacted` 保留前后字节、估算 token、targetTokens/targetMet、摘要预算、degradationReason、retainedUserMessages、trigger（manual/tokens/bytes/storage）与用量；`degradationReason=storage_archive` 只标识未调用摘要器的存储归档。新增 `areal/context/compactionFailed {threadId,code:"LLM_CONTEXT_COMPACTION_FAILED",reason,checkpointPreserved:true,windowTokens,outputReserveTokens,inputLimitTokens,beforeEstimatedTokens}`，并登记于 capabilities 和 JSON Schema。它表示候选没有提交，不等同于 Turn 失败。

`areal/context/read` 的 `budget` 新增 `outputLimitTokens`（自定义模型可为 null）、`historyEstimatedTokens`、`estimatedInputTokens`、`estimateScope:"historyWithRecordedInstructionsAndCurrentTools"` 与 `retentionStrategy:"automatic"|"legacyRecentBoundary"`，保留窗口、输出预留、输入上限、目标与窗口来源。预览和历史估算共用有效模型的推理回放策略。模型不可用时仍可读取可见历史，不回放隐藏推理；返回 `modelUnavailable` 和空预算。同一响应的 `sessionUsage` 逐段读取本会话用量，拆段 Turn 只计最新回执。估算包含已记录固定指令与当前工具，不声称包含下一次尚未构造的动态提示。求解与手动压缩复用固定指令装配和计量入口，最终求解额外计入实际动态提示。自动模式在任何输出/工具调用之前遇到明确提供方上下文溢出时，可恢复一次，仍受 Goal 计量约束。

`areal/context/read` 同时提供 `contextUsage` 与 `sessionUsage`。`contextUsage` 的 `basis` 绑定 provider、model、配置 revision、默认模型 revision 和 Turn；运行时使用本轮冻结配置，空闲时使用桌面当前选择。`kind:"ready"` 提供 `budget`、`scope` 和 `estimate:{tokens,parts}`；`scope.kind:"assembledRequest"` 是最后一次完成组装与观察投影的实际请求（仅保存最新数字读数），`recordedHistory` 是保存的指令、历史和当前工具的估算。切换模型后不能复用旧指令估算时，返回 `kind:"unavailable"`、新容量及 `reason:"instructionBasisChanged"`；另有 `awaitingRequest` 和 `modelUnavailable`。此时旧 `budget.estimatedInputTokens` 省略，不能按零处理。旧 budget 的 `estimateScope` 与可用时的 `estimatedInputTokens` 继续表示历史、已保存指令和当前工具，不改为实时请求口径。模型切换省略 parameters 时采用新模型默认值；同模型更新和明确覆盖保留现有规则。

`estimate.parts` 分为 systemPrompt、rules、skills、toolDefinitions、conversation、summary、attachments、toolResults、other，可含命名 children。父分类之和等于已有 Core 请求估算；请求和消息封套仅计一次。工具 schema 由 Registry backend 区分 CLI、MCP 与内置工具；`run_command` 仍是内置工具。Skills 正文只计仍在最终请求中的实际读取文本。已转换而失去来源、重复 call ID 无法唯一归属或旧记录没有来源信息时，只把剩余内容计入 other。估算不是供应商 tokenizer 精确值，也不是累计消费。可选 `Turn.instructionAttribution:{sha256,parts}` 绑定同轮保存的 `instructionSnapshot`，不重新读取当前文件推断旧指令来源。

可选 `Turn.generation:{outputTokens,durationMs,measuredRequests,unmeasuredRequests,usageRequests,missingUsageRequests}` 随 Turn 保存并保留在继承/引用历史投影中；旧记录缺失时速率未知。每个实际 solve、summary 和重试请求只登记一次；取消、错误和超时的尾部用量仍由原消费路径累计。请求在确认正常 EOF、收到 usage、至少两个非空文本/推理事件且时长为正时，才把该请求的 output 和从首内容到 EOF 的时长配对计入 generation。速率为匹配 output 总和除以匹配 duration 总和，不包含首内容前等待，也不平均各请求速率。工具调用事件不算内容事件；单事件响应、无 usage、错误或未到 EOF 的请求保留 unmeasured。所有请求初始属于 unmeasured/missingUsage；观察到 usage 后移到 usageRequests，正常 EOF 再决定速率覆盖，未完成的请求不会被补造为完整计量。

`sessionUsage:{usage,generation,knownTurns,unknownTurns,partialTurns,scope:"ownTurns"}` 由 Core 完整本地历史（含归档）计算，排除 fork 祖先的消费。`usage:null` 表示没有已确认用量；明确返回的零仍是已知零。`unknownTurns` 标出没有 usage 的轮次；已有 usage 但仍存在缺失请求用量、或旧记录无法确认覆盖的轮次计入 `partialTurns`。因此已确认消费可能只是小计。Token 总量为 inputTokens + outputTokens；cachedInputTokens 是输入子集。用量覆盖与速率覆盖独立，工具专用请求可能有完整 usage 而没有可报告的速率。手动压缩成功或失败后，GUI 重新读取权威 Thread 更新原轮次用量，不重放压缩提交。

压缩后的求解上下文还包含 Core 从成功文件操作回执提取的历史路径、完整 SHA-256 与读取范围（最多 24 项、8 KiB）；不复制失效的 fileVersion 句柄，也不把分页读取推断为全文覆盖。摘要模型不再负责复述哈希。

若 checkpoint 覆盖整个已结算尾轮，下一次求解追加明确标记的内部恢复控制，避免把历史摘要误作当前 Turn 的最终答复；该控制不构成新的用户任务，也不要求重读未变化文件或重复已完成验证；证据已满足任务时应报告并收尾。

字节阈值触发且配置 token 压缩目标时，边界选择也考虑字节窗口的 75% 目标；按保留上下文所剩空间建议 1–8 KiB 摘要，减少紧邻的重复压缩。建议长度不硬截断有效摘要，原有净缩减检查仍生效。

`limits.context_compaction_enabled=false` 时自动阈值超限使 Turn 失败，显式 `areal/context/compact` 返回错误，不写入 checkpoint；配置见[上下文限额](../guides/configuration.md#模型与限额)。

CLI 默认模型与 GUI/桌面目录选定的供应商模型共用审计链路，覆盖求解、摘要及子 Agent 请求；通过 Core 发起的请求保留 thread/turn 关联。模型审计写入 `data_dir/model-requests/*.json` 与 `requests.jsonl`，记录 solve/summary、参数、请求体摘要/大小、attempt、usage、stopReason、耗时与有限响应形状，仅记录去除凭据、query 和 fragment 的 endpoint origin 与已知协议路由；自定义路径标为 `[redacted]`，不记录 header 或 prompt。`usageObserved=true` 表示收到可解析的完整用量事件（包括 0）；缺失/false 不能视为已知零。length 终态仍收集同帧/尾帧 usage，等待受期限和取消限制，随后判定截断并禁止执行工具。

SSE 流式 Provider 错误另写入 `data_dir/model-requests/errors/<requestId>.json`，普通审计的 `errorDetailFile` 指向该文件。目录 0700、文件 0600，保存错误对象原文（包括未进入白名单的 code/type/message）；序列化原文超过 16 KiB 时保存 UTF-8 安全截取的 `rawJsonPrefix` 并标记 `truncated=true`。这些私有排障制品可能包含上游回显内容，不进入 `requests.jsonl`、TurnOutcome 或遥测；旧请求未保存的原文无法回取。HTTP 请求或响应正文的传输失败也在同一私有详情中保留阶段、分类标志和移除 URL 后的底层原因；公开分类、重试与 Goal 未知用量门禁不变。

诊断制品采用固定保留上限，检查时达到年龄、数量或总容量任一条件即回收最旧的已完成记录：

| 制品（每个目录独立计数） | 最长保留 | 最多文件/容量 |
|---|---|---|
| `model-requests/*.json`、`model-requests-child/*.json` | 30 天 | 4096 份 / 64 MiB |
| 两个请求目录下的 `errors/*.json` | 7 天 | 512 份 / 8 MiB |
| `audit/*.json`（压缩、丢弃响应等 Core 诊断） | 30 天 | 1024 份 / 16 MiB |
| 两个请求目录下的 `requests.jsonl`、`requests.jsonl.1` | 30 天 | 两份，各 8 MiB |

升级后已有诊断也应用这些规则，旧大 JSONL 会缩减；不提供永久保留开关。服务启动后立即检查，此后每分钟检查；请求写入也会触发检查（最多每分钟一次）。嵌入式调用方可调用 `areal_engine::diagnostics::collect(data_dir)`。在途请求用文件锁租约保护，不计入已完成记录的容量上限；请求结束后释放，崩溃租约在下次检查回收。原始错误详情可先于普通审计到期，`errorDetailFile` 不保证永远可读；父请求审计被删除时也删除孤立详情。需要长期排障时应在到期前导出私有制品。

JSONL 的 30 天期限按文件最后修改时间计算，不逐条检查行的年龄；文件容量在写入时轮转。逐请求 JSON 与错误详情按各自文件的最后修改时间回收。数量和总容量上限在清理检查时执行，检查间可短暂超过。

普通单条审计超过 1 MiB 时只保留身份、状态和 `auditTruncated=true` / `originalBytes`；不截断权威历史。JSONL 写入与轮转共享跨进程锁，旧大文件只保留有界尾部完整记录，异常退出留下的未换行记录会丢弃。读取汇总时同时检查当前文件和 `.1`，更早记录只在尚未过期的逐请求 JSON 中。诊断目录为 0700，文件为 0600；清理只识别已知命名的普通文件，不跟随符号链接。诊断原子写临时文件保留最多一天；Store 的原子写遗留文件在取得独占所有权后清理。

这些上限不适用于会话历史、Goal 账本及请求归档、Workgroup 制品或用户 scratch，它们用于恢复与审计，不能按诊断 TTL 删除；Blob/冷历史仍按引用 GC。

未设置 tokenBudget 表示不限 token，仍维护 Goal 计量和未知消费检查。合法 usage 对象中输入/输出计数均为 0，且终态确认时，按已知零结算；裸数值 `usage: 0`、缺失计数或非法值不能视为已知零。普通 error 事件中的 usage 即使为 0，也不替代最终用量确认。提供方伪造零计数会导致低估，Harness 不据此推断实际计费。

开始消费响应流前的传输失败、HTTP 错误状态和非 SSE 响应也记为 `outcome=failed`，`error` 保存脱敏诊断；非 SSE 响应提示检查完整 API endpoint，不记录错误页正文或原始响应 header。取消或未完成的请求仍记为 `interrupted_or_unfinished`。

逐请求 JSON 和 `requests.jsonl` 的收尾记录中，`dispatch.inferenceSendAttempts` 统计本地尝试发送推理 HTTP 请求或 WebSocket `response.create` 的次数，`dispatch.websocketHandshakeAttempts` 单独统计 WebSocket 握手。若停止阻止了下一步，`dispatch.stoppedBefore` 为 `httpRequest`、`websocketHandshake` 或 `websocketResponseCreate`。例如握手完成后、推理发送前停止时，两项计数分别为 0 和 1；`httpAttempts=1` 不能证明发过推理。发送尝试不证明供应商收到或计费。旧记录、初始 `pending` 快照及未观察到派发边界的记录缺少 `dispatch`，不能当作零次发送。

Chat Completions 和 Responses 的单个工具调用 ID 上限为 64 KiB（含边界），字节数同时计入响应的工具总缓冲。Chat 的同一调用按分片累计。合法 ID 按原值与工具结果关联；超出预算时拒绝该响应的工具调用，不截断 ID。

结构化 `agent_spawn` 的内部去重键由父 Thread、Turn 和完整调用 ID 派生。独立权限审查的摘要绑定完整调用 ID 和操作，包括已绑定宿主准备的浏览器计划。审查模型的输入省略已核实的协议关联字段：计划可以回显原调用 ID，批量子步骤还可以绑定本次操作的账本项 ID。工具参数、页面数据原样保留，仍计入 48 KiB 上限。计划中的关联 ID 不一致时，独立审查失败，不派发操作。

工具错误审计新增 `errorCode` 与 `toolCallError`：`invalid_tool_call_index` 附固定原因、协议、字段路径、从 1 开始的 SSE 数据事件序号、index JSON 类型及已缓冲调用数量；`tool_call_budget_exceeded` 附预算类别、上限和观测值。字段只含固定标签和有界数值，诊断不复制 SSE、参数、reasoning 或非法字段值，使用同一记录的本地 `requestId` 关联。`responseShape.toolArgumentBytes` 沿用旧名称，实际累计通过校验的 id/name/arguments 字节。

快照写入格式 14，可读取无派生元数据的旧格式 1–14；Fork/Side 记录必须使用格式 14 并通过会话版本与持久权限校验。旧二进制不能读取新快照，不能通过降低版本号绕过角色检查。可选 `historyArchive` 引用 `history/` 中的不可变 SHA-256 分段，包含 head、throughItemId、completedTurns、items、bytes；单分段最多 64 MiB。先同步分段，再提交引用它的快照。热快照保留近期条目和 checkpoint；完整 thread 读取还原原始 Turn/Item，并省略存储清单。`read_history` 按 item ID 分页，无需加载全部归档。GC 同时追踪热快照与冷分段引用。工具意图持久化与 UNKNOWN 恢复不变，不重放归档副作用。usage/duration 缺失表示未知，不是 0。

`ToolExecution` 新增可选 `resultSnapshot: MediaRef` 与 `outputProjection` 度量对象，旧记录默认缺省。原文回取是模型 Core 工具 `read_tool_result`，不是新的 Runtime RPC；边界见[工具指南](../guides/tools.md)。模型请求审计另记 messageBlocks 的摘要/字节数、toolSchemaSha256 和 instructionsSha256，用于离线比较稳定前缀；不记录提示词正文，也不将前缀相同直接视为提供方缓存命中。`usageDetails` 记录提供方可选的缓存输入和推理 token；缺失时为 null，预算用量结构不变。

<a id="dynamic-tools"></a>
## 动态工具回调

`thread/start` 和 `areal/thread/start` 的 `dynamicTools` 是初始的 `{name,description,inputSchema,outputSchema?}[]`。Core 持久化定义；工具宿主可在两轮对话之间更新它们。Core 保存调用意图后向绑定连接请求：

```json
{"id":"REQUEST_ID","method":"item/tool/call","params":{"threadId":"THREAD_ID","turnId":"TURN_ID","itemId":"ITEM_ID","callId":"CALL_ID","tool":"lookup","arguments":{"key":"answer"}}}
```

客户端原样回传请求 id：

```json
{"id":"REQUEST_ID","result":{"success":true,"contentItems":[{"type":"inputText","text":"42"}],"structuredContent":42}}
```

success/contentItems 必填；结构化成功结果按 outputSchema 校验，产品媒体扩展见[桌面 API](desktop.md)。success=false 为确定失败；RPC error、无效/超限结果、断连、超时或取消记 UNKNOWN。Core 不重试。areal/tool/cancelled 只是尽力通知，不保证回滚。

恢复的定义没有宿主绑定；旧宿主断开且 Thread 空闲时，由实现回调的客户端 resume 接管。执行宿主断连停止对应 Turn；TUI/Web 对任意回调返回 method-not-found。注册/预算见[工具指南](../guides/tools.md)。

**在同一 Thread 切换业务工具。** 先检查 `areal/capabilities.methods` 是否包含 `areal/thread/tools/set`。等上一轮结束，从 `thread/read` 取 `toolsetRevision`（缺省为 0）和 `dynamicTools`（缺省为空）；如果网关重连，先用不指定 `mode` 的 `thread/resume` 重绑并取同一份信息。若使用 `mode:"conversation"` 的显示快照且有 `deferredDynamicToolCount`，须用 `thread/read` 取全表。列表不同时提交完整的新列表，确认成功且新工具回调已就绪后再发下一轮。例如，把旧工具换成 `lookup`：

```json
{"id":7,"method":"areal/thread/tools/set","params":{"threadId":"THREAD_ID","expectedToolsetRevision":0,"dynamicTools":[{"name":"lookup","description":"查询记录","inputSchema":{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}}]}}
```

成功返回 `{threadId,toolsetRevision}`。同名可更改描述和输入/输出 schema，空数组清除业务工具。列表内容或顺序变化才递增版本，并沿用 `areal/thread/tools/attached` 向订阅者发送**完整列表**。历史工具条目、会话配置和既有 `UNKNOWN` 的检查要求不变，新定义从下一轮起生效。桌面浏览器 `browser_v1` 只能通过固定包接入，替换业务工具时须原样保留。已退役、会被 Core 在恢复时移除的桌面工具定义也不能注册。

调用方须同时有 `interact`、`tools` 和目标 Thread 的访问权，并持有当前工具宿主连接。仅当旧表为空且无在线宿主时，首次添加可直接认领。执行中、压缩中、有排队任务、已归档或由 Task/子会话持有的 Thread 不接受替换。版本过期或宿主冲突返回 `-32009`；无效 schema 或工具重名会拒绝整份更新。`thread/resume` 本身不改工具。响应丢失或发生冲突时，先用 `thread/read` 核对当前版本和完整定义，再决定是否发送新的更新；不要盲目覆盖。如果 Core 报持久化错误，磁盘可能已是新版本；重启 Core、重新绑定并核对工具表后再继续。工具宿主仍须按实际授权检查每次回调。

## 原生文件工具权限

原生只读工具 `read_file`、`search_files`、`image_read`、`fs_read`、`fs_list`、`fs_stat` 的动态参数合同增加可选 `permissionRequest:{readRoots,justification}`，仅接受具体读取根。`writeRoots`、`network` 及未知字段拒绝。已有不带该字段的调用兼容；`run_command` 的追加权限合同不变。申请需要显式权限预设并经过现有审批及 Runtime Scope 校验；只读授权仅归本次操作，不写入会话 base Scope。图片成功结果沿既有媒体合同进入模型请求，见[工具指南](../guides/tools.md)。

<a id="agent-tools"></a>
## Agent 工具

共享原生子任务的终态回执进入父模型输入并成功完成响应后，收尾不因同一版本再次请求模型。`agent_read`、`agent_wait`、`agent_wait_any` 与旧 threadId 调用遵循同一规则。等待超时、仅读取尾页、缺失关键字段的截断投影不确认未见终态；新报告、失败或资源释放变化仍需处理。此规则不修改返回字段、预算、隔离候选交付门禁或 TaskRun 生命周期，也不把“已提供结果”当作验收成功。

模型使用一个委派入口，说明工作意图和交付要求；Core 选择共享只读、共享独占作者或隔离工作区。用户不选择后端。只有明确需要隔离或可信检查时才把它作为不可降级的要求。

| 工具 | 参数 |
|---|---|
| `agent_spawn` | `{prompt,intent:"inspect"\|"modify",delivery:"report"\|"changes"\|"patch",writes?,independent?,requiresCurrentEnvironment?,requireTrustedChecks?,maxModelRounds?}` |
| `agent_read` | `{executionId,offset?:0}` |
| `agent_wait` | `{executionId,timeoutMs?:10000}` |
| `agent_wait_any` | `{executionIds,timeoutMs?:10000,after?:{executionId:receiptVersion}}` |
| `agent_artifact` | `{executionId,path?,offset?:0}` |
| `agent_report` | `{summary,evidence,remaining}` |
| `agent_send_input` | `{executionId,prompt}` |
| `agent_cancel` | `{executionId,mode?:"graceful"}` |

prompt 必须非空，委派输入文本合计最多 32000 字节。inspect 仅交付 report，不可请求写入或可信源码验收；modify 交付 changes 或 patch。writes 为至多 256 个不同的精确工作区相对文件路径，隔离执行必须提供；目录尾斜杠、绝对路径和点路径分量被拒绝，错误指出具体数组项。maxModelRounds 为 1–1024，不能扩大父上限；最后一轮仅交接。wait 超时 0–60000 ms 不取消子任务；wait_any 接受 1–16 个不同执行。report 仅限子 Agent 和可信隔离 worker，字段边界不变。

统一模型工具的结果只提供 `executionId` 作为控制身份，不再同时提供 owner、parentThreadId、threadId、turnId；客户端 read/list 和持久执行记录保留完整身份。旧 threadId 模型工具调用保持兼容。`agent_spawn` 返回 failed 时工具 success=false；读取失败子任务的报告仍是成功的读取操作，不能把其中失败状态当作任务成功。创建锁按父会话隔离，探针后的额度预留再次校验累计上限。

`task_state.executions` 列出当前 Turn 或匹配 TaskRun Goal 的持久执行句柄，含 executionId、strategy、title、creationError，executionCount 为完整数量。最多 64 项并受总结果预算限制，截断明确标记；共享子任务的 agents 行同样使用 executionId，旧直接 spawn 行继续返回 threadId。该投影不探测执行器，实际控制仍校验所有权；压缩后可据此恢复正确的控制身份。

Core 先检查父权限、Profile、写入授权、执行环境和源码快照能力。独立修改优先隔离；当前宿主环境依赖、紧耦合修改或可选隔离不可用时，选择共享独占作者。patch 或 requireTrustedChecks 不能因能力缺失变成共享写入。共享作者持有工作区独占租约，其他普通工具等待；它不能再次递归委派。隔离执行继承父工具和必须审批边界，采用 Headless，无法获得批准时拒绝执行。隔离源码快照、共享作者启动和交付都检查尚未结算的 Runtime 进程，不能把已返回句柄视作进程结束。

共享作者重新取得租约时若发现工作区版本冲突，同一模型响应的剩余调用均返回未执行的 `CONFLICT` 回执。模型成功观察原冲突回执后才能重新决策；这些准入拒绝不计入重复后端执行失败。隔离作者的制品采集同时保留真实基线文件和显式 `writes` 路径，包含被忽略的新交付文件。不存在的声明路径不会变成空文件，无关忽略产物仍不采集。

`agent_wait` / `agent_wait_any` 在自动交付受阻时仍返回已确认的子任务结论和当前执行回执；`delivery.attemptError` 记录本次交付错误，`nextAction` 提供处理指引。权威交付状态、UNKNOWN、资源释放和完成门禁保持不变，等待返回成功不代表变更已应用。阻挡解除后复用原候选，不重新执行子任务。

`agent_send_input` 可纠正共享子任务；回执中的 `capabilities.sendInput` 同时检查活动 Turn 是否封闭或已取消。调用返回 `inputAccepted:true` 表示修订已持久化；若读取状态后目标已关闭，则返回 `inputAccepted:false`、当前执行回执及 `nextAction`，不写入修订、不启动新 Turn、不增加重试。该未送达状态不能当作修订已执行。所有权、存储、额度和参数错误仍然报错，旧 threadId 协调入口使用同样语义。隔离任务契约已经冻结，需要先取消并确认结算，再提交新任务。取消会封闭共享子树准入并传播至后代；force 缩短收尾等待，不保证已发生的副作用回滚。统一执行历史记录中的 `cancelRequested` 持久化后不可撤销（查询投影字段为 `stopRequested`）：已完成但尚未交付的候选返回 `status=cancelled`、`delivery.status=cancelled`，等待、Turn 收尾及重启恢复均不再应用该候选。取消与交付并发时，已经开始的 Runtime 操作等待真实回执，之后不再启动下一项；`partial`、`unknown` 和已完成的 `applied` 回执保留，不伪装成未写入。取消候选仍可读取制品；需要修改或重新交付时提交新的执行。

分析默认 `sharedReadOnly`；可信部署显式配置 `delegation.inspection_permissions="inherit"` 后为 `sharedInherited`。后者仍要求只交付报告，但不承诺源码不可写，不能取消父/Profile 的只读约束。可写继承子任务持久 `desktop.executionPolicy.deferredWrite=true`，首次潜在副作用取得工作区写租约直到该 Turn 资源与持久化结算；纯原生读取可并行，跨 Turn 服务和递归委派拒绝。`exclusiveWrite` 保留旧含义；旧快照缺失 deferredWrite 时按 false 读取。新快照和响应包含新增策略字段，客户端须使用同步 schema；不认识该字段的旧二进制不可降级打开，更不能删除字段以绕过执行策略。旧 sharedReadOnly 与研究 Agent 保持强制只读。TaskRun worker 同样在空 Thread 注册及首个模型请求前执行 scope.check。详见[权限配置](../guides/configuration.md#分析子任务的权限策略)。

### 统一客户端接口

握手明确报告 `restrictedScopes.available=false` 时，可信原生 `agent_spawn` 的模型 schema 只宣告可执行的意图：默认只读分析不可用时保留 `modify`；父任务也不可写则隐藏创建。显式 inherit 不扩大父/Profile 权限。研究入口 `delegate_tasks` 隐藏，但任务历史和控制入口保留；同名外部工具不按名称套用该规则。显式调用仍由最终 Scope 预检裁决，模型 schema 不构成授权。

模型身份精简只发生在新回执的模型历史投影中；持久工具原文、GUI 与 SDK 继续保留线程关联。首次结算记录 `execution.outputProjection.executionIdentityVersion=1`，只对可信 coordination 后端启用；没有该标记的旧历史按原字节回放，避免升级改写已经交给 provider 的上下文。

`areal/agent/delegate` 接受 `{requestId,parentThreadId,input,intent?,delivery?,writes?,independent?,requiresCurrentEnvironment?,requireTrustedChecks?,maxModelRounds?,agentProfile?,instructions?,skills?,model?,toolAllowlist?}`，默认 inspect/report。必须有活跃父 Turn。父 Thread 内相同 requestId 和相同参数返回同一 executionId，参数不同拒绝；创建意图先持久化，未知结果不自动重派。历史最多 10000 个执行记录。

| 方法 | 参数与行为 |
|---|---|
| `areal/execution/list` | `{parentThreadId,offset?:0,limit?:50}`；limit 为 1–100，返回 data/nextOffset |
| `areal/execution/read` | `{parentThreadId,executionId,offset?:0}`；读取权威投影，共享与隔离子任务正文均以 offset/nextOffset 分页，保留 source/sourceItemId/textBytes |
| `areal/execution/wait` | `{parentThreadId,executionId,timeoutMs?:10000}`；只读，settled 或 awaitingDelivery 时提前返回，超时不取消 |
| `areal/execution/artifact` | `{parentThreadId,executionId,path?,offset?:0}`；读取候选文件列表或分块内容，返回 head 和 verified；未就绪时成功返回 `{ready:false,execution,nextAction}`，不返回文件列表或字节 |
| `areal/execution/cancel` | 上述定位参数加 `mode?:"graceful"`；请求取消，响应不表示清理已完成 |
| `areal/execution/apply` | `{parentThreadId,executionId}`；通过 Core 的整组交付流程应用候选，活跃 Turn 承接权限与取消；空闲时返回 requiresActiveTurn |

list/read/wait/artifact 需要 observe，delegate/cancel/apply 需要 interact，均校验 parentThreadId 可见性及 execution 归属。长等待与同连接取消使用独立、有界的并发槽。公共 wait 不触发写入；模型等待、Turn 收尾及 TaskRun 调度器负责已请求 changes 的自动交付。

客户端委派与写回也遵守 Goal 的预算确认和停止报告门禁；预算待确认或停止报告已受理时，不再创建执行或写入。旧执行及交付回执仍可查询，取消和制品读取仍可用于收尾。隔离 worker 继承部署的 ask/deny 规则与父 Profile 的必须审批约束，不复制会话或项目授权记忆。

隔离 worker 的 Runtime 继承可信父 Runtime 已授予的网络上限；父任务禁网或无可信宿主时仍禁网，只读子 Scope 仍可进一步收窄。网络授权不授予宿主文件、凭据或额外源码写入。

`sourceView=snapshotAtCreation` 表示创建时的隔离源码，后续父任务和兄弟任务的写回不会自动出现；`currentShared` 表示当前共享文件，`unavailable` 表示尚无可用执行。需要检查后期集成的任务可在输入应用后创建，并指定 `requiresCurrentEnvironment=true`；该标志不授予命令、网络或写入权限。准备检查脚本与在集成版本上执行验收是两项不同的交付。`networkPolicy` 与共享执行实际使用的基础权限请求共用判断：`deny` 也禁止本地监听和连接；`inherit` 仍受 Runtime 上限及既有单次授权约束。无法权威投影的隔离执行器返回 `unknown`，不推断已有访问权。模型执行设置通过 `baseNetworkPolicy` 暴露同一事实；这些字段不增加权限，也不替代准入校验。

回执包含 `capabilities.{sendInput,readHandoff,readArtifact,supportsArtifact,contract,sourceView,networkPolicy}`。共享执行支持运行中补充输入，隔离契约保持 frozen。`sendInput=false` 表示当前不能接收输入，原因可能是契约冻结，也可能是 Turn 已封闭；应先读取当前交付，不能继续追加输入。冻结契约需在创建时给齐上下文；确需修订任务时先确认原执行已结算。能力字段不授予权限，也不恢复已结束的子任务。 `supportsArtifact` 表示后端支持，`readArtifact` 与 `artifact.available` 表示当前满足执行、清理和必要验收门禁；同一谓词保护制品字节。提前调用 `agent_artifact` 返回 `ready=false`、当前 execution 回执和等待指引，不读取未结算制品。`delivery.status=applied` 表示变更已在父工作区。

回执新增 `receiptVersion`，绑定来源、执行、清理、错误、验收和交付版本，不包含轮询瞬时活动或分页偏移。`agent_wait_any` 返回 `nextAfter`；下次将其作为 `after` 传回时，相同的已结算回执只列入 `unchanged`，不再次立即唤醒。新版本仍返回 `completed`；未完成项在 `pending`，超时不确认完成。全部所选项已结算时立即返回 `allSettled=true`，不空等到超时。游标不确认正文已读或验收成功；长报告仍须按 nextOffset 读取。批量视图省略重复的 title/reason、能力描述和 receiptVersion 副本，生命周期、结论及分页字段保留，游标在 nextAfter。协调投影 v2 在 16 KiB 截断前生成，完整原文按既有快照/回取契约保留；不可回取时保守保留有界原文。可回取的批量交接仍超限时，先生成每项 UTF-8 正文预览，保留状态、来源、资源释放、验收、交付及 nextAfter；缩短正文时按实际字节数更新 nextOffset。预览不表示正文完整或验收通过。元数据本身仍超限时退回既有有界原文回取，不删除状态字段来伪造完整批次。已有 v1 回执仍使用 v1 投影，升级不追溯改写旧 provider 历史。`after` 只允许本次所选执行，不能扩大所有权；省略时保持旧调用行为。

隔离 worker 可调用现有 `agent_report`，但不能递归委派。Core 保存已提交阶段报告与最终回复，正文按 8 KiB UTF-8 页面读取，持久交接序列化上限为 32 MiB；超限明确失败并保留原历史。`sourceItemId` 变化后从第一页重读。运行、失败和取消仍可返回阶段交接，`partial` 不代表完成；报告不能证明检查通过、制品应用或资源释放。隔离 activity 随已提交交接快照更新，不能仅凭未变化的活动计数判断 worker 是否停滞。旧隔离执行没有新增交接文件时返回空正文与 source=none。

已完整交给本次模型请求的同版本成功、失败或取消回执不再使最终答复失效；只接受本 Turn 成功的可信 coordination 工具结果。所有页面必须连续且属于同一来源版本。新错误、新正文、未知交付、未释放资源、超时和未读完整分页仍需处理，既有 partial/unknown 交付不因取消变为成功。

投影分别返回 status、settled、resourcesReleased、verification 和 delivery。verification.status=notRun 不代表通过；严格模式使用可信部署检查，自动隔离不会伪造验收。delivery=candidate 只表示候选就绪，只有 applied 表示改动已交付当前工作区。交付日志保留原 sourceHead、实际组合 head、基线及逐操作回执；不相交的改动可以组合，严格模式对变化后的组合树重新验收。同文件变化拒绝覆盖，partial/unknown 不视作成功，也不自动重放。验证与应用是历史事实，后续工作区变化不撤销旧回执。

交付在写入源码前预检整组变更路径。路径沿用 Runtime v0 的未编码字面规则，支持 `%`、`?`、`#` 文件名，不做 URL 解码；实际 . / .. 段、NUL 或超出长度限制的路径拒绝。交付不执行目录删除，因此拒绝把现有目录替换为普通文件，包括空目录。这些情况返回 conflict，整组不启动文件操作；未改动的特殊文件名和文件替换为目录不受此限制。

执行归属于当前 Turn 或已有 TaskRun，复用原 Thread/Turn、Task/TaskRun 与 Goal 预算，不新增生命周期状态机。TaskRun worker 跨协调 Turn 存活；候选待写回时唤醒同一协调者，未交付或未确认清理不能完成 Goal。普通模型子任务结束前自动 join。兼容保留旧 prompt/threadId 工具调用及 `areal/agent/spawn`、Workgroup 高级 API；旧的手工 spawn 在父 Turn 结束时取消后代。旧记录从原历史入口查看，不伪造统一执行回执。

可选研究模式保留 `delegate_tasks`、`read_agent`、`cancel_agent` 的部署接口，见[研究工具](../guides/tools.md#research-agents)。新统一工具不改变 Runtime 权限，也不把插件/MCP 等外部副作用纳入文件事务。

<a id="workgroups"></a>
## Workgroup 与嵌入式接口

同一 owner、请求键和参数的 Workgroup 重试读取原记录。即使服务在持久化 intent 后、发布到内存前中断，重试也不会删除原目录或重新派发 worker；无法证明完成的执行保持 `unknown`。

服务提供 `areal/workgroup/policy/start/list/read/wait/cancel/revise/artifact`。start 使用 `{requestId,plan,workers?,admission?}`；wait 使用 `{id,afterRevision,timeoutMs}`；revise 使用 `{id,requestId,expectedRevision,plan}`；artifact 使用 `{id,path?,offset?}`。字段见 [schema](../../schemas/areal-core-v1.json)，策略与产物见[指南](../guides/workgroups.md)。

状态 revision 与计划 planRevision 分开。修改只影响未启动任务或追加节点，保留原检查与授权。owner/requestId 相同参数返回原组，不同参数冲突。模型只能控制本 Turn 的组。等待上限 60 秒，不阻塞同连接取消；16 在途中保留 4 个控制额度。仅已通过且清理确认的制品可读取。

Rust 接口见 [Engine](../../core/engine/src/lib.rs)、[并发原语](../../core/engine/src/concurrency.rs)和 [Workgroup](../../core/engine/src/workgroup/mod.rs)。宿主拥有 Runtime、MCP Connections、PluginHost 和 Service 生命周期；先等待 Engine shutdown，再关闭宿主资源，不以 Drop 代替异步清理。Service 的父 Engine 与 Factory 应共享 SharedModel pool。

`Factory::probe_availability` 为自定义执行器提供默认成功实现以保持兼容；`NativeFactory` 覆盖该方法并核验真实 Runtime 初始化与关闭。统一委派在创建执行记录前调用服务缓存的探针：已确认不可用时可改选共享执行，`AvailabilityError::CleanupUnknown` 必须拒绝，不得降级或重放。见[执行方式选择](../design/multi-agent.md#执行方式选择)。

Rust 启动器调用 `areal_config::skills::discover(workspace, homedir)` 获得 `SkillDiscovery { skills, warnings }`，须展示逐 Skill 告警；每个条目包含 id/revision/root/metadata。Engine 的 `SkillLocation` 可接收可选 metadata，省略时复用文件头解析器；新增字段会影响 Rust 结构体字面量调用方，原部署 JSON 可继续省略。正文和附件不进入启动目录缓存，详情见[桌面 Skill 契约](desktop.md#skills)。

## 错误

标准 -32700/-32600/-32601/-32602/-32603 分别表示解析/请求/方法/参数/内部错误；-32000 关闭，-32001 容量，-32003 认证，-32004 不存在，-32009 冲突。传输 id 不是业务去重键，旧 turn/start 或 spawn 断线后先读状态，不自动重放。产品 requestId 语义见[桌面提交](desktop.md#submissions)。

<a id="goals"></a>
## Goal 模式

Goal 无需部署开关；`areal/capabilities.features.goals` 固定为 true，表示服务支持此能力。只有显式创建 Goal 后才会自动续轮。使用与恢复见 [客户端说明](../guides/clients.md#goals)，预算限制见 [配置规范](../guides/configuration.md#goals)。协议保留 Codex 0.145.0 协议基线，使用 AReaL 扩展，不声明支持上游 `thread/goal/*`。

### 客户端控制

所有修改需要 interact 权限及对应 Thread 授权；查询需要 observe。修改携带 `requestId`、`threadId`、`expectedRevision`，修改现有目标还需 `goalId`。同身份、方法和 requestId 的同参数重试返回原受理结果，不同参数冲突。去重命中先于 revision 校验；客户端收到冲突后读取新快照，不盲目重试写入。

| 方法 | 专有参数 | 语义 |
|---|---|---|
| `areal/goal/get` | `threadId` | 返回目标投影；没有目标时 goal=null，仍返回控制 revision |
| `areal/goal/create` | `objective, tokenBudget?, maxTurns?, maxActiveSeconds?, interactionMode?, inferLimits?` | 根 Thread 空闲且无待处理用户队列时创建目标并原子受理首轮；已有未清除目标时冲突 |
| `areal/goal/update` | `goalId, objective?, tokenBudget?, maxTurns?, maxActiveSeconds?, inferLimits?` | 在目标停止且清理完毕后编辑；保留目标 ID 和全部用量，不隐式启动 |
| `areal/goal/pause` | `goalId` | 持久化 paused、暂停用户队列并请求活动 Turn 取消；响应不保证清理已经完成 |
| `areal/goal/resume` | `goalId` | 校验预算、UNKNOWN 和宿主后恢复；活动容量不足时等待；队列因 Goal pause/Stop 暂停时一并恢复，其他原因的队列暂停需单独处理 |
| `areal/goal/clear` | `goalId` | 仅目标停止、无活动 Turn、无待处理用户队列或未清理资源时清除；控制 revision 递增，既有 Turn 归因、证据和计量记录保留 |

objective 为 1–4000 个 Unicode 字符且不能全空白。显式预算为正整数，maxTurns 包含首次根 Turn，maxActiveSeconds 统计活动时间。创建省略任一限制表示该项不限，不自动采用部署默认值；投影中未设限制为 null。更新省略字段保留原值，显式 null 移除相应限制。部署 max_turns/max_active_seconds 只校验显式提交的限制。update 必须至少修改一个字段，completed 目标只读。

已设置跨 Run Token 总预算的周期 Task 不允许通过目标文本重新推断预算，继续由 Task 控制接口维护。

GUI 仅提交目标文本及 inferLimits=true，不展示预算输入。create 的 inferLimits 不可和显式限制同时提交；update 的 inferLimits 要求 objective，清除旧限制并重新等待确认，保留 ID 和全部用量、不隐式启动。根 Agent 在执行工作前调用 goal_set_limits，解释用户明确指定的 token、轮次与活动时间（换算为秒）；没有指定的项不设限，任务正文中的数字不作为预算。推断请求及耗时也计入实际用量。模型至少需要三轮、allowlist 必须允许 goal_set_limits。旧数据中的数字限制保持原值；无派生元数据的旧记录可读取格式 1–14，下一次写入升级为 14；旧 Core 不能读取新格式。

resume 保留计量，不能使已经达到的限额失效；completed 不可恢复。resume 同时确认此前未知模型消费的保守预留，但不删除该预留，不将 accountingComplete 改回 true；工具 UNKNOWN 仍需独立检查与 acknowledge。普通 `thread/resume` 仍只恢复订阅和快照，不恢复 Goal 执行。暂停时保存原因，只有属于该次 Goal 暂停的队列暂停才可被 Goal resume 自动撤销。

投影包含 `threadId`、`revision`、`eventSequence` 和 `goal`。goal 包括 `id`、`threadId`、`objective`、`status`、`reason`、预算及计量、`activeTurnId`、`settling`、`waitingForInput`、`waitingForAgents`、`waitingForCapacity` 和最近报告 `report`、`reportTurnId` 和连续未报告计数 `unreportedTurns`。status 使用 `active / paused / blocked / completed / budgetLimited / failed`。`revision` 只随控制状态变化，eventSequence 随持久投影变化；get 和原子 resume 返回当前计量，流式用量不逐 token 发布 Goal 事件。持久状态和受理结果保存后发布；保存失败时仅发布内存中的 failed/SystemError，重启以保守恢复为准。

Token 准入不足的 Turn 终态为 `GOAL_TOKEN_BUDGET`，source 为 `core_goal_token_budget`；活动时间截止使用 `AGENT_RUN_TIMEOUT` 和 `details.goalDeadlineReached=true`。客户端以此显示目标停止原因，不将预算停止展示为内部错误。

goal.usage 包含 `inputTokens`、`cachedInputTokens`、`outputTokens`、`tokensUsed`、`reservedTokens`、`unknownRequests`、`timeUsedSeconds`、`turnsStarted` 和 `accountingComplete`。tokensUsed 仅包含已确认输入与输出，reservedTokens 单独展示且参与准入；未知统计不补零。timeUsedSeconds 包含根 Turn 内的执行和等待，不叠加子任务时长；崩溃窗口或缺失 usage 时 accountingComplete=false。该口径不保证 provider 计费绝对不超过 tokenBudget。

创建 Goal 示例：

```json
{
  "id": 20,
  "method": "areal/goal/create",
  "params": {
    "requestId": "goal-migration-1",
    "threadId": "THREAD_ID",
    "expectedRevision": 0,
    "objective": "完成指定模块的迁移，保持公共 API 兼容，并通过对应行为测试。",
    "tokenBudget": 200000,
    "maxTurns": 20,
    "maxActiveSeconds": 3600
  }
}
```

create 返回目标投影及首轮 turnId。事件 `areal/goal/updated` / `areal/goal/cleared` 携带 threadId、revision、eventSequence 及目标投影；clear 还携带被清除的 goalId。现有 `turn/started`、`turn/completed` 不改名也不改变 Turn 终态含义。Thread 新增可选 `goals:{revision,eventSequence,goal}`，子 Thread 使用 `goalOwner:{threadId,goalId}`；Turn 新增 `goal:{goalId,sequence,origin,predecessorTurnId}`，origin 为 initial/user/continuation。无 Goal 的旧数据按原方式读取，clear 保留控制 revision 以拒绝旧请求。

Goal 事件纳入现有 snapshot-and-subscribe 边界、权限过滤和背压规则。重新连接后使用完整快照替换客户端状态，再消费增量；不能以只读 get 与单独 subscribe 拼接而假设没有事件缺口。请求、响应和事件 schema 由 Rust 类型生成至 `schemas/areal-core-v1.json`。

显式 `limits.goal_recover_unknown_model_usage` 可让当前已确认暂时失败的求解请求在有限 Goal 预算内使用原完成恢复额度续跑。续跑前持久保留完整声明请求上界，不清除 UNKNOWN、已知用量或预留；`areal/model/unknownUsageReserved` 与 `unknownModelUsageRecovery` 审计记录原请求、所有者、失败类别和占额。该策略默认关闭，不确认取消、重启、其他请求或工具执行的未知状态；Goal 完成与用量完整性分别投影。

### 模型状态工具

| 工具 | 参数 | 权限和行为 |
|---|---|---|
| `goal_read` | `{}` | 从调用上下文读取当前目标、状态、预算和剩余工作；子 Agent 仅获得只读投影 |
| `goal_set_limits` | `{expectedRevision, sources, tokenBudget?, maxTurns?, maxActiveSeconds?}` | 仅根 Agent 在 limitsPending=true 时确认一次；每个显式值的 sources 必须逐字引用 objective，没有限制时传空 sources |
| `goal_update` | `{expectedRevision, status, summary, evidence, remaining, blocker?}` | 仅当前 Goal 的根 Turn；status 为 continue/complete/blocked；仅报告进展或提交结算申请 |

`goal_update` 接受 complete/blocked 报告后返回 `nextAction`，明确要求输出不带工具的最终答复；当前 Turn 结算前保持 active 属于预期状态，无需轮询或重复提交。压缩后的动态 Goal 指令同样保留这条待收尾状态，后续用户修订仍须处理。

goalId 和根线程身份由 Core 绑定，模型不能自报其他目标。summary 非空、最多 4096 字符；evidence 和 remaining 各最多 16 条、每条最多 1024 字符，总参数最多 32 KiB。complete 要求 remaining 为空且 evidence 非空；blocked 要求非空 blocker 描述具体障碍及解除条件。evidence 是模型提交的文字报告，可引用工具 Item、检查回执或产物；它不是独立的语义验收器。Core 校验报告结构、未消费的验证句柄、待处理输入、子任务和 Workgroup 结算状态；业务正确性仍依赖实际检查和模型报告。

`goal_update` 返回受理后的控制 revision，complete 在当前 Turn 正常结算前只是待处理申请。用户修改状态、steer 或排队追加输入会使旧申请失效；资源清理、持久化或子任务失败不得发布 completed。限制待确认时 Core 拒绝工作工具与完成报告；暂停、过期 revision、子 Agent、重复限制确认均被拒绝。引文只证明来源，预算数值的自然语言含义仍由模型判断，Core 不使用正则解释。模型不能通过工具创建目标、解除暂停、在确认后提高预算、清除目标或绕过审批；自然语言“完成”及普通 Turn completed 也不能直接改变 Goal 状态。

Rust 嵌入式调用使用 `Limits.goals: goals::Policy` 及 `Engine::goal_get/goal_create/goal_control`。自定义 Model 的 `chat_limited` 必须显式接受逐请求输出上限，`share_context` 保留预算归因；内置 HTTP adapter 已支持。自定义 Workgroup Factory 需实现 `executor_for_goal` 并保留传入 Budget；默认实现对有 Goal 的调用明确报错。普通 Turn 和独立 Workgroup 沿用原行为。

Goal 请求账本位于 `goals/<goal-id>.json`，发送前持久预留；主/子 Agent、原生 Workgroup、活动 Turn 摘要共享计量。确认结算的请求滚入不可变 `goals/requests/` 分段并汇总累计用量；热账本保留在途与未知请求，仍有 4 MiB 资源保护。默认没有累计请求次数预算。滚动不重置用量、不释放未知消费预留。clear 保留账本及归档，不提供自动账本 GC。API 仍为 areal.core.v1；快照格式 14 保留冷历史引用与有界 checkpoint 原文，并保护 Fork/Side 的持久会话语义。

Task Mode 在 Goal 之上提供 foreground/scheduled/background 任务、TaskRun、独立 Channel 与 Inbox。Goal create 同时返回 taskId/runId；Goal 内的 ask_user_question 可选 mode=async，headless 不等待用户。接口、预算与恢复语义见 [Task 契约](tasks.md)。timeUsedSeconds 包含协调 Turn 与 TaskRun worker 活动时间的并集，纯异步用户等待不计入。

普通 Turn 不设组合总时限。`thread/configuration/read` 的 `limits` 仅返回 `historyBytes`、`contextBytes`；已移除 `turnTimeoutMs`。模型、工具及显式任务预算继续独立生效。

模型请求将固定指令与历史放在前缀，将轮次、Goal/Task 当前状态、子任务结果和预算提示以内部 areal_context 角色保存在完整历史之后；Chat/Responses 按原位置将其投影为有来源标记的 user 状态数据，保持工具调用与结果相邻。动态提示在请求前以 `modelContext.value.type=areal_request_context` 持久化，按原顺序保留在对应输出之前；最新快照替代旧快照的状态含义，但不删除旧输入。最后一轮禁用工具或上下文压缩仍可能改变缓存前缀。缓存命中还取决于供应商与路由，不能由消息顺序保证。 App 参考数据使用同一追加上下文通路，不进入 Turn 的系统指令快照。变化的快照在完整历史之后以不可信 `areal_context` 数据追加；不重复未变化的快照，已观察到的清空追加空快照。只比较同类最近记录，保留 A→B→A 的每次变化；对象键顺序变化不增加副本。没有 App 引用的会话不新增消息。压缩检查点通过 `appReferenceSeen` 记录被压缩历史是否包含 App 引用。App 关闭后，即使旧快照已进入摘要，下一请求仍追加 `[]`。清空活跃 App 的内容则保留该实例及其空内容。旧检查点缺少此字段时，Core 首次从已保存的请求上下文记录解析该事实并持久化；摘要文字不能证明曾有 App 引用。旧指令快照和历史不改写。App 快照不证明当前仍然新鲜或已授权；压缩和宿主实时状态仍需既有的新鲜度及权限校验。

`thread/read {threadId,includeTurns:true}` 返回持久化 Turn/Item 历史；`areal/thread/inspect` 返回执行配置与工具视图；`areal/context/read {threadId,offset,limit}` 返回分页历史投影（limit 为 1–32）与指令快照，并省略不透明 provider context。该投影包含持久化的请求状态快照；旧版本未保存的提示无法恢复。它仍不是过去某次 HTTP 请求的精确重放。每次模型调用在预算预检和摘要裁剪后提交的 Engine 消息通过 `areal::trajectory` 的 `gen_ai.input.messages` 记录；查询已导出的轨迹需使用部署的遥测后端。该字段是协议适配前的逻辑消息；完整适配后的请求使用以下独立字段，不能把两者混用。

`areal/thread/inspect` 的 `tools` 是当前配置的工具定义视图。`authorizedToolNames` 是按当前线程的权限和可用能力筛选的工具名列表，供客户端处理显式允许或禁用规则。呈现预设可以将某个名称的 schema 延迟到后续请求，不能据此把工具从权限范围删除。客户端不应把 `tools` 当作下一次模型或推理强度切换时的授权名单。实际发给模型的菜单还会经过原生、MCP 和程序目录的投影；可以在模型请求审计中核验。[配置指南](../guides/configuration.md#原生工具菜单)说明选择顺序与回退。

### 持久轨迹协议

传输使用标准 OTLP HTTP/protobuf 的 `ExportLogsServiceRequest`，不是 Arena 私有请求。`areal.trajectory/v1` 是本项目公开的、带版本的 Agent 轨迹语义约定，`areal.*` 是自定义 OTLP 属性，不是 OpenTelemetry 标准属性。任意标准 Collector 可以接收并转发这些日志；独立接收端和其它生产者可依据本节实现轨迹解析，不需要安装 Harness 或 Arena 的包。普通日志缺少 Turn 身份或终态时，不能推断为完整 Agent 轨迹。

Harness 使用 `service.name=areal-core` 标明自身，并通过 `service.instance.id`、`areal.thread.id` 和 `areal.turn.id` 标识安装实例、会话与轮次；该服务名不是接收端必须绑定的产品身份。接收端认证决定数据归属，日志中的属性不能替代认证账号。Collector 分发时应保留事件身份、原始请求字符串、版本、时间和清单，不能通过重写属性或丢弃事件后继续宣称原轨迹完整。多个接收端的配置与故障边界见[多接收端分发](../guides/configuration.md#持久轨迹导出)。

持久 OTLP Logs 通道在每个 Turn 的事件中附加 `areal.trajectory.schema_version=areal.trajectory/v1`、`areal.event.id`（UUID）和从 1 开始的 `areal.event.sequence`。`areal.turn.completed` 附带 `areal.turn.event_count`（含终态）与 `areal.turn.events_sha256`：按序号把 UTF-8 `sequence:event_id\n` 拼接后计算 SHA-256。序号在尝试排队前分配，因此内存拒收、磁盘淘汰、传输缺失会留下缺口。接收端只有在清单、连续序号、唯一身份全部匹配，且无采集截断时才能确认送达完整；终态缺失、旧协议或协议字段缺失须保留未知，不能从 DONE 推导完整。正常执行结果与送达完整性独立。

运行中结算的 `areal.turn.completed` 事件与本轮最终回执使用同一个 `status`，结束事件名本身不代表成功。若有 outcome，记录 `areal.turn.outcome.code/class/source/reason` 所对应的四个独立属性（reason 只取已知的公开标识）；另可有 `areal.turn.interruption`、`areal.turn.stop_requested`、`areal.turn.core_shutdown_observed` 与 `areal.turn.settlement_issues`（以逗号分隔的已知原因标识）。不会将错误原文或 details 整体写入这些属性。失败 span 标为 ERROR；中断保留独立状态。重启修复完成后在新进程本地记录 thread/turn 及原因，不补造上一进程的结束事件。

| 属性                                                                 | 契约                                                                                                                                                           |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `service.version` / `service.build.revision` / `service.build.dirty` | 资源中的包版本、构建提交和构建时是否有本地修改；缺少 Git 构建信息时为 `unknown`。源码包构建可显式注入 `AREAL_BUILD_REVISION` / `AREAL_BUILD_DIRTY`             |
| `areal.model.request.id` | 每个 Engine 模型调用的本地 UUID，与本地请求审计的 `requestId` 相同；收流前的 HTTP 重试共用它。它不是供应商请求 ID，不会作为新请求头发出 |
| `areal.model.adapter.version`                                        | `areal.model/v1`                                                                                                                                               |
| `areal.model.request.protocol` / `.transport` / `.purpose`           | `chat-completions` 或 `responses`；`http` 或 `websocket`；`solve` 或 `summary`                                                                                 |
| `areal.model.request.history_thinking` | 本次请求采用的 `preserve` 或 `omit`；缺少字段的历史记录保持未知 |
| `areal.model.request.body` / `.sha256`                               | 协议适配、媒体解析、工具 schema 和采样配置应用后的完整请求 JSON **字符串**及其原始 UTF-8 SHA-256；不含认证头。字符串不转成 OTLP 嵌套对象，避免重序列化改变摘要 |
| `areal.model.request.wire`                                           | 本地 WebSocket 发送尝试返回后记录的 JSON，可含 `previous_response_id` 和增量 input；派发前停止不记录，发送报错不证明对端收到。`.body` 保留完整输入                                           |
| `gen_ai.response.id` / `.model` / `.finish_reasons`                  | 供应商实际返回的响应 ID、模型名称与结束原因；未返回则缺省，不根据请求别名推断 checkpoint                                                                       |
| `areal.model.response.accepted`                                      | 响应是否被 Engine 接纳。对求解请求，最终回答被接受或至少一个工具调用获准派发才为 true；此前被丢弃的响应仍计用量。该字段不评价答案质量或工具执行成败                                                   |
| `areal.model.response.status` / `.incomplete_details` | Responses 返回的状态与不完整原因；`finish_reasons` 优先保存实际 `reason`，否则保留终态 status |
| `areal.model.response.usage_details`                                 | 已收到的细分 token 用量；未知值保持未知。取消排空期收到的用量同时记到请求和 Turn                                                                               |
| `gen_ai.tool.call.arguments`                                         | 模型原始工具意图                                                                                                                                               |
| `areal.tool.call.effective_arguments`                                | hooks 与运行时句柄解析之后真正提交给执行器的参数                                                                                                               |
| `gen_ai.tool.call.result` / `areal.tool.result.projected`            | 执行结果与 Core 处理后的结果投影；后续模型真正收到的观察以该次 `.request.body` 为准                                                                            |
| `areal.tool.outcome`                                                 | `succeeded`、`failed`、`cancelled`、`unknown` 等执行结论，不能仅凭没有异常推断成功                                                                             |

`areal.duration_ms` 按事件类型解释：模型事件记录从客户端准备请求到响应消费结束的逻辑调用耗时，包含网络、服务端排队和内部重试；工具事件记录工具执行耗时；Turn 终态记录完整 Agent 执行耗时。它们都不包含后台上传等待，且模型调用耗时不等于纯服务端推理时间。客户端状态中的模型耗时汇总范围见[配置指南](../guides/configuration.md#持久轨迹导出)。

采集内容受共享预算约束，丢失时标记 `areal.capture.truncated`；完整 JSON 未展开只标记 `areal.capture.json_fallback`。接收端可保留不完整轨迹用于排障；文本 SFT 转换还需校验完整性、成功且被接受的请求、工具链、不可变来源摘要与独立质量验收。多模态外部 URI/本地文件不保证可重取，协议不包含 token logits，不能宣称支持精确多模态重放、soft-logit 蒸馏或 RL rollout。具体配置见[持久轨迹导出](../guides/configuration.md#持久轨迹导出)。

模型输出 `gen_ai.output.messages` 的 `tool_call` part 同时记录检索用的 `arguments` 与原始字符串 `arguments_json`，后者保留参数空白、键序和转义；缺少该字段的历史记录不能用重序列化伪称原文。`model.history_thinking` 默认保留历史 thinking；省略模式仍需下游按相同策略构造实际 tokens，制样应区分请求快照与引擎实际输入，详见[轨迹制样与 SFT](../guides/training-data.md)。

工具执行记录包含可选 `originalArguments`，旧记录可继续读取。参数语义未被 hook 改写时，历史保留原始 JSON 字节。Responses 完成响应按终态 `output` 顺序保存为内部 `modelContext`，保留 reasoning、助手消息的原始 `phase`、消息 ID 和工具调用字段；不根据展示阶段推测或补写供应商未提供的 `phase`。流式展示文字与该完成输出关联，后续请求不重复正文。匹配未改写调用时保留原始 item；hook 改写仍回放实际模型参数，未派发的调用不制造工具结果。Chat 投影保留可见文字及执行调用，不发送 Responses 元数据。旧历史保持原有兼容投影。终态校验失败不释放工具；完成输出的正文和兼容包装不重复计入上下文估算。上下文压缩将请求快照和关联输出作为同一保留单元，压缩后重新建立缓存前缀。

Chat Completions 的 HTTP 适配会把所有纯文本 system 消息按原有相对顺序合并到请求开头，以兼容只接受首条 system 的聊天模板。非 system 消息的先后顺序保持不变；这不会修改持久历史，也不会改变 Responses 的消息及 encrypted reasoning 回放。动态状态变化因此可能降低 Chat 协议的缓存前缀复用率。

摘要超过 16 KiB 时，Core 在既有空闲期限和取消规则内继续读取流到结束，收集尾部用量后再拒绝摘要并执行原有有限格式重试。不会仅因摘要超长而丢弃已到达的用量；确实缺失的用量仍保留为 UNKNOWN，不自动恢复 Goal。

新请求状态使用内部 `areal_context` 角色持久化。Chat 将其按原位置投影为 user 状态数据，并在开头加入固定解释规则；这些状态不构成新增用户授权，权限和预算仍由 Core 强制执行。真正的 system 规则继续合并到开头以兼容仅支持首条 system 的模板。Responses 同样在原位置投影为标明来源的 user 状态数据，不把动态轮数或子任务结果提升为全局系统指令。旧历史中的 system 快照不自动迁移，因此旧会话可能直到压缩或新建会话后才能完全获得稳定前缀。仅完全相同的 headless 静态提示在可见历史中去重，动态状态回到旧值仍追加事件。

Goal 提示投影不携带 eventSequence 或逐请求累计用量/时钟，只保留 usage.turnsStarted；完整账本仍通过 goal_read 和 Goal API 读取。相同的最近 Goal 快照不重复注入；revision、报告或状态变化会追加新快照，A→B→A 不会误删最后一次变化。该裁剪仅影响模型提示，持久 Goal 账本与预算执行不变。

HTTP 模型收尾轮保留当前可见工具 schema，通过 `tool_choice=none` 禁用调用，同时将解码和执行额度设为零；供应商若仍返回调用会被拒绝。工具定义和固定委派指令不因正常收尾而删除，从而保留可复用前缀。无 `tool_choice` 能力的自定义 Model 适配器继续接收空工具列表。权限变化仍即时调整工具可见性，缓存不覆盖授权。

Goal 的 steer（包括向计量子任务发送 `agent_send_input`）立即持久化，但不丢弃在途模型请求。Core 等待该响应结算，再于工具派发前处理待接收修订；旧响应的工具调用被丢弃，已知消费仍准确计入一次。既有 idle、显式 Goal 期限及取消保持有效，真正缺失的用量仍为 UNKNOWN。普通无 Goal 计量的 Turn 保持即时 steer 行为。

### 本地轨迹启停控制

`areal trajectory set-enabled <true|false> [--expected-revision <sha256>] --config <file>` 仅修改现有配置中的 `[trajectory].enabled`，使用共享配置文件锁和原子写入，保留格式、注释、其它字段与队列身份。启用需要已配置合法 HTTP(S) 接收地址；不创建接收端配置。`status` 和控制响应包含可选 `config_revision`（原始文件 SHA-256；文件缺失为 `missing`）。旧版本缺少此字段时客户端不得假设支持启停。省略 `--expected-revision` 时也绑定命令本次载入的文件哈希，拒绝读取与写入之间的并发变更。陈旧版本拒绝写入；`set-enabled true` 从关闭变开启时自动补传仍保留的失败记录并保留服务端退避，已开启时不重置尝试次数。`sync-config --resume-retained` 为仓库外配置工具提供相同的显式恢复语义。已有 Core 的新采集装配由客户端安全应用，CLI 不取消运行中任务。见[配置指南](../guides/configuration.md#持久轨迹导出)。

### 子任务停止与计量收尾

`agent_cancel` 接受 `{threadId,mode?:"graceful"|"force"}`，默认 graceful。两种模式立即停止继续执行当前响应的工具和启动下一请求；graceful 为已发请求保留最多 60 秒结算，force 为 1 秒，均受原 Goal/研究 worker 剩余期限约束。重复取消不延长期限；收尾中改为 force 会缩短期限。它不保证生成交接报告，也不保证 provider 返回 usage。`agent_send_input` 可先要求作者提交交接。外层 Turn 在期限内继续驱动取消中的生成循环，不能先丢弃响应 future；首包前的已发请求也遵守此规则。截止仍缺最终用量时，原账本保留 UNKNOWN 和预留，不补零、不追加预算。崩溃后的未结算请求仍按原恢复契约保留未知，不声明支持 provider 用量补查。

`agent_read/wait/cancel` 返回 `stopRequested`、`resourcesReleased`，并在 Goal 子线程上附 `accounting.{usageSettled,pendingRequests,unknownRequests,scope}`。这是当前 child turn 的计量状态，不能代替整棵 Goal 的账本。快照 `activity` 提供已记录 item/tool 数及最后工具身份/状态；它不是心跳时间。取消请求返回成功不等于 settled；只有清理完成后才能接管文件。短 wait 超时、源码 SHA 不变或旧交接文字都不能单独证明线程卡死。

对共享子轮次，`stopRequested` 表示已有受理依据的停止请求；父轮清理、Core 关闭或旧记录的 `interrupted` 状态本身不构成依据。无法判断的旧记录省略这个可选字段；受管执行自身已持久化的取消仍为 true。

### 压缩后的精确工作片段

checkpoint 恢复最多保留 8 组接口导向文件片段，序列化内容总计不超过 4096 本地估算 tokens；每组最多 40 行，超长行不保留。保留已观察的路径、SHA、行号和事件引用，不保留编辑句柄。当前实现优先接口文档及源码声明附近的精确文本，不声称完整覆盖或经过语义验证。后续回执中的新 SHA 使旧版本片段失效；没有新回执不代表磁盘未被外部改动。原需求仍权威，摘要与片段只作为历史证据。

`contextCompactionCandidate` 持久记录压缩切点、保留 item 数、前后估算、固定开销、usage 校准、targetMet 及 wholeLatestRound。它在 checkpoint 提交前保存，不能单凭该 audit 声称安装成功；须核对实际 checkpoint 的 throughItemId。文件视图在首次工具结果记录时生成，历史回放不追溯重写旧 provider 上下文。

摘要请求已观察的 usage 立即累计到 Turn；即使取消或拒绝摘要而不提交 checkpoint，也保留已知消费。取消收尾的新 usage 仅追加一次；缺少最终用量仍保留 UNKNOWN。

未收到 usage 事件时 Turn usage 保持缺省，CLI 不输出伪造的零消费；提供方明确返回全零 usage 时仍保留该记录。

嵌入式 Rust 宿主显式构造 NativeFactory/NativeExecutor 时需提供 `worker_limits: Limits`，把累计预算和上下文策略传给 worker Engine。NativeExecutor::new 提供预算无限的默认值；单请求工具保护仍由 tool_call_limits 指定。

`ModelCapabilities` 和 `ModelOptions` 增加可选窗口/输出元数据；自定义 Rust 结构体字面量需补齐新字段或使用默认值。客户端协议中的 `ModelParameters.contextWindowTokens` 为新增可选字段。

CLI 保持 `--input-file` 的 2 MiB 上限，以有界读取在 JSON 解析前校验；可用 `--input-error-file` 写入不含正文的结构化拒绝 `INPUT_ENVELOPE_TOO_LARGE`。Arena Runner 将该原因及公开输入准备失败 `PUBLIC_INPUT_NOT_ACCESSIBLE` 投影到既有 outcome，不再统一报告缺少 Core Turn。媒体工具失败仍是可恢复工具结果，解码失败 details.reason 为 `MEDIA_PREPROCESS_FAILED`，不伪造一次终止 Turn。

不存在规则文件时，项目规则加载不申请 Runtime Scope，也不插入空规则说明；发现规则文件后才创建受限 Scope，权限拒绝仍在模型请求前使 Turn 失败。

项目指令由 Engine 在每个 Turn 首次模型请求前加载，并保存为 `instructionSnapshot`。按工作区根到 Thread `cwd` 的目录链读取 `AGENTS.md`，来源路径随正文写入快照；不新增 API 字段，已有仅根文件项目保持兼容。正文合计超过 32 KiB、无效 UTF-8、符号链接或超过 64 层的目录链使 Turn 在请求模型前失败，不截断规则。作用域、优先级与 cwd 路径别名见[客户端指南](../guides/clients.md#历史恢复与观测)。

指令快照包含 root/cwd 链的 `checkedFiles` 观察，缺失、空文件与已加载文件分别表达；不会为未知子树推断规则已检查。动态工具 `edit_files` 将有界多文件创建/替换组合到现有原生执行链，不增加 Runtime 协议；逐文件状态、兼容入口及 allowlist 约束见[工具合同](../guides/tools.md#关联文件编辑与环境事实)。


Shared Browser 的旧 Thread 固定工具包追加已实现，方法为 `areal/thread/tools/attach`；请求、回执、存储版本与回退限制见[Browser 契约](browser.md#10-旧-thread-与多客户端新增-core-接口)。工具准备仍是设计契约；只读观察使用 `areal/thread/observe`。`thread/resume` 保留 Host 绑定语义，并可协商上述有界显示响应。

Core 可通过默认关闭的实验配置，在请求投影与检查点证据中有界保留完整文件参考；执行等待仍由 Runtime 管理。参考回取、非交互 stdin 和连续失败上限见[配置指南](../guides/configuration.md#参考保留与有界工具恢复)。

Rust `Limits` 与 `ResolvedCoreConfig` 增加上述实验控制字段及 `command_stdin_closed`。直接使用完整结构体字面量的调用方需补齐字段，或使用 `..Limits::default()`；默认值不启用四项实验策略。

## 空闲回收

`areal/server/status` 的 `queues` 由 Core 当前线程状态生成，只包含有待处理或运行消息的队列，字段为 `threadId`、`paused`、`pending`、`running`；不返回消息正文或配置。

`areal/server/status` 返回 `idleForMs`，表示当前执行实例连续无工作的毫秒数。Core 重启、活动工作、持久 thread/turn 的最新变更都会收紧此值；只读观察和连接心跳不延长空闲时间。该字段不作为执行完成的独立凭据。

`areal/server/drain` 新增可选 `idleTimeoutMs`（1–604800000），仅用于 `strategy:"ifIdle"`。Core 在准入门外盘点空闲时长、Runtime 与其它资源，随后在门内核对准入代际；盘点期间即使一个新 Turn 已经结束，这份旧证据也不能用于关闭服务；不满足时拒绝且保持准入开放。满足时关闭新工作准入并执行既有安全排空。控制面必须继续验证排空响应和 writer 隔离凭据，再销毁沙箱。旧客户端省略此字段时行为保持不变；不支持该字段的旧 Core 不能用于自动空闲回收。
## 工具并发与执行进度

Turn 运行期间，Core 在保存工具调用意图、更新执行记录（含权限记录）和结算结果时，同步更新 `thread.updatedAt`。该字段以 Unix 秒计，同一秒内的多次提交可以相同。系统时钟回拨时，工具提交和本轮结束保留较晚的时间。调用 `thread/read` 和 `thread/list` 不会刷新时间。

工具执行按注册后端分类，`ToolPolicy.parallelReadCalls` 范围 1–4，默认 1 保留串行；并发性能候选须通过部署显式开启。连续的可信内置 `read_file/fs_read/fs_list/fs_stat/search_files` 可并行；写入、进程输入与游标、协调状态及外部同名工具形成顺序屏障。连续安全区段内按空闲槽滚动补位，遇到屏障必须先排空。匹配调用的全局 hook（精确工具名或 `*`）会使该调用串行；不匹配的全局 hooks 不阻塞读取。本 Turn 有冻结的插件 hooks 时仍保守串行。启用重复失败门禁时，不同工具或参数的独立可信读取仍可重叠；同工具、同 JSON 参数须先等前次结算，已触及门禁的调用单独结算后才可继续。有限输出额度对可信读取逐调用预留有界收据与参数转义空间，并保留最终交接额度；空闲槽只使用尚未预留的容量，结算后回收未使用部分。余额不足以容纳并行收据时退回串行；不足以执行下一调用时返回未执行交接。收据违反预留约束时停止补位，保留已结算结果。每个调用独立准入、持久化意图和结算，部分失败先收齐在途结果；取消与 UNKNOWN 不自动重放。

普通工具的待审批意图与执行资源分开；批准后重新核对原操作再进入执行，等待批准不占叶子执行名额。嵌套程序只取消它拥有的命令；读取已有进程输出时，到期只结束本次观察。收据已确认或能证明尚未提交的取消与已提交、效果未决的 UNKNOWN 分开；不重放原操作。程序内的显式 `readBatch` 与模型顶层读取共用调度窗口、持久化准入顺序和输出预留规则。同一路径的重叠读取若观察到不同文件摘要，隐式自动版本会标记为歧义并要求重新读取或显式传入 `fileVersion`。

对可写委派，若工作区版本无法完整验证（例如 linked worktree），且会话能直接重读原生文件，等模型时不预占整轮独占。首次需写时先取得独占租约、拒绝当前请求及同一回复的尾部。必须在租约内取得新的直接读取回执，并由后续模型请求实际观察到，再基于新证据决定是否写。存储滚动和上下文压缩会保留待确认的冲突回执，随后保留一条合格的新读回执。只有实际携带该 Core 条目工具回执的求解请求返回且响应被接纳，才确认该阶段；旧调用 ID、摘要或被打断的请求都不能解锁。初始就没有独立重读入口，或有已冻结的插件 hooks 时，保留保守隔离。原本可验证的工作区在模型等待期间失去可验证性时，同样丢弃旧版本句柄并要求重读；此时若没有直接读取入口，应交回任务。可改工作区的子任务 hooks 随其原 Turn 结算；未确认交接时不报告资源释放。

隔离 worker 继承父部署的纯 `ToolPolicy`，不复制外部工具、hooks、插件或凭据；父部署存在全局 hooks 时读取宽度保守为 1。订阅适配器保留 Core 的 `parallel_tool_calls` 布尔值，实际执行仍受 Core 屏障约束。

订阅目录显式声明 `use_responses_lite=true` 时，适配器为未指定的 `reasoning.context` 补入 `all_turns`；目录声明 `support_verbosity=true` 且默认值有效时，补入 `text.verbosity`。显式请求值优先，不按模型名猜测。目录、账号切换与缓存失效同步清理能力提示；缺少能力声明时不补默认值。这只对齐请求协议，不能证明推理连续性或性能收益；响应中的实际模式仍须检查。

Core 的通用 Responses HTTP 传输发送稳定的 `session-id/thread-id`，并保留上游首次成功返回的 `x-codex-turn-state`，覆盖自定义 provider 入口。状态按模型构建作用域（端点或凭据重建时改变）、Thread、Turn 和请求用途隔离；同一不可变模型的克隆共享作用域。一个模型工厂共享最多 128 项，空闲 30 分钟回收、单值上限 8 KiB；过期或被回收的旧租约不能回填新槽。无所有者时不发送路由头，Chat Completions 与 WebSocket 行为不变。不改请求正文或重试策略。Core 审计在收到响应时记录路由头存在性，不记录不透明值，也不据此证明服务端缓存命中。

Responses HTTP 请求以 `x-areal-thread-id`、`x-areal-turn-id` 和 `x-areal-model-purpose=solve|summary|permissionReview` 携带可信 Core 的不透明所有者身份，不改写模型输入。无所有者的标题或探测请求不共享路由状态。订阅转发据此发送稳定的 `session-id/thread-id`；只在内存中保留服务端首次返回的 `x-codex-turn-state`，同一账号 revision、模型、Thread、Turn 和请求用途内复用，不跨 Turn。账号变更或关闭清空状态；迟到/取消响应不能重新填入已清理项。最多 128 项、空闲 30 分钟回收，单值上限 8 KiB；审计只记录 `sessionIdentitySent`、`turnStateSent` 和 `turnStateReceived` 三个布尔字段；可选桌面审计保留它们，不存储不透明路由值。不增加 POST 重试，不修改上下文、工具执行或用量未知的语义。缺少上游路由头时保持普通完整请求。

Rust `ToolPolicy` 的穷举结构体字面量调用方需要补上 `parallel_read_calls` 和 `completion_focus`，或使用 `..ToolPolicy::default()`；旧部署 JSON 可省略该字段并保持串行。

原生 Runtime 工具结果提供 `turnElapsedSeconds`，表示当前 Turn 的真实已用秒数，便于模型遵守用户显式时限。该事实不构成新任务、自动完成或验收结论；不额外插入用户消息，也不装饰协调回执，以保持已消费回执的版本判断。 Workgroup 重复成功检查点不把该时钟元数据计入结果身份；真实工具输出或已观察源码字节变化仍会阻止检查点。

共享模型池的 `requests` 和 `ModelLoad.startedRequests` 统计本地请求准入，包括 HTTP 内部重试；`inFlight` 与 `occupiedSlotSeconds` 不包含退避，重新排队计入 `waiting`。取消可发生在准入与上游观察之间，这类预留仍保留 UNKNOWN。字段类型保持不变；统计不等于服务端实际推理或计费。


## 本地执行轨迹查看

`areal/execution/trace` 是只读操作，接收 `threadId`、可选的 `executionId`、`workerThreadId` 和既有历史 `cursor`，返回有界历史 `page`、当前 `activeTurn`、来源身份、委派 `executions`、只有父会话关系的旧子代理来源、队列、`readAtMs` 和 `stateConfirmed`。继续跟随 `page.nextCursor` 和 `executions.nextOffset`；延迟读取的大条目沿用既有历史分片合同。来源不可读取表示读取失败，不表示执行未发生。

未指定 `executionId` 时读取给定会话；指定时由 Core 核对该会话的委派归属，通过既有共享子会话或可信工厂读取隔离 worker。`workerThreadId` 只能选择该隔离执行已绑定的尝试历史。读取不创建第二个 Store owner，也不重放执行。

`areal/execution/traceResult` 接收 `threadId`、`executionId`、`workerThreadId` 和 `uri`，返回原始工具结果 `bytes`。Core 核对委派归属、该 worker 持久历史中的结果引用以及 blob 身份和完整性；原始结果读取上限为 32 MiB。

Turn 的 `trace` 增加 `startedAtMs`、`queuedAtMs`、`queueDurationMs` 和 `activities`。活动记录用 `afterItemId` 保留稳定显示锚点，并包含种类、逻辑调用、实际尝试、可选工具 `callId`、起止时间、实测 `durationMs`、`firstContentMs`、可选用量、状态和错误。流建立前的 HTTP 内部重试分别保留尝试及等待。原有 `generation.durationMs` 保留用于生成速率的较窄含义。工具执行增加 `startedAtMs`，队列条目增加 `queuedAtMs`。执行投影提供可用的 `durationMs`、`startedAtMs` 或实时 `elapsedMs`；交付回执版本排除会变化的经过时间。

读取旧历史时新增字段缺省。恢复时将未完成活动标记未知，不补造结束时间。隔离 worker 的旧活动快照不证明其仍在运行；`stateConfirmed: false` 保留最后已知记录并停止延长计时。本地记录属于权威会话历史，独立于 OTLP 导出设置。使用方式见[轨迹排查](../guides/execution-trace.md)。

`ToolExecution.parentCallId` 是可选子调用关联字段，旧记录缺省为无父调用。程序化工具共享原生执行链及预算；子调用保留事实，模型历史只投影父调用，见[程序工具契约](../guides/programmatic-tools.md)。

完整请求预检与自动压缩共享有效 usage 校准；Responses 摘要可保留原前缀及工具 schema，但工具执行预算始终为零。新增默认返回 false 的 `Model::supports_prefix_summary()`；自定义适配器仅在支持尾部维护指令与禁用工具协议时声明 true。审计和回退条件见[上下文管理](../design/context-management.md)。

`model.summary_quoted_retry`（`AREAL_HARNESS_SUMMARY_QUOTED_RETRY`）默认省略/false，仅显式开启时在既有第二次摘要额度内把格式失败的保留前缀切为引用证据，不增加重试或预算。格式验收不证明语义准确；已观察到的公式失真仍是负面证据，该策略及 `summary_preserve_prefix=false` 都不能直接视为语义恢复通过。普通请求截断、空回复仍按独立失败与 usage 契约处理。

`ToolPolicy.compact_tools`（JSON `compactTools`，默认 false）投影常用原生入口及 `tool_search({query,limit?})`；发现的 schema 在下一次请求生效，每 Turn 重置，仍受现有 registry 和 allowlist 限制。`ResultViewPolicy.repeated_observations`（`repeatedObservations`，默认 false）对重新观察后相同的内容附持久原文引用。`environment_info({cwd?,executables?:[{name,kind}]})` 返回有来源与指纹的事实；`task_state.environmentFacts` 是有界历史观察，不自动证明当前状态。具体范围和失效条件见[工具](../guides/tools.md)。

精确搜索当前已提供的常用原生工具名时，`tool_search` 返回该工具摘要并附 `schemaStatus:"already_available"` 与 `schemaLocation`，指向现有直接定义或 `tool_program` 中的 `tools.NAME` 定义。匹配忽略两端空白及 ASCII 大小写，不增加加载集或直接调用入口。原有 lazy 检索为空时，先识别句子中完整的常用工具名；仍为空时才匹配当前授权的完整延迟工具名。保持既有常用工具优先级，不因附带名称额外加载 schema。延迟结果按名称排序并遵守 `limit` / `truncated`；仅返回的工具进入加载集，下一请求生效，不返回 `already_available`。未授权、未知名称及 MCP 搜索沿用原行为。默认开关和执行预算不变。该反馈修复不构成实际模型轮次或 token 改善的证据。

原生导航的 `read_file` 支持 `column` 与 `expectedSha256`，对超长行提供版本绑定的 `nextRead` 续读，不伪造完整行；详见[工具合同](../guides/tools.md)。程序调用 `tool_program` 增加可选 JSON 对象 `input`，与代码合计受原 64 KiB 限制，作为隔离解释器实参而非源码执行；无 input 的旧调用保持兼容。`verify_command` 对 Blender Python 验证要求显式非零异常退出码，收据包含 `exitContract`；详见[程序化工具](../guides/programmatic-tools.md)。

`tool_program` 的执行前语法错误可附加 `phase:"parse"` 与有界 `guidance`；仅在 `executed=0` 且无子收据时声明未执行原生工具，原 `error` 不变。运行期错误保留已发生效果，不自动修补或重试。搜索正则语法错误也可附带有界用法提示。仅程序化模式的目录按工具分段展示说明与原参数 schema；工具可达性、授权与预算不变。
