**中文** | [English](local-service.en.md)

# 共享本地服务

**仅供隔离验证的浏览器部署。** Host 启动时读取私有目录下的 `host/browser-candidate.json`，固定 projectId、principal、generation 和同用户监督端 `browser-provider.sock`。部署方在私有 `browser-grant.json` 中绑定主体、本代 Host、provider、目标及 view、browse、capture 和针对具体命令的 intent。验证入口为 `scripts/shared-host-schedule-smoke.mjs`。默认安装不配置此入口。Unix 协商 `browserServiceV1` 后将 context 和写入 commandId 放在 params 内。Unix 和 Noise 均拒绝 frames=true。

Electron 先核对系统服务归属，认证并附着兼容的现有 Host。仅确认缺席后才启动独立 Host。普通关窗保留应用，退出只清理本端连接和资源。其他客户端、运行中的对话、定时任务与 Remote 可继续使用原代。

底层服务已支持 `{kind:"host",hostId,generation}` owner 和 `OwnerLifetime`。可信宿主独占生命期写端，通过 `AREAL_SERVICE_OWNER` 与 `AREAL_SERVICE_LIFETIME_FD` 向服务启动入口传递身份与读端。旧 GUI 环境入口仍可用，两组环境不能混用。描述中的 Host owner 是扩展类型，旧严格客户端必须拒绝未知类型，不能据此接管或停止服务。真实进程检查使用 `python3 scripts/host-lifetime-smoke.py`，验证 owner 匹配、管理客户端退出后服务存活及写端 EOF 后的整链清理。

TUI 与 Web 启动入口通过共享 Host 激活项目。普通 `areal service ensure` 委托共享 Host，可信 Desktop Main 保留旧 GUI-owned 路径。每个 `areal service-host` 在生命周期宿主下管理一组 Core/Runtime。运行平台沿用[Runtime 边界](../guides/runtime.md)。

## 公共入口

已登记项目的历史读取使用固定的数据目录，不以供应商配置、密钥或执行部署完整为启动条件。`areal/server/status` 分别返回 `readReady` 与 `executionReady`；执行装配失败时，`configuration.error` 提供诊断，历史与回执仍通过原鉴权入口读取。这类发送返回 `EXECUTION_CONFIGURATION_UNAVAILABLE`，不发起模型请求。单个模型或凭据不可用由具体请求准入拒绝，不关闭配置控制器；`executionReady` 表示执行部署已装配，不保证所选模型可执行。已声明配置管理能力的服务沿原修订和回执热应用修复；只有执行部署未装配的基础读取服务需要沿已有安全重启流程恢复。读取成功不结算 UNKNOWN 回执，也不自动重发旧提交。Store 损坏、项目身份或权限错误仍正常失败。

```sh
target/debug/areal service ensure --workspace /absolute/workspace --json
target/debug/areal service list --json
target/debug/areal service status --json
target/debug/areal service restart --json
target/debug/areal service stop --json
# 显式取消当前工作并等待结算
target/debug/areal service stop --instance INSTANCE_ID --cancel --json
target/debug/areal web
# Desktop Main 获取同一描述，不打开浏览器
target/debug/areal web --json
```

`ensure` 和 `restart` 接受同一组本地参数：`--config`、`--workspace`、`--data-dir`、`--allow-write`、`--allow-network`、`--allow-concurrent-writes`、`--workgroup-policy`、`--workgroup-toolchain`、`--command-timeout-ms`、`--desktop-process-timeout-ms`、`--command-output-bytes`、`--runtime-max-processes`、`--runtime-max-scopes`、`--runtime-max-operations`、`--model-endpoint`、`--model-protocol`、`--model`、`--model-provider`、`--api-key-env`、`--desktop-config`。`--agent id@revision` 是 TUI/headless/exec 创建 Thread 时的客户端选择项，也可与远程 `--endpoint` 同用，不改变本地服务身份。默认工作区是当前目录；服务监听随机 loopback 端口。未配置模型时可启动管理服务，运行模型任务仍需有效配置。

启动 GUI 前可显式设置 `AREAL_CORE_SANDBOX_PROFILE=native`，或在 `areal service ensure/restart` 使用 `--sandbox-profile native`，请求原生 Runtime 沙箱。默认仍为 `full-access`。此选择纳入部署兼容性；切换时需先停止活动任务并显式重启服务。只有 Core 验证原生隔离能力后，Side 对话才提供只读访问当前工作区文件的选项。原生隔离不可用时启动失败，不降级为 full-access。

`--desktop-process-timeout-ms` 设置桌面 PTY 的超时（1..86400000 毫秒），与普通命令超时独立。该值纳入服务身份，配置变化需要安全重启；GUI 使用 24 小时上限。

`--runtime-max-processes` 设置此服务所有祖先/子 Scope 共享的 Runtime 活跃进程上限，默认 `16`，接受 `1..4294967295` 的整数。该值纳入服务配置身份；修改后 `ensure` 不会静默复用旧容量的服务，应在任务停稳后安全重启。它独立于 Core 的 `max_active_turns`，不增加 Goal 时间或用量预算。

无模型费用的进程容量回归可运行 `python3 scripts/runtime-capacity-smoke.py --bin-dir target/debug`：验证底层 `areal-runtime` 默认容量拒绝第 5 个并发进程，显式容量 32 允许 6 个子 Scope 同时执行并清理。测试默认原生沙箱；`--sandbox-profile` 可显式选择与待验证部署一致的 profile，不自动降级。

`--runtime-output-bytes` 独立设置部署及后代 Scope 的累计输出预算（须覆盖 `--command-output-bytes`，最多 16 GiB）；省略时使用 `max(512 MiB, command_output_bytes)`。如需沿用旧限制，可显式将两项设为相同值。它不扩大单个命令输出上限或保留输出窗口。`--runtime-max-operations` 设置 Runtime 生命周期保留操作数，默认 4096，接受正整数至 4294967295；已完成操作仍保留以支持去重/查询，不因子任务结束而回收。这两个值也纳入服务身份。例如长任务可显式设置 `--command-output-bytes 67108864 --runtime-output-bytes 1073741824 --runtime-max-operations 65536`，并监控累计用量。图片工具在 Runtime 文件助手内生成有界预览，只有助手传回的 JSON/base64 响应计入累计输出。

可用 `python3 scripts/runtime-output-smoke.py --bin-dir target/debug` 验证单进程限额保持、跨命令累计计量和重复读取不收费；沙箱参数与进程容量回归一致。

`status`、`stop` 默认定位当前工作区，可用 `--workspace`、`--data-dir` 或 `--instance` 消歧。`restart` 按当前工作区和与 `ensure` 相同的参数解析目标部署；使用自定义配置/权限时传入对应参数。重启保留历史，有未结算工作时拒绝，只有显式 `--cancel` 才取消任务。

服务命令 stdout 始终是 JSON，`--json` 显式声明机器调用；`web` 默认另打开浏览器，`--json` 只发现。ensure/restart/status/stop 返回一个描述，list 返回数组，bind 返回 `{dataDir}`。操作失败退出 1，stderr 为 `{error:{code:"localServiceError",message}}`；参数解析错误遵循 CLI 行为。启动诊断写 stderr 或私有日志，不把长期 token 放入命令、URL 或描述；自动登录的一次性 URL 仅交给浏览器打开程序，不打印。

描述字段见 [local-service-v1.json](../../schemas/local-service-v1.json)：

| 字段 | 含义 |
|---|---|
| `protocolVersion` | 发现与控制协议版本，当前 1 |
| `serviceId` | 规范 dataDir 路径 SHA-256 的前 24 个十六进制字符，重启保持 |
| `generation` | 每次启动的新 UUID；不是 Runtime epoch 或工具 Host generation |
| `workspace`, `dataDir` | 规范绝对路径 |
| `configFingerprint` | 部署配置、模型 CLI/环境覆盖、权限、部署文件与二进制内容的摘要；热更新模型值独立版本化 |
| `endpoint`, `webUrl` | Core WebSocket 与 HTTP（媒体与健康检查）地址 |
| `authFile`, `logFile` | 可信调用方读取的认证文件与宿主日志路径 |
| `hostPid`, `corePid` | 仅用于诊断，不能据此对旧 PID 发信号 |
| `state` | `ready`、`stopping`、`stopped` 或 `unavailable` |

原生父连接协商 `surfaceV2` 后，NSH 模式 A 从客户端进程持有的只读回环快照加载。关闭最后一个视图或父连接断开即停止提供资源，重连后新文档绑定新连接的 Host 端口。普通 Web 仍使用 Host 内快照，Electron 沿用包内协议。详见[模式 A](../api/host.md#模式-a-独立管理页)。

## 已发布任务目录预览

可信本机调用方可以先读取已发布的定时任务目录，再连接原执行 Core 更新实时状态：

```sh
areal service task-catalog --workspace /absolute/workspace \
  --data-dir /absolute/state --limit 30 --json
```

该命令不启动 Engine、Runtime、模型或插件，不恢复运行状态、不迁移旧格式，也不重放操作。它验证规范工作区、数据目录和 `service-workspace` 绑定，版本 6 由 Core 读取同一份原子发布根及其哈希校验的不可变定时摘要包，不读取热 Task 或运行历史。版本 5 的升级发现保留原可信热文件读取路径，再投影为相同的有界摘要；这一首次读取仍受热状态大小影响。入口仅供可信本机用户使用，不向 HTTP/WS 或受限 Thread principal 开放；`--source-thread-id` 是来源筛选，不是授权参数。

响应包含 `version: 2`、`target: {workspace, dataDir, instanceId}`、`source: "published"`、`executionState: "unobserved"` 和 `catalog`。`catalog.kind` 为 `snapshot` 时包含 `rootDigest`、`data: TaskDirectoryRow[]` 和 `hasMore`；绑定有效但根不存在时为 `empty`，只表示尚未观察到已发布目录。未绑定、版本 1–4 的旧格式或版本 5 超出 32 MiB 热状态读取预算时返回 `requiresCore`，其 `reason` 分别为 `unbound`、`legacyFormat` 或 `readBudgetExceeded`。损坏、未知格式、身份不符和读取错误不返回空目录。`--limit` 默认为 30，范围 1–1024；只列定时任务，先按来源筛选并排除已结算的删除任务，再按任务 ID 排序截断；仍有非终态 Run 或未结算 worker 的删除任务保留。同一次读取只使用一份根，不拼接不同发布版本。

已发布目录不证明执行活性、完整存储可恢复或某个未知提交已成功。它不运行恢复逻辑，保存的运行状态和修订可能与随后启动的 Core 不同。GUI 的共享 owner 缓存保留已发布来源与执行状态未观察标记。任务中心和侧栏的读取不启动冷 Core；独立激活协调器在 App 运行期间为启用安排连接其执行 owner。预览不写入完整 Task 模型、不提供管理操作的修订。实时结果覆盖预览，迟到预览不能覆盖实时结果；实时读取失败保留未确认提示和重试入口。

当项目尚未就绪且没有可复用的实时连接时，Host 在进程内为可信本机 GUI 读取版本 5 或 6 的任务正文、运行历史和频道消息。读取会校验工作区绑定、任务身份和不可变文件摘要，不启动 Core。此时 `manage.read(taskWatch)` 只返回磁盘上已发布的快照，不注册实时订阅。项目进入 `ready` 后，调用方须重新订阅。暂停、恢复、立即运行等操作由 Host 按原流程唤醒项目，Core 核对修订并返回回执。

Host 也在进程内检查定时目录。工作区已删除且没有已发布计划时，不重试激活。仍有启用计划时，Host 报告 `scheduleWorkspaceMissing`，保留已发布内容。该状态本身不阻止 Host 闲置退出。

实时有界目录和 owner watch 的参数、分页、断流恢复及通知基线见 [Task API](tasks.md#轻量目录与-owner-更新)。摘要包与 Task、收据和归属引用由同一个根提交，发布失败不能转成空目录或推翻已经确认的原操作。

可信本机 GUI 可以用 `tasks.read` 的 `receipt` 操作，带原 `projectId` 和 `requestId` 查询同一调用身份的任务回执。Host 只读取原提交，结果尚不明确时返回 `submissionUnknown: true`。

## 可核查的停止操作

共享 Host 在 Runtime Scope、operation 或累计输出容量达到 80% 时执行[空闲容量轮换](../guides/runtime.md#生命周期)。轮换沿用原 Host generation、owner 和实例锁，仅在旧 Core/Runtime 正常清理后发布新的 Core PID、endpoint 与 Runtime epoch；服务描述格式不变。控制查询与轮换串行，客户端通过原发现入口重连，不重放已受理请求。二进制、权限、部署或非模型配置漂移阻止自动轮换；模型文件版本须已由原 Core 热应用确认。该维护不属于 `ensure --no-auto-restart` 的配置替换，也不生成或覆盖用户的停止回执。

`status` 在原实例仍持锁但控制端点已关闭或断开时报告 `unavailable`，不将 socket 消失或响应丢失当作停止；协议、权限和超时错误仍显式失败。`ensure` 不接管这类仍有 owner 的实例。Store 启动仅为派生进程继承描述符的短暂交接等待约 100 ms，未取得独占锁前不清理临时写入，仍拒绝持续持锁的 owner。

当前 GUI 使用共享 [Host API](host.md) 注册和激活项目，关闭 GUI 只释放连接与本机工具 provider。旧 GUI 应用 owner 的兼容入口仍使用 `service ensure --no-auto-restart`：只复用同 owner 的兼容实例，替换运行实例须显式生命周期操作。普通 CLI ensure 由 Host 处理配置；TUI 重连只读已有 ready 服务。二进制更新遵循 Host 的受控重启契约。

```sh
areal service capabilities --instance INSTANCE --expected-generation GENERATION --json
areal service stop --instance INSTANCE --expected-generation GENERATION --request-id UUID --cancel --json
areal service operation --instance INSTANCE --expected-generation GENERATION --request-id UUID --json
```

能力查询返回 `{version:1,stopOperations:1}`；不支持时停止新写入，不用 Stop 探测。带 request-id 的 stop 返回 `{version:1,requestId,serviceId,generation,cancel,state,message?,lifecycle?}`。operation 返回 `{operation:<原回执或null>}`。同一 ID 永远绑定同一目标代际和 cancel 策略，参数变化拒绝。当前 CLI 省略 request-id 时也创建持久停止操作，确认原实例退出后仍返回 Service 描述；失败保留原 request-id 和 generation 供查询。新 Host 拒绝旧控制协议中的无回执 `Stop`，不 drain 或取消任务，避免已运行的旧 TUI 在重连时停止新版后台。0.1.5 Host 支持持久停止操作；0.1.4 等不支持该能力的 Host 须先用原版本 CLI 显式停止，再启动新版，不因能力查询失败自动回退到旧 Stop。

`service stop` 按已发现的服务 owner 分流，不以调用进程是否携带 GUI 环境判断。GUI-owned 及无 owner 的旧服务使用原本地控制与回执存储，不启动或登记另一个共享 Host；Host-owned 服务要求认证的既有 Host 身份和原项目登记，由 Host 保存项目停止意图。旧 Host generation 不能授权新控制，应按原 ID 核查。`service restart` 在连接 Host 前拒绝已解析的 GUI-owned 目标。`service operation` 不启动服务，并在当前 owner 换代后继续读取原回执；仅将具备版本、原 service/generation 和停止策略的项目停止回执转换为 CLI stop 形状，ensure 回执不能冒充停止。Host 查询失败或对应其他操作时，精确匹配的原本地回执仍可读取。

对共享 Host 持有的项目，`areal service stop --maintenance` 发送 `suppressScheduling:false`，维护停机保留用户先前的调度状态。普通 `service stop` 默认抑制定时唤醒。普通重连保留暂停，只有显式 `project.ensure` 携带 `resumeScheduling:true` 才解除暂停。

Host 在 drain 前原子保存并 fsync 回执，目录位于私有 registry 的 `operations/`，不随 generation 清理。状态为 `acceptedPending`、`blocked`、`admissionUnknown`、`settlementIncomplete` 或 `completed`。已知忙碌拒绝与已受理但未结算分开；查询不重新 drain 或 cancel，null 不证明原请求未受理。显式新意图可以在已知拒绝或结算不完整后重新观察并使用新 ID；受理未知必须先核对。

`completed` 来自公共 operation 查询：Host 已确认 launcher/Runtime 清理且原实例的服务锁和 Store 锁释放，或锁保护的新代际已接管。Core PID 消失、socket 断开或清理登记缺失都不够。Host 在确认清理前崩溃保留未知状态。私有 socket 的重复请求返回原持久快照，物理退出状态由公共 operation 投影核验。


## CLI 与 GUI 的默认隔离边界

模型配置默认共用 `~/.areal/config.toml`，共享文件不代表共享执行实例、历史或全部认证状态。不带 `--endpoint` 的 `areal exec` 为每个 run 使用 `<home>/cli/runs/<runId>/state`，会话映射位于 `<home>/cli/sessions/`，`--resume` 复用原 run；其中 home 为 `AREAL_HARNESS_HOME` 或 `~/.areal`。直接使用独占 `serve`／launcher 时，通用配置的数据默认值才是配置 home 的 `state/`。公共 `areal service` 默认 registry 为 `~/.areal`（可由 `AREAL_HARNESS_SERVICE_HOME` 选择），默认 dataDir 为 `<registry>/instances/<workspace-hash>/state`，已有 bind 映射及显式配置优先。

当前 GUI 按配置连接共享 Host registry；项目和 dataDir 归持久 ProjectRegistration，GUI profile 和旧项目别名保留在 source 绑定中，Core 服务 owner 为 `{kind:"host",hostId,generation}`。关窗和普通退出保留后台项目。旧 GUI 的独立 registry 默认路径是 `~/.areal/gui/<GUI Core home 摘要>`，每项目 dataDir 为 `<GUI Core home>/<projectId>/state`，描述符 owner 为 `{kind:"gui",appRunId,profile}`，其中 profile 是规范绝对 userData 路径。该 owner 仅用于旧应用兼容和显式迁移；新的 GUI 不静默认领旧 Desktop 或其他 appRunId。恢复保留原项目 ID、工作区及 dataDir，不按路径替换历史身份。

显式连接同一服务（例如 CLI 的 `--endpoint` 和 `--auth-file`）才共享该实例的执行与历史；仅使用相同模型配置、同一源码目录，甚至仅指定相同 registry 都不等价。同一 dataDir 的 Store 单写锁始终有效，不能以另一个进程或入口绕过。不同 dataDir 也不会隔离同一源码工作区的文件修改：多个入口仍可读到彼此修改，写入需要协调，或选择不同 Git worktree。

## 实例、兼容性与历史

对话模式的普通工具预览保留名称、状态与有限的动作参数，排除原始结果和执行详情；单个动作参数最多4KiB，命令预览另保留既有进程状态。GUI使用同一摘要行，在用户展开详情时自动读取原文。折叠状态不发起详情读取，正常加载不显示体积告警或额外加载按钮；真实错误在对应展开区重试。合并命令按顺序读取各组成记录，沿用原有缓存与分片预算。

`mode:"conversation"` 在阅读分页预算前排除 `modelContext`。这些 provider 私有续接记录从未作为对话正文呈现，不应挤占基本消息的传输预算；完整历史、引用和执行轨迹的读取仍保留它们。仅当显示页放不下时，Core 可以省略非空的 `thread.dynamicTools`，改以 `thread.deferredDynamicToolCount` 指出实际工具数，并保留 `toolsetRevision`。此时缺失的列表不代表工具已清空；工具宿主用 `thread/read` 取完整定义。停服只读快照遵循相同规则。该模式不修改持久 Thread、模型续接上下文或可调用的工具。

延期工具条目可带 `preview`，其类型为原始 Core `Item`，ID 与原条目相同。命令结果预览去除 JSON 的 `stdout`、`stderr`，保留进程身份、退出码、运行状态、输出完整性和读取游标等语义；预览自身需小于当前响应预算的四分之一。Desktop 在历史响应边界校验预览身份与类型，Renderer 沿既有进程分组合并状态，并在展开时顺序读取组成该进程的延期记录。预览不算已加载的原文，也不用于执行或模型回放。

Core 的 `conversationObservation` 能力允许 `areal/thread/observe` 和 `thread/resume` 使用 `mode:"conversation"`。Desktop 协商后优先使用此模式；旧 Core 继续使用 `mode:"bounded"`。两种模式均遵守 `maxBytes`，并保留相同的观察与订阅原子性。对话模式把已结束轮次中成功且已结算的普通工具记录投影为 `historyDeferred`，通过现有单条分片读取展开详情。用户消息、Agent 回复、错误及未结算工具保持原始语义；问答和 Agent 交接工具保留原文供语义投影。分页游标携带读取模式，后续页延续同一模式。详情游标仍返回完整原始条目，不改变持久记录、模型上下文或执行轨迹读取。对话正文自身超过预算时仍需分页，不承诺任意大小会话一次读完。

Desktop 打开会话时，使用有界 `areal/thread/observe` 并请求现有的 1 MiB 响应上限。Core 的观察窗口和 `areal/conversation/history {view:"own"}` 旧页在预算足以容纳最近一轮时优先停在轮次边界，避免把更旧轮次的回复与提问分到两页。单轮超过预算时仍按条目分页，超大条目沿用 `historyDeferred` 与 UTF-8 分片。

own 历史页的 `data` 按时间顺序排列。同一页每轮的首个条目在 `turn` 中携带完整展示元数据，后续条目的 `turn` 只含 `id` 和 `status`；配置和轨迹不会随每个条目重复传输。消费者按轮次合并展示元数据，不用后续精简对象替换已有对象。每页独立携带本页各轮的完整元数据，条目分片仍重组为完整条目 JSON。游标格式和失效规则沿用原契约，持久记录格式不变。

同一 dataDir 只允许一个 Core。`ensure` 串行化并发启动，发现运行实例后校验身份和配置；模型文件变更原地热更新；同一二进制的其他 TOML 配置在空闲时自动重启，有后台工作时拒绝自动重启。二进制、权限、Runtime、部署文件或模型 CLI/环境覆盖变化需执行 `areal service restart`。不会静默扩大写/网络权限，也不会杀掉未被托管的旧 Core。符号链接按规范路径识别。

开发版与 PATH 中的安装版在相同工作区、相同 dataDir 下会定位同一实例，但二进制内容及不同版本的默认配置可能不兼容。冲突诊断给出当前客户端二进制的绝对路径和已解析的部署参数；使用该命令并保持相同环境重启，避免裸 `areal` 重新启动另一版本。同一二进制的普通配置更新沿用空闲自动重启；二进制、Runtime、权限等边界变化需显式重启。

服务 home 由 `AREAL_HARNESS_SERVICE_HOME`（非空绝对路径）选择，省略时沿用 `AREAL_HARNESS_HOME` 或 `~/.areal`；它只决定服务登记、工作区映射与默认实例数据的位置，不改变 Core 配置查找。`ensure`、`restart`、`list`、`status`、`stop`、`bind` 和 `web` 使用同一服务 home。未显式配置 dataDir 时，共享入口使用 `<服务 home>/instances/<workspace-hash前24位>/state`。显式 CLI、环境变量或 TOML 中的 dataDir 保持配置优先级。独占 launcher、非交互 CLI 的默认目录保持原有规则。

旧 `~/.areal-harness/state` 不自动搬迁或混入新工作区。可显式指定 `--data-dir`，或停止旧 Core 后绑定默认目录：

```sh
target/debug/areal service bind --workspace /absolute/workspace \
  --data-dir /absolute/old-state --json
```

首次绑定会持有 Core 数据锁并检查历史 Thread 的 cwd 都位于该工作区，再写入 `service-workspace` 绑定文件；不复制历史。工作区默认映射保存在 home 的 `workspaces/`。已绑定的数据不能换工作区；混合历史需先单独整理。数据和服务登记须位于工作区外，写模式的可信二进制也须在工作区外。

兼容性将部署身份与默认模型版本分开。模型热更新完整校验 TOML，失败时保留旧配置。限额、权限、运行时预算、部署清单/工具扩展/Workgroup policy 和二进制内容仍保留重启边界。模型凭据值不写入摘要或登记；服务继承首次启动的环境。模型版本在等待热更新 3 秒后仍不一致时，客户端尝试安全重启；普通加载错误直接返回具体原因。旧服务缺失新凭据时会标记 `restartRequired=true`，客户端在当前环境中提供凭据后，可通过空闲重启继承它。忙碌服务保留原 generation 和任务，待结算后重试；不会自动取消。仅轮换同名凭据值或修改其他环境仍需显式重启。运行中的 Provider/Thread 配置仍由 Core 管理，不属于客户端窗口状态。

共享服务使用管理模式启动：默认模型凭据缺失、为空或不满足 HTTP header 格式时，Core 仍可连接，模型目录将其标记为不可用。该模型的执行返回 `MODEL_CREDENTIAL_UNAVAILABLE`，不发送匿名请求、不切换模型。GUI 可进入设置补填密钥并保存应用；支持热应用的 Core 通过[受保护的模型配置接口](desktop.md#模型配置热应用)追加安全存储引用并确认文件版本，不重启 Core 或 Runtime。启动环境中的普通凭据和非模型部署变化继续遵循原重启规则。配置语法、模型地址和协议等其他校验仍然保留。

供应商终态 `TurnOutcome.details` 可含可选 `messageSummary`，仅允许精确白名单摘要（`upstream stream request failed` 或 `Unsupported service_tier: fast`），任意上游文本仍不进入该字段。这是可忽略的增量字段，旧消费者无需改变。Responses SSE 错误封套缺少顶层事件 `type` 时，沿用有类型错误的供应商分类与重试策略；HTTP 200 状态不代表模型成功。

会话创建预检中，未装配的模型供应商返回参数错误 RPC `-32602`，消息以 `MODEL_NOT_CONFIGURED` 开头。拒绝结果为 `outcome.kind="rejected"`、`recovery.kind="none"`，不创建 Thread 或受理回执。

模型目录 `reasoningEffortOptions` 只列已声明或已核实的档位；未知时返回空列表。`capabilities.reasoningEffortOptions` 省略表示未知，显式空列表表示无可选强度。Core 在最终参数合并后阻止已知非法值，供应商目录仍可用于修正。配置 `reasoningEffort: "default"` 明确覆盖继承默认，HTTP 请求省略强度；null／省略仍继承。识别出的参数拒绝使用 `MODEL_PARAMETER_UNSUPPORTED`，只公开白名单参数和关联 `requestId`；原始供应商错误保存在私有本机诊断，不自动改参重发。

`parameters.serviceTier` 独立于推理强度，可设为 `"fast"` 或 `"default"`。`"fast"` 请求供应商 Fast 优先服务；`"default"` 显式覆盖继承的 Fast 设置并请求标准服务。null／省略仍继承模型、供应商或上游项目默认。Core 在 Chat Completions、Responses HTTP 与 Responses WebSocket 请求中按原值发送 `service_tier`，仅配置时发送。使用 ChatGPT 授权访问 OpenAI API 的适配器将 `fast` 编码为该通道接受的 `priority`；显式 `default` 与省略语义不变。该转换不应用于 API Key 供应商或 Codex 订阅传输。Responses 终态返回已识别的实际档位时，请求审计在 `usageDetails.serviceTier` 中记录该值；缺失或未知时省略，不从请求推断。请求 Fast 而实际返回 `default` 表示本次按标准档位处理，不能将请求被接受视为已获得加速。不预判模型或供应商支持情况，供应商拒绝按现有失败路径上报；可识别的 `service_tier` 参数拒绝使用 `MODEL_PARAMETER_UNSUPPORTED`，不改参重发。请求 Fast 不保证实际加速。会话配置和快照保留该值，旧快照缺失此字段时仍可读取。旧客户端省略该字段时沿用原行为；包含该字段的新请求和快照需要支持 `serviceTier` 的 Core。

### 派生会话与数据兼容性

`areal/capabilities.features.conversationDerivationV1` 默认返回 `preview:false`、实际方法集合、Fork 边界、`sharedCurrent`、可用的 Side `workspaceAccess` 和有效限额，无需开发环境开关。客户端按当前连接的公开能力启用创建入口。

该 feature 的 `historyBytes` 是 Engine 的派生快照上限（配置 `max_history_bytes` 与 64 MiB 的较小值，配置为 0 时使用 64 MiB）。`limits` 返回 `maxThreads`、`maxActiveTurns`、`maxSideTurnsPerSource`、`maxSideTurnsPerDeployment`、`maxSideModelRounds`、`maxSideToolCalls`、`maxSideTurnSeconds`；值来自此服务实际 Engine 配置，Side 工具上限还取非零全局工具预算的较小值。它们是部署上限而非当前可用余量，单轮配置仍可进一步收窄；共享 Core 对全部窗口统一准入。`readOnly` 仅在当前 Runtime 满足原生只读边界时公布，客户端不得静默替换为 `none`。完整方法及恢复契约见[桌面 API](desktop.md#side-chat)。

实验插件构建写入的 `hookRuns`、`allowPluginSkills` 和 `pluginSkills` 仅作为不执行的历史字段保留。读取空闲会话不会为兼容处理改写文件；后续正常保存保留这些字段的值，不恢复 Hook、加载插件 Skill 或授予插件权限。其他未知字段继续严格校验。

Store 当前写入版本、`areal/server/status.stateVersion` 与发行 `manifest.json.stateVersion` 均为 17；API 仍为 `areal.core.v1`，服务发现协议仍为 1。版本 17 增加连接资源归属与显式 Profile 权限，保留持久执行计时、排队时间戳和主会话最后受理模型偏好，继续读取版本 1–16 的旧记录；旧 Core 不保证读取新记录，回退应恢复升级前备份。无派生元数据的旧记录可读取并在下一次写入升级；Fork/Side 记录必须具有受支持的会话版本和版本 14 的权限语义，不能仅降低记录版本来交给旧二进制。服务重启不重放创建或首问，结果不确定时先查 `areal/request/read`。能力声明不替代各平台原生权限验证、安装包或真实供应商的独立验收。

交互式与无界面本地 TUI 都使用共享 Host，包括兼容选项 `--local-mode owned`。客户端退出后 Host-owned 服务继续运行。直接 `serve --tui` 仍由 launcher 管理，并沿用既有终端交接。

## 生命周期与恢复

Host 在启动门内按原 `requestId` 持久记录服务代际、目标和锁身份，先写 `ungranted`，提交启动输入后再写 `granted`，随后才可创建服务子进程并交付代际。核对缺失描述时按 `start.lock`、`service.lock`、`owner.lock` 顺序独占已有锁，核对目录、工作树和锁的 UID、inode 与规范路径，不创建缺失目录或锁。已授权的启动须有同代、同 owner、相同组件且确认清理的退出凭证。三锁空闲不足以证明子树已清理。

Main 不继承或夺取现有 Host 的生命周期。旧版通过 fd 3 和 `appRunId` 持有的 Host 仍随原 Main 退出，菜单标明这一限制。旧客户端仍可能请求停机接管。当前客户端不会以锁忙、认证失败、父进程变化或未知状态推断缺席。

用户确认后，Rust 复核规范 home、`hostId` 和 `generation`。派发停机或重启前，先把原请求编号、目标、意图、策略和进程实例持久化到 `host/lifecycle.json`。重启还会把准备与应用编号绑定到目标版本和摘要。派发前先持久化 `apply` 阶段。若仍处于 `prepare` 且无应用回执，匹配的准备回执为已准备或已阻止时，按拒绝结算。缺少准备回执时，须确认原代可附着、已认证后继代或已取得离线独占锁，才可按拒绝结算。变更意图或策略须使用新的请求编号。CLI 一次性导入旧配置目录的 `host-intents.json`，仅在引用持久化后删除旧文件。桌面不再写入该文件。

恢复只查询原请求回执。在线时由 Host 通过认证控制连接提供。离线读取须独占命名锁 `host.lock`，且只访问 Host 操作文件。缺少证据、断连或超时保持 `UNKNOWN`，不重放写入。项目和 Relay 均结算后，仍须核实原代干净退出及锁释放。受控 `exec` 可保留 PID，此时还须认证新代并核对版本与摘要。Host 在放锁前将干净退出证明写入原停止操作，后继换代不会覆盖这份证据。

停止监听时，Core 会通知所有已升级的 WebSocket 断开，并等待已受理的请求以及连接资源的清理任务退出。两秒内连接处理任务仍未退出时，停止返回错误；这不证明原操作未执行，不能据此重放。

服务没有闲置退出计时器。模型文件更新保持 generation 和连接；其他 TOML 更新需在后台工作结算后显式重新打开或重启。Web 等客户端可运行 `areal service ensure` 或 `restart`；浏览器不拥有进程生命周期。默认 stop 检查 `restartSafe`、`activeGoals`、`pendingQueueItems`、`activeTasks`，再由 `drain(strategy="ifIdle")` 在门外盘点并在门内核对同一准入代际；有工作或资源时拒绝且不暂停任务。新会话首次写盘、任务创建等待 Host 回调、Workgroup 准备源快照都列为在途资源。它们不会阻止无关会话开轮；停止时不能把尚未发布的工作视为空闲。已保存、仅等待触发的定时安排不阻止安全重启，安排保持启用。`--cancel` 通过 Core drain 取消并结算。历史工具/Hook UNKNOWN 保留在 `lifecycle.executionOutcomes.uninspectedUnknown` 与 `unresolvedTools` 中，仍阻止原 Thread 继续，但不阻止已完成物理结算的服务停止。Runtime 观察失败、活跃进程、Hook task scope 不确定及未确认清理仍会阻止成功。受理停止后禁止新工作；清理失败应查日志/权威状态，不能推断任务未发生。状态检查和 drain 之间新受理的工作遵循 drain 的等待/暂停规则。

宿主控制 Core/Runtime 的启动和关闭；Rust launcher 持有独立进程与私有管道，Linux 不依赖 Python；macOS 使用可执行的 `/usr/bin/python3` 作为 service-host、launcher、Core 和 Runtime 的实际父进程。可信服务链只转交明确的租约/生命周期描述符，记录实际子 PID，并核对 wait/reap 退出回执；没有回执不会报告成功清理。PID 握手限时 10 秒，握手失败或取消清退本次独立组。握手后常规信号发给实际子进程；受监督桥在原宿主死亡时发送 TERM，45 秒后仍未退出则 KILL 并回收，覆盖 launcher 的 Core/Runtime 清理时间。独立 CLI 的持久 service-host 脱离首次客户端，不因 CLI 退出而停止。当前 GUI Main 不持有共享 Host 的生命期写端；Host 独立持有 Core/Runtime 的监督链。旧 GUI 兼容入口仍使用原应用生命期管道，短命管理 CLI 只转交读端，原服务在启动前和服务期间监视 EOF。读端在非可信子进程创建前恢复 CLOEXEC，GUI owner 环境不传给 Core、Runtime 或模型工具。旧 GUI Main 或旧 Desktop 被强退时，EOF 启动其已有有界清理链；中断和 UNKNOWN 不标成成功。配置预检也使用可信启动与退出回执，stdin 关闭，stdout/stderr 并发读取且每路最多 2 MiB，总时限 15 秒；超时、输出超限或调用取消后继续有界回收临时进程，取消清理等待者不会撤销回收。Runtime 保留原独立进程组超时清理。启动前检查解释器可用性；缺失时安装 Xcode Command Line Tools 后重试。Core 生命周期管道在 launcher 死亡后收到 EOF，Runtime 沿私有管道执行清理。宿主死亡由 launcher 的父进程检查触发清理；launcher 与受管 Runtime 共同继承实例锁直至清理结束。Runtime 启动工具前将租约标记为 CLOEXEC。持租约 Runtime 关闭超时时，监督方恢复它并发送终止请求，使其继续排空。清理失败时，Runtime 在重试后端关闭期间继续持有租约。旧 Core 锁未释放时不启动替代实例。`service.json` 是发现线索，客户端同时验证持锁状态、控制 socket 和经过认证的 Core 身份，不信任历史 PID 或端口。

TUI 重连只读取共享 Host 状态，并连接已有 ready 服务；不启动新 Host 或 Core generation，不清除停止意图，也不应用配置变更。新开客户端或显式 ensure 可激活项目。恢复使用权威 thread/resume 快照，不重放请求；Goal 重启后暂停，工具 UNKNOWN 保持原有检查要求。

### 如何定位本地中断

Core 的 Turn 结算日志带 Thread ID、Turn ID 和已知中断原因。先读原 Thread/Turn 的终态，再对齐 TUI、Core 和启动器的本地观察。TUI 会先处理已收到的终态：匹配的 Turn 已完成时，随后断连不会把成功改成失败；缺少终态则不能凭最后一段模型输出判成功或重放请求。对已有共享 Host 的 TUI 断连只失去观察；直接使用 `serve --tui` 时，启动器在任一受监督进程退出后会收尾，可能因此关闭仍在执行的 Core。

TUI 错误区分对端关闭帧、裸 EOF、读写 I/O、协议或接收大小错误、非法 JSON、事件队列已满和写超时。将 `AREAL_TRANSPORT_DIAGNOSTICS` 设为本次运行专用的文件，可尽力追加一行 `areal.transport-event/v1`（`code/operation/detail`、观察时刻 `observedAtMs`；可用时附数字关闭码、字节或容量）。正文、任意对端错误文本不进入记录。Core 按连接记录首次观察；若仍能发关闭帧，发送队列满与订阅落后分别报告 1013/`CORE_SEND_QUEUE_FULL` 与 1013/`SUBSCRIPTION_LAGGED`，订阅源关闭为 1011/`SUBSCRIPTION_CLOSED`，无法传送的过大通知为 1009/`RESPONSE_TOO_LARGE`。连接已经断开时应查 Core 日志，不能要求两端均有记录。

启动器在清理前记录首次观察的 Unix 毫秒数 `observedAtMs`、`phase`、`trigger` 和同一次轮询已退出的 `observedExits`（角色、退出码或信号）；随后记录 `settledAtMs`，把主动发送的信号和最终状态写在独立的 `cleanup` 字段。同批观察不推断先后，清理信号也不代表首因。外部运行平台应为每次尝试单独归档 TUI/启动器/Core 日志和结构化回执，绑定 attempt、Thread、Turn 与请求标识；重试后仍应能取回首轮原件。旧版本未写下的首因无法事后补录。

### GUI 崩溃后的受保护替代

`service status --instance ID --recovery --json` 是显式只读入口，返回 `{service,recovery:{version:1,generation,eligible,reason}}`。默认 status 仍返回严格 v1 Service；Capabilities 仍为 `{version:1,stopOperations:1}`。`eligible:true`、reason 为 `confirmedCoreCrash` 仅表示候选：存活 Host 已在 Core 意外退出后发布绑定原代际的正向清理证明，两把锁均释放，且原代际没有已受理停止意图。缺失、格式错误、过期或旧版证明均不可恢复。锁释放、PID 消失和非零退出码本身不证明清理成功。

可信 GUI 适配器可携带原 LocalArgs、GUI owner 与继承的 lifetime 描述符调用 `service recover --instance ID --expected-generation GENERATION --json`。恢复在原 `start.lock` 下重新核对规范 workspace/data、完整配置与组件/二进制摘要、owner、存活 lifetime、两把租约及持久停止回执；Host 在启动前再次校验授权及最新配置。Runtime 在 shutdown 与请求结算完成后独立报告资源清理成功；输出传输失败不覆盖该事实，也不能单独证明清理。launcher 将证明绑定到自己已回收的 Core/Runtime 子句柄，Host 将其发布到可回收 generation 目录之外。Host/launcher 在发布前死亡、owner 关闭及 Runtime 清理未确认均不能授权替代。

私有单次替代回执在 spawn 前持久化，Host 再将其绑定到 successor 代际。CLI 响应丢失后重复同一原代际请求，只能返回回执记录的兼容 Ready successor；启动未知或 successor 再次崩溃不能从原回执启动第二次替代。已受理、受理未知、结算不完整或已完成的停止回执均阻止恢复，包括控制处理器只落盘受理、尚未更新内存 stopping 标记便退出的情况。明确 blocked、未受理的停止不阻止恢复。这是受理意图顺序：仍在等待 `start.lock` 的后发 stop 尚未受理，继续遵守正常代际检查。

Desktop 还必须在派发前及发布替代结果前检查自身生命周期意图、项目/客户端归属及 closing 状态。恢复读取权威快照与原请求回执，不重放中断的模型、工具或 Turn。现有 Core 启动恢复继续暂停中断 Goal、队列与 worker，并将不确定副作用标为 UNKNOWN；已获授权但尚未启动的 schedule 及未来配置触发保持原有语义。普通 ensure/restart 契约不变。

确定性跨进程回归入口为 `AREAL_TEST_BIN_DIR=/absolute/bin node scripts/local-service-recovery-smoke.mjs`，使用隔离状态与本地模型夹具，不使用用户 profile 或真实供应商。

## Web 与 Desktop 接入

`areal service stop --expected-generation <generation>` 在启动锁内核对目标换代身份，失配时拒绝停止替代实例。GUI 的取消确认绑定原 Desktop、项目范围和 Core generation；最终公共宿主停止保持同一 cancel 意图。部分停止或未知回执保持恢复状态，不报告全局回滚、不自动重发；客户端须确认原实例登记撤回和进程退出。

- `areal web` 打开 Host 发布的共享界面，不启动项目 Core；`--json` 返回公开 endpoint，不签发登录 URL。浏览器首次授权、重新连接与撤销见[Host 回环入口](host.md#回环-websocket-与共享读路径)。Core 不发布网页，带 Origin 的请求一律拒绝。
- Desktop Main 用参数数组执行 `areal service ensure --json`，校验 `protocolVersion`，在 Main 读取 authFile 建立认证连接；只向 Renderer 暴露经过筛选的应用操作和状态。不要把完整服务描述或 token 交给 Renderer。
- 重连重新发现并比较 generation，然后 initialize/initialized 和 thread/resume。先查 request/read 或权威状态再决定重试，不自动重放已提交操作。
- 需要跨窗口的动态 ToolHost 应放在稳定 Main/独立宿主连接中。窗口上的动态工具不会自动转移；连接丢失仍按现有 Host generation 与 UNKNOWN 语义处理。

内部控制使用 Unix socket 上的单行 JSON，目录 0700、登记与凭据 0600。`home/services/INSTANCE_ID/control.sock` 的编码字节长度小于 104 时保留此地址。更长的地址使用 `/tmp/areal-<effective-uid>/<sha256>.sock`，摘要输入为规范化登记目录的完整路径字节。Host 与客户端使用相同的派生规则，并验证 socket 父目录属于当前用户、不是符号链接且无 group/other 权限。登记、锁、历史与操作回执仍保留在原位置。Host 退出只删除本实例 socket，不删除共享的 UID 目录。socket 消失不证明后台已经停止。

请求为 `{method:"status",version:1}` 或 `{method:"stop",version:1,generation,cancel}`，响应为 `{result:"ok",service}` 或 `{result:"error",message}`。建议非 Rust 客户端使用 CLI，避免复制地址派生、锁和恢复逻辑。

认证 GET `/areal/service` 返回描述中的六个身份字段（protocolVersion/serviceId/generation/workspace/dataDir/configFingerprint），需要 observe 权限，拒绝带 Origin 的请求；无托管身份的已认证 Core 返回 404。业务协议仍见 [Core](core.md) 与[桌面 API](desktop.md)，无需另建 Agent loop。

LocalArgs 新增 permissions（YOLO/ASK_PERMISSIONS）与 scratch。生效权限策略和 scratch 参与部署兼容性摘要。本地 launcher 默认改为 full-access；旧共享服务需显式重启应用此默认变更，客户端连接不会静默扩权。见[权限配置](../guides/configuration.md#permissions)。

宿主 `host.log` 在运行期间每秒检查，超过 1 MiB 即清空；写入描述符使用 append，截断后不会按旧偏移形成稀疏大文件。launcher 当前日志同样有 1 MiB 检查阈值，已结束的 `launch-*.log` 最多保留 7 天、8 份、总计 8 MiB，启动、退出和运行期间每分钟检查。阈值按检查周期执行，并非每次写入的硬限制；检查之间可短暂超过。活跃 launcher 日志由文件锁租约保护，不按已结束日志回收。

launcher 握手临时目录放入 `data_dir/launcher-state/`，正常退出自动删除，下次启动按租约回收崩溃残留。宿主取得实例锁并确认 Store 没有旧所有者后，清理旧 UUID generation 目录与登记原子写临时文件；不会删除其他实例、用户 scratch 或权威状态。旧版本在系统临时目录中留下的无归属目录无法安全识别，不做全局扫描。模型/Core 诊断保留策略见 [Core API](core.md#recovery)。

新建会话的受理覆盖、Engine 代际绑定、日志格式迁移及明确未受理的判定遵循[桌面提交契约](desktop.md#submissions)。服务发现 generation 与该 Engine 代际绑定不是同一身份，不得互相替代。

### 插件命令与 Agent 模板

`areal/turn/submit` 的 `message` 和 `edit` intent 接受可选 `command` 对象，字段为 `pluginId`、`componentId`、`installedDigest` 和原样 `arguments`。`input` 可以为空。Core 在普通提交准入中检查当前插件启用和摘要，并展开安装快照内的模板。引用和参数参与原 `requestId` 的幂等身份，响应回执保留 `command`。队列保存已展开的输入，后续源文件更新不重写已受理内容。重复受理查询返回原回执，改变同一请求参数会冲突。未知模板、过时摘要、停用或卸载会拒绝新提交。Edit 使用同一展开边界。

插件 Agent 注册到既有 Profile 目录。`areal/plugin/components` 的组件摘要提供 `agents[].profile` 版本引用与 `agentDiagnostics`。调用方使用现有 AgentSpawn 的 `agentProfile`。模型标识必须唯一匹配已配置模型，工具名称必须匹配宿主已注册工具。导入的 Profile 继承父任务的工具、只读和强制审批限制。新准入会核对来源仍启用且摘要一致。已受理配置保留完整 Profile，用于活动执行及历史恢复。可发现目录回收过时的插件与自动发现 Profile revision，开发更新不会无限累计占用 64 项预算。来源记录回收后，旧插件引用仍拒绝新准入。运行期插件、Skill 与 provider 的目录发布共用既有写事务。

### 插件配置与开发来源

`areal/plugin/userConfig/set` 使用既有管理受理日志，参数为 `requestId`、`id`、`expectedRevision`、`expectedDigest`、`values` 和可选 `clearKeys`。`values` 是键到 `{kind,value}` 的映射，kind 支持 `string`、`boolean`、`number`、`secretRef`。提交仅替换列出的键，未列出的私有值保留。`clearKeys` 显式移除配置，不能同时设置和移除同一键。Main 是秘密输入和 credential reference 的所有者，公开列表与详情只返回 configured 和非敏感值。包内容与安装摘要不受配置修改影响。

Core 仅在已授权 MCP 连接边界解析秘密引用，敏感值只绑定声明的 env 或 header。配置 revision 参与连接代身份，并在换包及卸载重装后保持单调；配置值不跨包摘要继承。新配置移除旧代与其 App handle 的新调用资格，后续换包不能恢复已撤代连接。已进入执行的调用仍由原 owner 结算。缺少配置或凭据时拒绝连接，查询组件与 MCP 列表不解析秘密，也不启动连接。

`areal/plugin/development/link` 参数为 `requestId`、`id`、`expectedRevision`、`expectedDigest`。`areal/plugin/development/unlink` 省略摘要参数。两者均返回 PluginList 并复用原管理回执。链接只使用已选择的本地来源。服务现有 watcher 每秒检查链接，变化通过 Store 发布不可变新快照。错误保留上一成功版本，组件摘要的 `developmentError` 返回诊断。新摘要不继承 MCP 或 Hook 信任。活动 Turn 持有旧快照，后续准入采用最新快照。

可信 server 装配声明普通 Skill 的 workspace 与 home 来源，watcher 同步刷新元信息。自动发现 Profile 在同会话下一次 Turn 使用最新引用，全部删除会发布空集合。显式 Profile 保留原引用。普通 Skill 正文维持当前文件读取语义，插件 Skill 正文由安装快照固定。

### 对话时间线事实

`userMessage.createdAt` 与 `agentMessage.createdAt` 是可选 Unix 秒。Core 在用户输入受理及助手正文条目首次创建时保存，正文增量不修改它。旧快照缺失时客户端不补造时间。

`DesktopState.modelChanges` 默认为空数组。每个事件包含配置 `revision`、Unix 秒 `occurredAt`、可选 `afterTurnId`、`from` 和 `to`。模型身份包含保存时解析的 `modelId` 与可空 `providerId`，其中 `null` 表示 Core 默认模型。只在实际模型身份变化时追加，与配置和请求回执一起持久化。参数变化、拒绝和同 requestId 重放不追加。无 `afterTurnId` 的事件位于首轮之前，零轮次连续变更也保留。该记录仅表示下轮采用的配置选择，不表示模型交接或执行成功。

`TraceActivity.retryDelayMs` 保存计划等待毫秒数，`retryDisposition: "exhausted"` 只在原重试决策确认额度耗尽时出现。客户端按 `logicalId` 聚合 `model` 和 `retryWait`，根据同一逻辑请求的成功活动判断恢复，不能用其他请求的失败推断重试耗尽。新增 `areal/turn/traceActivity` 通知携带 `threadId`、`turnId` 和已持久化的单条 `activity`；快照仍是重连权威。`areal/thread/configured` 同时携带完整 `modelChanges`。上述字段为向后兼容的可选事实或缺省集合，不改变执行和重试策略。
### 桌面 PDF 文件读取

桌面 `fileOpen` 窄桥增加 `readPdf` 操作，参数为 `{ operation: "readPdf", projectId, threadId?, path }`，成功返回 `{ mimeType: "application/pdf", bytes: Uint8Array }`。这是本地桌面桥能力，不是 Core RPC；现有操作和请求保持兼容。带 `threadId` 时由宿主核对已就绪的执行工作区，路径经 realpath 限制在该根内。只读取普通文件，预算为 20 MiB，读取中版本或归属改变会失败。文件头检查后仍由独立 PDF.js worker 负责格式解析，失败不触发外部打开。Renderer 不接受任意 URL、file URL 或脚本动作，外部打开仍由用户显式触发。

### 桌面 HTML 文档打开

桌面 `fileOpen` 窄桥提供 `{ operation: "openHtml", projectId, threadId, path }`，成功返回 `{}`，文档打开回执仅供 Main 发送既有 reveal 事件。这是本地桌面桥能力，不是 Core RPC。宿主核对项目和会话归属，拒绝云端会话及尚未就绪的工作树。相对路径按该会话执行目录解析，也接受工作区外的绝对路径。请求路径与 realpath 后的路径都须以 `.html` 或 `.htm` 结尾，且目标须为普通文件。异步解析后重新核对执行目录归属，再通过 Main 的文档 owner 打开当前聊天内置 Browser，成功后发送既有 reveal 事件；该操作不使用编辑器打开偏好。工作区入口授权同目录树静态资产，外部入口只授权确切 HTML。显式外部打开才交给系统默认应用。范围、入口快照、撤销和 Agent 的 `browser_v1.openDocument` 见 [Browser 契约](browser.md#本地-html-文档)。打开错误显示可见反馈。通用 `open`、读取、定位与另存操作继续限制在工作区根内。

回复中的本地 HTML 文件链接使用此操作，兼容历史 `file:///` 和 `file://localhost/` URI。Markdown 链接边界仅为 HTML 链接规范化本地 URI，保留文件名中的空格、非 ASCII 字符、百分号、`#` 和 `?`，不接受远程 authority；图片继续禁用 `file:` 协议。URI 中的查询与片段不参与文件路径解析，仅打开对应文档。

service-host 在收到精确代际的 launcher 与 Runtime 清理证明后，将一般清理回执保存到私有服务目录的 `cleanup.json`。该回执也覆盖 owner 生命期 EOF，包含 `version`、`identity`、`owner`、`components` 和 `cleanupConfirmed`。共享 Host 核对代际、owner 及两把生命周期锁。缺少清理回执时，原停止结果保持未决，两把锁释放后可启动后继。`crash.json` 仍仅授权既有意外 Core 退出恢复；一般清理回执不扩大该自动恢复条件。
