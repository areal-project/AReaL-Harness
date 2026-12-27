**中文** | [English](clients.en.md)

# CLI、TUI 与本地 Web

先完成[快速开始](quickstart.md)。客户端使用同一 Core 历史；工具由 Runtime 执行，不需要 Codex 二进制。

## 启动

产品命令统一为 `areal`。源码构建后使用 `target/debug/areal`；发行包只把 `bin/areal` 加入 PATH。子命令的选项放在子命令之后。

| 命令 | 行为 |
| --- | --- |
| `areal [PROMPT]` | 打开 TUI；可选首条消息在会话就绪后提交一次 |
| `areal version` / `areal --version` | 显示当前产品版本，不启动服务 |
| `areal upgrade [--check]` | 检查或升级已安装的完整发行包；详见[安装指南](installation.md) |
| `areal exec [PROMPT]` | 非交互执行，支持文本、JSON 和 stream-json |
| `areal acp` | 启动 ACP v1（Agent Client Protocol）stdio JSON-RPC 2.0 服务端 |
| `areal models [--json]` | 只读列出已配置的模型目录，不启动服务或修改配置 |
| `areal serve` | 前台启动 Core + Runtime，由同一 launcher 负责清理 |
| `areal app-server` | 直接启动 Core 服务，Runtime 连接需显式部署 |
| `areal config show/validate` | 查看脱敏配置或校验配置，不启动服务 |
| `areal trajectory status/retry/sync-config` | 查看轨迹队列、重新排队失败记录或应用持久导出控制，输出 JSON |
| `areal service` / `areal web` | 共享服务管理与 Web 启动 |
| `areal workgroup run/inspect` | 隔离任务组执行与状态检查 |

迁移：`areal-tui …` 改为 `areal …`；`areal-server …` 改为 `areal app-server …`；其 `config` 命令改为 `areal config …`；`areal-workgroup …` 改为 `areal workgroup …`。旧独立可执行文件不再构建或发布。`areal -p/--print …` 保留原非交互协议，等价于 `areal exec …`。无参数 `areal` 现在打开 TUI；自动化应显式使用 `exec` 或 `-p`。`--prompt`、`--goal`、`--input-file` 保留原 TUI headless 行为，与位置参数 PROMPT 互斥。

```sh
target/debug/areal
target/debug/areal --resume THREAD_ID
target/debug/areal exec --workspace /absolute/task 'Describe the task'
# 连接已有服务；使用它的数据目录中的认证文件
target/debug/areal --endpoint ws://127.0.0.1:4500 --auth-file /absolute/core-data/security/auth.json
```

省略 endpoint 时，交互式 TUI 与 `--prompt`、`--goal`、`--input-file` 无界面入口都通过共享 Host 打开项目。客户端退出后，Host-owned Core/Runtime 与任务继续运行。`--local-mode owned` 保留为兼容写法，使用共享生命周期并沿用原默认 Profile 选择；`--local-mode shared` 同样使用 Host。显式 `--endpoint`（别名 `--remote`）只连接已有服务，不能与本地部署参数混用。

本地 TUI 与 Web 默认在 `~/.areal/instances/` 下按工作区保存数据，显式数据目录配置优先。旧 `~/.areal-harness/state` 历史须使用 `--data-dir`，或停止旧 Core 后绑定。模型 TOML 自动热更新；其他配置变化需显式重新打开或执行 `areal service restart`，并遵守既有空闲检查。自动重连与 `Ctrl-R` 只观察已有服务、恢复快照，不激活项目或重放请求。详见[本地服务契约](../api/local-service.md)。

TUI 的模型凭据来自 Core 启动时的环境。先在终端导出密钥变量，再通过供应商 TOML 的 `api_key_env = "MY_MODEL_KEY"`、`AREAL_HARNESS_API_KEY_ENV=MY_MODEL_KEY` 或 `--api-key-env MY_MODEL_KEY` 指定变量名；优先级为 CLI、环境覆盖、TOML。GUI 保存的加密密钥不会自动进入独立 TUI 的环境，共享模型目录也不共享这些密钥。缺少或无效的凭据会显示环境变量名，会话创建失败后可退出修正配置。

修改终端环境不会改变已运行 Core 的环境。已有共享服务需要使用相同配置、工作区和部署参数执行 `areal service restart`，再启动 TUI；有后台任务时先等待结算，不要为更新密钥自动取消工作。`Ctrl-R` 只重连，不能注入新密钥。使用 `--endpoint` 时，应在远端 Core 的启动环境中配置凭据。密钥值不要放入命令行参数或 TOML。配置示例见[模型配置](configuration.md#gui-与-cli-共享模型目录)。

```sh
target/debug/areal web
target/debug/areal service list --json
target/debug/areal service status --json
target/debug/areal service restart --json
target/debug/areal service stop --json
```

`areal exec 'prompt' --output-format stream-json --verbose` 提供非交互 CLI，`areal serve` 启动持续服务；参数、认证、恢复与退出码见 [CLI 契约](../api/claude-cli.md)。`areal web` 打开 Host 发布的网页，与桌面是同一份界面；浏览器第一次连接需要在本机批准。

本地 `areal exec` 与 `-p` 将启动所有权交给共享 Host。每个 run 继续使用 `<home>/cli/runs/<runId>/state` 与 `<home>/cli/sessions/` 会话映射，`--resume` 重新打开原 run。Host 在 ready 前保存临时部署和 Skill 输入快照，并在内存保存项目凭据。CLI 退出只断开连接，不停止 Core/Runtime。显式 `--endpoint` 也由服务宿主管理生命周期。macOS 可信服务链需要 `/usr/bin/python3`。GUI 迁移完成前仍使用独立的应用生命周期。

TUI 的 `--input-file /absolute/input.json` 与 `--prompt` 互斥，接受最多 2 MiB 的 Core Input 数组，如 `[{"type":"text","text":"Inspect the image"},{"type":"localImage","path":"/absolute/image.png"}]`。本地模式和显式 endpoint 均支持，可信 launcher 可用 `--tui --input-file` 透传；媒体路径与字段仍按 [Core API](../api/core.md) 验证。

使用 `areal host list --json` 查询持久项目 ID，包括已停止项目。`status` 观察运行中的 Host；`ensure` 显式启动或打开项目。`stop` 默认只在空闲时结算，`--cancel` 显式取消工作。响应丢失后使用原 request ID 查询。

`areal host paths [--json]` 显示各规范路径及来源，不创建目录、不加锁、不启动 Host。CLI 的 `configHome` 取自 `AREAL_HARNESS_HOME` 或用户默认目录。`AREAL_HARNESS_SERVICE_HOME` 只覆盖 `serviceHome` 及其 socket。输出包含 Core 和 Runtime 二进制路径，以及显式指定的 GUI 配置目录和 Core 目录。

安装版使用 `~/.areal` 和标准 GUI 配置目录。启动提示旧空间时，先退出旧版应用，再运行 `areal host converge-spaces` 只读检查。只有 `areal host converge-spaces --confirm` 才请求空闲停机、冷备两处空间目录并封存旧 Host。请保留私有备份及其 SHA-256 清单，看到 `ready` 后再启动。受阻时先检查原停机回执和占用者，禁止把归档当成 Host 启动。

```sh
areal host paths --json
areal host run
areal host status --json
areal host list --json
areal host ensure --workspace /absolute/task --json
areal host stop --request-id UUID --expected-generation GENERATION --json
areal host operation UUID --json
```

## ACP 客户端

`areal acp` 在标准输入输出上使用 ACP v1。支持终端认证的客户端可选择 `model-setup`，或手动运行 `areal acp --setup`。输入供应商 ID、完整的 Chat Completions 地址、模型 ID 和密钥环境变量名。先在 ACP 启动环境中设置密钥，免认证端点可留空变量名。配置写入模型目录后重新连接。空目录下 `session/new` 返回 `-32000`。

任务调度器可启动 `areal acp --data-dir /private/task-state --task-credential-command /opt/bin/task`。参数可重复，程序须位于工作区外。每个进程使用一个任务身份并独占数据目录。仅直接调用（例如 `{"argv":["/opt/bin/task","status"]}`）且绝对路径规范化后命中受信名单的程序接收 Runtime 白名单中的任务环境变量。普通 shell、插件及其后代、MCP 服务均无法继承这些凭据。取消当前轮次后，结束 ACP 进程并等待退出，再用新环境和同一目录启动，调用 `session/resume` 更换任务身份。并发占用同一目录会被拒绝。

`session/prompt` 结果的 `usage` 报告本轮输入、输出、总量和已知缓存计数。缓存读取已计入输入。`usage_update` 表示上下文占用。HTTP MCP 仅支持空头列表或单个 `Authorization: Bearer …`，其他请求头返回 `-32602`。

### OpenClaw `acpx`

搭配 [OpenClaw `acpx`](https://github.com/openclaw/acpx) 使用时，可通过 `acpx --agent 'areal-harness acp' exec '...'` 单次调用，或在 `~/.acpxrc.json` 中配置持久短名：

```json
{
  "agents": {
    "areal": {
      "argv": ["areal-harness", "acp"]
    }
  }
}
```

保存后即可运行 `acpx areal exec '...'` 或 `acpx areal -s <session> '...'`。若同时定义了共享 `["areal-harness", "acp"]` 的受限别名，请按 `acpx` 的共享命令规则保持环境设置一致。

## Web 操作与外观

Web 采用中性灰工作台布局：240px 可收起侧栏、任务标题与视图标签、居中会话内容，以及圆角输入框。浅色和深色外观对齐 AReaL Harness 的工作台；默认跟随系统，也可在侧栏底部「设置 → 外观」切换，偏好保存在当前浏览器。窄屏使用可关闭的任务导航抽屉。

- 通过侧栏新建、切换、刷新或分页加载任务；新任务显示居中的输入区域，产生记录后输入框固定在底部。
- `areal web` 自动登录；一次性链接 60 秒有效，会话 1 小时有效。失效或服务重启后重新运行该命令，也可在「设置 → 本地连接」输入访问令牌；错误在设置内显示。有效会话可刷新页面恢复连接和任务快照。
- Enter 发送，Shift + Enter 换行；输入法确认候选字不发送。运行中可以追加说明或停止执行。
- Web 输入 `/` 会显示命令提示，支持 `/help`、`/new`、`/refresh`、`/goal`、`/skills` 和 `/skill NAME`；点击输入框下方的 `Skills` 或执行 `/skills` 可为当前任务选择 Skill。
- Web 侧栏的删除会话按钮调用 Core 归档；需先停止活动 Goal 并结算队列/资源。确认后会话从列表移除，磁盘历史与去重收据仍保留，不是永久擦除。
- 输入框上方的「持续目标」可展开查看预算与进度、创建或编辑目标、暂停、恢复和清除；有活动 Goal 时停止按钮暂停目标，自动续轮保留来源标记。
- 「任务记录」展示消息和可展开的工具结果；UNKNOWN 工具结果仍需记录检查说明。「协同任务与验收」保留计划提交、进度查询、取消和调整入口。

外观与导航由 Web 客户端维护，任务、权限和执行状态以 Core 返回的数据为准。

Web 与 TUI 在上下文压缩后仍保留已显示的用户输入、追加说明和 Agent 回复。轮次完成、停止或失败只合并事件携带的消息尾部；刷新或重连再从 Core 恢复完整历史。合并规则见 [Core API](../api/core.md#传输与会话)。

TUI 顶部和 Web 显示 YOLO/ASK_PERMISSIONS，以 Core 状态为准。TUI 审批展示有效参数，↑/↓ 选择拒绝/允许一次/记住会话/项目，Enter 回答，Esc 拒绝，PgUp/PgDn 阅读参数；初始选中拒绝。Web 提供对应按钮。强制审批只提供单次回答。`/permissions` 查看模式、来源和记忆；`/permissions clear-session` 或 `clear-project` 撤销记忆。详见[配置](configuration.md#permissions)。`--prompt`/`--input-file` 无交互应答通道，遇到请求会中断并提示使用交互式 TUI/Web。

## TUI 操作

| 操作 | 行为 |
| --- | --- |
| Enter | 空闲时开始 Turn；运行中追加指令 |
| ←/→、Option+←/→、Ctrl-A / Ctrl-E | 输入框内按完整字素移动光标；Option+←/→（Alt+b / Alt+f）按 Codex 词边界跳到上一词开头 / 下一词结尾；Ctrl-A / Ctrl-E 跳到当前行首 / 行尾 |
| Ctrl-D / Delete、Backspace | 删除光标处 / 光标前的完整字素；空输入或相应边界不操作，不退出 |
| `/`、Tab、Esc | Slash 候选、补全和关闭候选 |
| Ctrl-C / Ctrl-Q | Ctrl-C 暂停当前 Goal 或中断活动 Turn，没有活动任务时退出 TUI；Ctrl-Q 从任意界面退出 TUI |
| Ctrl-R | 重连并恢复快照，不重放请求 |
| F5、`/sessions`、`/new`、`/open ID` | 选择、创建或打开会话 |
| F6、`/model` | 空闲时选择模型或恢复默认值 |
| `/skills`、`/skill NAME` | 选择或按名称应用当前会话 Skill |
| F2、`/theme` | 预览主题，Enter 保存，Esc 撤回 |
| `/agents`、`/executions`、F4 | 子任务进度、验证与交付 |
| F3、`/topology` | 会话历史树与根拓扑 |
| `/spawn prompt` | 通过统一委派入口手工派发当前 Turn 的只读分析子任务 |
| `/tasks` | 当前任务计划 |
| `/execution-cancel ID` | 停止子任务，等待 Core 结算与清理 |
| `/groups`、`/group ID`、`/group-start FILE` | 高级兼容 Workgroup 历史与显式计划 |
| PageUp/PageDown/Home、End | 阅读历史；End 恢复跟随 |
| 点击历史摘要 | 展开组后，再展开指定记录；滚轮滚动历史 |
| ↑/↓、Enter/Space、←/→ | 历史焦点下选择、切换、收起/展开；Esc 返回输入框 |
| Ctrl-O、`/details` | 切换紧凑/详细历史，保留局部展开选择 |
| `/restore-input` | 恢复提交失败或结果未确认时保留的输入 |

在输入框中输入 `/quit` 并回车退出；在选择器中将完整筛选词输入为 `/quit` 后回车也可退出。在导航或历史区输入 `/` 会聚焦输入框。所有弹窗中均可按 Ctrl-Q 退出。断线、快照尚未恢复或提交尚未确认时，Ctrl-C 提示先核查状态，仍可按 Ctrl-Q 明确退出。共享模式下退出 TUI 保留 Core 和后台任务。

子任务列表分页读取；TUI 用 `/more` 加载后续记录。等待或断开客户端不会重放子任务，停止操作由 Core 处理。手工 `/spawn` 默认为只读分析；实际开发任务直接在普通输入区提出，由协调 Agent 声明修改与交付意图。

`--prompt` 只输出本次 Turn 的文本，Thread ID 写 stderr；失败返回非零，不读取 TUI 偏好。外观配置见[配置指南](configuration.md#tui)。

`--prompt` 和 `--input-file` 可显式加 `--no-session-name`，关闭展示用自动命名并保留持久历史；`areal serve --tui` 同样传递该选项。客户端先检查 Core 能力，再按原入口创建或恢复会话，仅修改命名选项，等待配置成功后提交任务；配置冲突会报错，不自动重试。省略开关不会改写已有选择。该开关不适用于全屏 TUI 或 `--goal`；`areal exec/-p` 的同名选项见 [CLI 契约](../api/claude-cli.md)。这只省去可选命名请求，不表示任务 token 或耗时已有测量收益。

## 思考与等待状态

Web 将 Chat Completions / Responses 返回的思考文本放在可展开的“模型思考”区域，只有摘要时标为“思考摘要”，正文独立展示。等待正文期间显示“正在等待模型回复”或“已收到模型思考”，并显示本页观察到的等待秒数；超过 30 秒提示可继续等待、刷新或停止。这是界面提醒，不表示模型超时或停止。刷新当前任务保留同一请求的观察计时，重新打开页面从当前观察时刻计时。

“刷新任务”显示刷新状态，以 Core 的最新快照替换历史。“停止执行”提交取消后显示“正在停止”，等 Core 结束任务与工具；连接断开时控制按钮禁用，服务端任务可能仍继续。恢复连接后先刷新确认状态，不自动重发任务。

TUI 默认紧凑显示：连续工具调用、思考和过程正文合为一条 Activity 摘要，参数、成功输出首行及思考需显式展开。最终回复直接显示；无阶段标记的旧消息保留正文。点击组后再点指定记录，或用 Tab 将焦点移入历史并使用上表按键。`--mouse=false` 关闭捕获，保留终端原生选择行为。

错误原因保留在所属 Turn 旁，重连后仍可见；不显示空 Agent 标题。失败前部分回复标记为未完成，Goal 阻塞、等待交互、自动重试和未确认用量均有明确提示。提交失败仅在输入框为空时自动恢复原输入；`/restore-input` 显式替换当前草稿。断线显示状态待同步，不自动重发提交或工具。非交互输出沿用正文输出行为。详见 [TUI 设计](../design/tui.md)与 [Core API](../api/core.md#思考进度)。

## 历史、恢复与观测

Core 保存原始历史、工具意图与结果；上下文压缩只改变后续模型视图。每个 Turn 开始时，Core 通过 Runtime 先解析会话 cwd 的路径别名，再按工作区根到 cwd 的顺序选择并读取路径上的项目规则文件；文件须为普通 UTF-8，正文合计最多 32 KiB，目录链最多 64 层，读取时拒绝符号链接文件及被替换为符号链接的目录。缺失文件跳过，不扫描兄弟目录或 cwd 下的子树；cwd 必须仍在 Runtime 工作区内。每层按 `AGENTS.override.md`、`AGENTS.md` 顺序选择首份非空（去除空白后）文件，同层只加载一份；override 替换同层普通文件，不清除祖先规则。无效候选文件（非普通文件、UTF-8 错误或超限）会使本轮失败，不回退；未选中的普通文件不读取。这兼容 [OpenAI 项目规则优先级](https://learn.chatgpt.com/docs/agent-configuration/agents-md)，自动发现范围仍为工作区内，不读取 Codex 全局目录或自定义候选文件名。每份规则只适用于其目录及后代，较近规则优先，用户请求与部署权限优先于项目规则。模型被要求在处理其他目录前读取适用规则；自动加载不跟随工具命令临时 cwd。指令快照在当前 Turn 内固定，下个 Turn 重新读取。

普通任务通过统一委派入口组织子任务；Core 根据意图、依赖、有效权限与运行条件选择共享执行或隔离执行，用户无需选择工作区模式。GUI 的“子任务”、TUI 的 `/executions` 和 Web 的“子任务与交付”读取同一 Core 投影，分别展示执行、验证和交付状态。候选生成、检查通过、改动已应用是不同状态，冲突或部分应用不能显示为交付完成。高级入口保留[兼容 Workgroup](workgroups.md)与旧任务历史。 GUI 可预览候选文件并应用全部改动，后端统一校验与执行交付；原任务不活跃时需继续原任务承接候选，不支持逐文件应用。

重启把未确认的工具/hooks 标为 UNKNOWN 并阻止新 Turn。检查实际文件与进程后，在 Web 中记录检查或调用 `areal/tool/acknowledge`，历史仍保留 unknown。它不是重放、审批或旧进程恢复。损坏快照不会被静默丢弃。

```sh
export OTEL_SERVICE_NAME='areal-core'
export OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:4318'
export OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'
make server
```

OTLP 仅支持 HTTP/protobuf；未设置 endpoint 不启用，`OTEL_SDK_DISABLED=true` 可关闭。轨迹记录实际模型输入输出、工具参数与结果，以及 ID、usage、状态和时长，不执行脱敏。上报失败不改变 Turn 结果；完整配置见[轨迹上报](configuration.md#opentelemetry-轨迹上报)。

<a id="goals"></a>

## Goal 模式

无需修改配置；交互式 TUI 输入 `/goal 完成模块迁移并通过相关测试` 创建并运行目标；`/goal` 查看当前状态。`/goal-pause` 暂停，等待活动 Turn 清理完毕后用 `/goal-resume` 恢复；`/goal-edit 新目标`、`/goal-budget 200000`（或 `none`）仅编辑已停止目标，保留累计用量。`/goal-clear` 清除已停止且队列与资源均已结算的目标。Web 的 Goal 面板提供对应操作。

目标状态、token 用量、活动时间、Turn 次数和停止原因展示在客户端。自动续轮有单独的来源标记。普通最终回复只结束当前 Turn；模型通过 `goal_update` 报告完成，并在 Core 结算完资源后提交目标终态。用户追问优先于自动续轮，追加输入会使旧完成申请失效。

```sh
make tui ARGS='--goal "完成模块迁移并通过相关测试" --goal-token-budget 200000'
target/debug/areal --endpoint ws://127.0.0.1:4500 --goal '检查代码并整理迁移建议'
```

`--goal` 与 `--prompt` / `--input-file` 互斥，可用 `--resume THREAD_ID` 在已有空闲 Thread 中创建新 Goal。headless 跨 Turn 等待目标终态，仅 completed 返回成功；其他停止状态返回非零并输出目标 JSON 和原因。远端 headless 退出或断连不取消服务器上的 Goal；owned 本地 launcher 退出会关闭所拥有的 Core，shared 模式仅断开连接。通过交互式 `/open` 和 `/goal-resume` 恢复已停止目标。普通 `--prompt`、Claude CLI 入口保持单次执行语义。

Core 重启后 active 目标恢复为 paused/serverRestarted，`thread/resume` 只恢复订阅，不自动运行。未知模型消费不会补零；显式 Goal resume 确认保守预留并继续保留该消费。工具 UNKNOWN 仍须检查和 acknowledge。预算、活动时间、轮次或历史容量耗尽时停止，不自动重试。预算配置见 [执行策略](configuration.md#goals)，接口字段见 [Core API](../api/core.md#goals)。

## 后台任务与 Inbox

Core 提供统一的 [Task Mode API](../api/tasks.md)，可创建前台、定时和后台任务。前台 Goal 的模型也可异步提问，任务频道与执行会话分开；通过 inbox/list 找到问题，用 channel/reply 回答。Web 的「后台与定时」提供任务创建、进度、频道、暂停、恢复和取消；侧栏「收件箱」是独立入口，无需打开执行会话即可回复。TUI 的专用 Inbox 面板仍待接入；API 客户端应使用 channel/reply，不把异步问题提交给 interaction/respond。

后台任务可选择异步提问或无人值守。定时任务绑定当前选中的会话，使用本地日期时间创建一次性触发，或填写固定重复间隔；默认无人值守。无人值守只是交互策略，普通 headless 对话与 Goal 不会自动创建定时调度。任务控制受理后等待状态结算；暂停期间回复不会解除暂停。刷新收件箱保留当前表单草稿，页面重载后可重新查询持久问题。

TUI headless 与无双向应答通道的 Claude CLI 使用 headless 交互策略；明确启用双向 stream-json 的 CLI 保留宿主应答，dontAsk 仍禁止等待。headless 中：问题立即返回不可用，必须人工批准的工具立即拒绝，模型继续其他工作或报告 blocker。要让任务在窗口关闭后运行，连接持续存活的共享或外部 Core 服务；owned launcher 退出仍会关闭其服务。

TUI 默认启用鼠标捕获，支持点击和滚动。需要终端原生拖选复制时使用 `areal --mouse=false`，选中后使用终端的复制快捷键；这不会把 Ctrl-C 改成复制。

## 统一远端 app-server

GUI Cloud 设置使用固定服务地址 `/openapi/v1/app-server/`，保存时不连接；新会话 UUID 自动作为 workspace，具体生命周期见 [GUI 指南](../../clients/gui/README.md#cloud-后端配置)。CLI/TUI 的 `--endpoint` 继续填写含 workspace 的完整原生 endpoint。

GUI、CLI 与 TUI 可连接同一 AReaL 原生 WS 服务。Arena 负责工作区分配与 UPFS；远程机器或 Docker 负责预先运行 `areal serve`。客户端协议相同，仅地址和认证文件不同。CLI/TUI 未指定 `--agent` 且只部署一个 Profile 时自动使用它；没有或存在多个 Profile 时沿用服务端默认配置，不猜选候选。需要固定某个 Profile 时显式传 `--agent id@revision`。GUI Cloud 要求服务端至多部署一个 Profile。连接冷启动超时为三分钟。

```sh
# TUI；替换地址和认证文件即可直连远程机器
areal --endpoint ws://127.0.0.1:18088/openapi/v1/app-server/my-workspace/ --auth-file /private/arena-auth.json
# CLI 使用同一协议，可输出流式 JSON
areal exec --endpoint ws://127.0.0.1:18457/ --auth-file /private/remote-auth.json --output-format stream-json --verbose '检查工作区'
```

认证文件沿用原生 `security/auth.json` 的 `principals[0].token` 格式。远端部署必须提供兼容的 `areal.core.v1` 能力；这不表示支持 OpenAI Codex 的全部扩展。下面的 `areal cloud` 保留为原有批任务 HTTP 兼容入口，不是原生远端模式。

远端 CLI 与 GUI Cloud 恢复线程时按能力选择 `areal/thread/observe`；旧 Core 使用 `thread/read` 读取状态（GUI 显式读取完整 Turn 历史），提交新 Turn 时订阅事件，不通过 `thread/resume` 接管已有桌面工具宿主。旧版读取与订阅不是原子快照；权限或网络错误不会触发降级重试。

## Bot 网关与账号

在设置 → Labs 启用 Bot 工作台后，所有 Bot 对话、审批卡片、例行任务、资料库与连接服务均通过本机 Host 受控代理接入 Bot Gateway。服务地址默认留空，可在 Bot 工作台内配置并探测 `/healthz`，也可通过环境变量 `AREAL_BOT_GATEWAY_URL` 提供默认地址。

Bot 工作台使用与移动端一致的统一账号体系，支持用户名密码登录、新用户注册以及历史迁移账号认领。Host 将 Gateway 访问密钥与用户会话令牌保存在独立的 `bots/gateway-credentials.json` 中并按规范化 Gateway Origin 绑定，不向渲染层或共享网页端暴露明文令牌；所有 `/api/v1/stream` 实时流连接均由 Host 经 HTTP Header 鉴权并复用到已连接客户端。

## Cloud

`areal cloud` 连接通用 HTTP 后端，提交无状态 Task，不启动本地 Core，不挂载本地项目、不提供 UPFS，也不指定或同步 Harness。GUI 的持久 Session 入口见[GUI 指南](../../clients/gui/README.md#cloud-后端配置)。后端需支持 `POST /harness-tasks` 的 `{ "prompt": "..." }` 请求，并根据服务端默认配置选择运行包、模型与任务环境；客户端不会自行猜测 Harness 或 stream。尚未实现默认契约的后端会明确拒绝提交。


Cloud 也可独立使用配置文件，无需本地模型配置：

```toml
schema_version = 1
[cloud]
url = "https://backend.example/openapi/v1"
token_file = "cloud-token"
# 或 token_env = "MY_CLOUD_TOKEN"，不能与 token_file 同时配置。
```

运行 `areal cloud --config ./config.toml exec '完成任务'`。配置路径沿用共享规则：`--config`、`AREAL_HARNESS_CONFIG`、`$AREAL_HARNESS_HOME/config.toml`，最后为 `~/.areal/config.toml`。文件中的相对 `token_file` 相对于配置文件目录；参数/环境变量中的相对路径相对于当前工作目录。URL 优先级为显式参数、环境变量、文件。凭据优先级为 `--token-file`、`AREAL_CLOUD_TOKEN_FILE`、`AREAL_CLOUD_TOKEN`、文件中的凭据引用；未指定引用时使用 `AREAL_CLOUD_TOKEN`。配置文件不接受明文 token 字段。

```sh
export AREAL_CLOUD_URL=https://backend.example/openapi/v1
export AREAL_CLOUD_TOKEN_FILE=/absolute/path/to/private-token
areal cloud exec '完成任务并生成产物'
areal cloud exec --no-wait '后台执行任务'
areal cloud status JOB_ID
areal cloud result TASK_ID
areal cloud artifact TASK_ID artifact.json --output ./artifact.json
```

token 文件只包含原始 token；Unix 权限须为 `0600` 或更严格。也可以通过 `AREAL_CLOUD_TOKEN` 注入，不提供会暴露在进程参数中的 token 参数。`--url` 和 `--token-file` 可覆盖环境变量。GUI token 独立使用系统安全存储加密，不将其导出给 CLI。

`exec` 省略 prompt 时读取标准输入，最多 1 MiB；默认等待最多 900 秒，可通过 `--timeout-seconds` 调整。输出为 JSON：先给受理身份，完成后给 TaskResult 和产物清单。仅作业 DONE 不算成功，结果还必须为 OK。`--no-wait` 只证明受理，不代表任务完成。等待超时或退出 CLI 不取消远端任务；可使用返回的 ID 查询。网络中断不会自动重发 POST，stderr 的请求 UUID 用于核对未知提交。

查询和下载时直接使用受理回执中的原始 ID；CLI 会转义 URL 路径段，包括 Task ID 中的冒号，以兼容 API Space 网关。不要手动将 ID 预编码为 `%3A`。

GUI 文件链接支持 `path:line` 与 `path#Lline` 定位，重复点击会重新定位。文件正文和文件树按当前执行工作区隔离；外部定位暂时显示完整文件树，可以返回原搜索。任务资源显示执行目录和当前分支，打开目录使用当前会话的执行工作区。Diff 审查按范围保存阅读位置和文件筛选，返回该范围时恢复。

CSV 和 TSV 可切换表格与源码。表格保留引号内换行、转义引号和空列，最多显示前 200 行、100 列；截断会明确提示，源码保留已读取的内容。`.mmd` 和 `.mermaid` 文件可切换图形与源码，解析失败时提供错误状态与源码入口。

对话中的 Mermaid 图形提供“放大查看”：可适应窗口、按原始尺寸阅读、缩放、拖动或滚动，并下载 SVG。聚焦画布后，`+`/`-` 缩放、`0` 适应窗口、`1` 原始尺寸；`Escape` 关闭并返回消息入口。图形围栏闭合后即可预览，后续正文生成和回复完成不关闭已打开的图形阅读器。解析失败时可重试或返回查看源码。

对话表格提供带文字的放大入口。宽表提示横向滚动，聚焦内联表格后可用左右方向键查看其余列；放大预览保持表头，并提供复制 Markdown 和下载 CSV。源码可用时，Markdown 复制保留列对齐、链接、代码与强调；完整回答中的引用式链接包含所用定义，嵌套表格移除外层缩进。CSV 使用显示文本，带 UTF-8 BOM 和公式防护。

PDF 文件在文件面板中以只读方式预览，提供翻页、50% 至 200% 缩放和外部打开。桌面仅从当前执行工作区读取不超过 20 MiB 的普通文件，拒绝越界路径和工作区外符号链接。损坏或加密而无法打开的文件显示错误，可使用外部应用；关闭文件、重新读取或切换执行根时释放解析 worker。
