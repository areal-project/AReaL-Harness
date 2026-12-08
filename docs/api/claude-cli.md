**中文** | [English](claude-cli.en.md)

# Claude Code 非交互 CLI 适配

`areal exec` 与兼容入口 `areal -p/--print` 实现选定 Claude Code 非交互参数和 stdio 消息，模型循环仍在 Core。它不依赖 Claude SDK 运行，不声明完整 Claude 产品/SDK 兼容。固定消费者与输入输出 fixture 见 [examples/desktop-api/fixtures](../../examples/desktop-api/fixtures/)。

```sh
target/debug/areal exec 'Describe this workspace' --output-format stream-json --verbose
target/debug/areal -p 'Continue' --resume SESSION_ID --output-format json
```

模型使用配置的 Chat Completions/Responses。状态默认 `~/.areal/cli`（AREAL_HARNESS_HOME 可覆盖）；session_id 是 Core Thread UUID，历史不复制。并发进程使用独立数据/Runtime，同会话文件锁保护。恢复缺失或 UNKNOWN 不隐式新建。

| 参数 | 行为 |
|---|---|
| exec / -p/--print, prompt, stdin | 单次输入，prompt 与 text stdin 用换行连接 |
| --input-format text/stream-json | JSONL user 支持文本/base64 图片，活动输入进入 Core 队列 |
| --output-format text/json/stream-json | 文本、单结果或逐事件；日志只写 stderr |
| --verbose / --include-partial-messages | 完整工具消息 / 流式 text block |
| --resume, --model, --effort, --max-turns | 会话、目录模型、推理参数、单 Turn 模型轮次 |
| --no-session-name | 显式关闭该会话的自动命名请求；保留历史与恢复，省略时保留已有选择 |
| --tools / --disallowedTools | 精确工具可见/拒绝集合，未知 ID 拒绝 |
| --allowedTools | 仅免除客户端增加的审批，不覆盖 Profile |
| --permission-mode | inherit（默认）/default/acceptEdits/dontAsk/plan/bypassPermissions，不能替代 Runtime 授权 |
| --system-prompt[-file] / --append-system-prompt[-file] | 通用指令替换/追加，文件最多 32 KiB |
| --mcp-config / --strict-mcp-config | 运行级 MCP；strict 禁用部署 MCP，外部 Core 不允许覆盖 |
| --config / --workspace / --desktop-config / --runtime-output-bytes | 本地启动配置与累计输出预算，不与外部 endpoint 混用 |
| --allow-write / --allow-network / --allow-concurrent-writes | 可信部署授权 |
| --endpoint / --auth-file | 连接外部服务，退出不关闭它 |

工具别名 AskUserQuestion/Bash/Read/Write/Edit/TodoWrite/Task 对应 ask_user_question/run_command/fs_read/fs_create/fs_apply_patches/plan_update/agent_spawn。shell 模式规则、任意 Claude settings/hooks、插件市场和交互 Claude TUI 不支持，未知选项拒绝。

`--model` 在创建会话前解析模型目录，并将显式供应商模型随 `areal/thread/start` 提交；默认供应商不可用时仍可选择已配置的 API 模型。模型名必须唯一，存在重名时使用 `供应商ID:模型ID`；无匹配或歧义在创建前拒绝。恢复时仍在原会话应用所选模型。缺少供应商装配返回 `MODEL_NOT_CONFIGURED`，不报告为会话缺失。需要桌面传输的账号模型应连接已有该传输的 Core；`--endpoint` 与 `--auth-file` 复用其凭据和工作区，不在 CLI 复制密钥。

`--no-session-name` 通过 Core 的 `options.automaticSessionName=false` 生效，先核对 `features.automaticSessionName`；旧服务不支持时在创建会话或提交任务前拒绝，不静默忽略。它不把会话改为临时会话，不改变任务请求与预算，也不补记或清除已有用量。新会话省略此参数时沿用自动命名；`--resume` 省略时保留该会话已有选择。

`--permissions YOLO|ASK_PERMISSIONS` 与 `--scratch` 配置本地部署；`--permission-mode` 默认 inherit，继承全局策略。显式 default/acceptEdits/dontAsk/plan/bypassPermissions 保留客户端限制，不能削弱全局 ask/deny 或 Profile。默认本地启动 full-access，无需 --allow-write/--allow-network；已有远端 endpoint 使用自己的策略。

`--effort` 支持 `default`（不发强度）、`none`、`minimal`、`low`、`medium`、`high`、`xhigh` 和 `max`，仍由所选模型校验。新 Core 根据本轮实际的模型和强度选择[工具菜单](../guides/configuration.md#原生工具菜单)。`--tools` 和 `--disallowedTools` 在已有授权范围内过滤，恢复会话不会把原先被拒的工具加回；未指定工具过滤时不把启动菜单固化成白名单。

## 消息与终态

输入 `{type:"user",uuid?,session_id?,message:{role:"user",content:[{type:"text",text:"hello"}]}}`，行上限 1 MiB，Core 文本预算 64 KiB。session_id 必须匹配。stdout 输出 system/init、assistant、user/tool_result、可选 stream_event 和最终 result。

审批为 control_request/can_use_tool，宿主用 control_response 回答；updatedInput 必须与 Core 有效参数一致，问题答案必须来自用户。没有双向通道或 EOF 时中断，不伪造答案。迟到、重复和未知关联 ID 拒绝。

成功使用 subtype=success/result；失败使用 error_during_execution 或 error_max_turns/errors。仅在 Core 的结构化 outcome.code 为 `AGENT_MAX_TURNS_EXCEEDED` 时使用 `error_max_turns`；错误文案相似或没有结构化码时保留一般失败。已入队 RPC 在失去回复时报告受理状态未知，断开后才提交的请求标明未入队。未知 usage/费用省略，不填零；完整计费/API 耗时和 Claude 产品元数据未提供，严格完整 SDK 消费者尚未验收。不能转换的媒体不是成功投影。

成功退出 0，其余非 0；SIGINT/SIGTERM 等待 Core interrupt 和清理。已受理任务完成后无需等待 stdin EOF。断连不重放，消费者的恢复回退仍需单独测试。areal serve 是附加常驻管理入口。

运行级 MCP 仅支持 stdio 或 HTTP Bearer。任务凭据只可经 `--task-credential-command` 注入工作区外的指定可信 executable；普通 shell/文件助手不继承 MULTICA_* 身份。真实第三方 daemon/GUI 联调仍需外部验收，见[示例](../examples/desktop-api.md)。

`areal service ensure/list/status/stop/bind` 与 `areal web` 提供[共享本地服务入口](local-service.md)。非交互 `areal exec` / `areal -p` 保持独占生命周期；`areal serve` 保持现有前台 launcher 行为。

无双向应答通道的 CLI 提交使用 Core interactionMode=headless；问题立即返回 unavailable，需要人工审批的工具立即拒绝，模型可继续独立工作或报告 blocker。显式双向 stream-json 保留上述宿主控制协议；permission-mode=dontAsk 即使有双向通道也使用 headless。

命令路由与旧命令迁移见[客户端指南](../guides/clients.md)。无子命令默认进入 TUI，非交互参数只属于 exec / -p；配置诊断使用 areal config，不依赖运行中的服务。

## 原生消费者

Core 已受理输入后若事件流中断，CLI 按原会话、Turn 或队列回执重新订阅和核对；查不到原结果时返回未知，不重发输入。stream-json 输出 `system/stream_reconnected`（`missed_events: true`）表示部分中间事件可能缺失；恢复的终态来自原 Turn，不能当作完整事件流。在支持有界历史的 Core 上，恢复订阅或本轮中途发生冷归档时，CLI 按页读取原 Turn 的权威结果。最终文本按持久化顺序连接非空回复；重复事件和已撤销的回复不进入结果。

`areal exec --output-format stream-json --include-native-events` 额外输出 `{type:"areal_event",event:<Core 通知>}`。原生通知保留工具媒体和结构化错误，消费者须理解 Core 契约；媒体保存在这些记录中时，不因 Claude 文本投影无法表示而将原生执行判为失败。不加此显式开关时，既有严格投影行为保持不变。失败终态还保留原始可选 `error` 对象。

可重复的 `--read-only-path PATH` 将可信公开输入目录传给 owned Runtime；该参数与 `--endpoint` 互斥，连接远程 Core 的 CLI 不能改变其部署权限。使用时须提供包含 Runtime helpers 的完整原生发行包。
