[中文](claude-cli.md) | **English**

# Claude Code noninteractive CLI adaptation

`areal exec` and the compatibility entry point `areal -p/--print` implement selected Claude Code noninteractive arguments and stdio messages while Core retains the model loop. It does not run through the Claude SDK or claim complete Claude product/SDK compatibility. Pinned consumer and input/output fixtures are in [examples/desktop-api/fixtures](../../examples/desktop-api/fixtures/).

```sh
target/debug/areal exec 'Describe this workspace' --output-format stream-json --verbose
target/debug/areal -p 'Continue' --resume SESSION_ID --output-format json
```

Models use configured Chat Completions/Responses APIs. State defaults to `~/.areal/cli` (overridable with AREAL_HARNESS_HOME). session_id is the Core Thread UUID; history is not copied. Concurrent processes use private data/Runtimes and session locks. Missing or UNKNOWN sessions never trigger implicit new sessions.

| Argument | Behavior |
|---|---|
| exec / -p/--print, prompt, stdin | Single input; prompt and text stdin joined by a newline |
| --input-format text/stream-json | JSONL user text/base64 images; active input enters the Core queue |
| --output-format text/json/stream-json | Text, single result or events; logs only on stderr |
| --verbose / --include-partial-messages | Full tool messages / streaming text blocks |
| --resume, --model, --effort, --max-turns | Session, catalog model, reasoning parameter and per-Turn model rounds |
| --no-session-name | Explicitly disable automatic naming for this session; keep history and resume, preserving the existing choice when omitted |
| --tools / --disallowedTools | Exact visibility/deny sets; unknown IDs fail |
| --allowedTools | Exempts only client-added approvals, never Profile requirements |
| --permission-mode | inherit (default)/default/acceptEdits/dontAsk/plan/bypassPermissions; never substitutes Runtime grants |
| --system-prompt[-file] / --append-system-prompt[-file] | Replace/append general instructions; files up to 32 KiB |
| --mcp-config / --strict-mcp-config | Per-run MCP; strict disables deployment MCP; external Core rejects overrides |
| --config / --workspace / --desktop-config / --runtime-output-bytes | Local deployment and cumulative output budget, incompatible with external endpoint |
| --allow-write / --allow-network / --allow-concurrent-writes | Trusted deployment grants |
| --endpoint / --auth-file | Connect externally without shutting down the service on exit |

Tool aliases AskUserQuestion/Bash/Read/Write/Edit/TodoWrite/Task map to ask_user_question/run_command/fs_read/fs_create/fs_apply_patches/plan_update/agent_spawn. Shell pattern rules, arbitrary Claude settings/hooks, plugin marketplaces and interactive Claude TUI are unsupported; unknown options fail.

`--model` resolves the model catalog before session creation and sends an explicit provider model with `areal/thread/start`, allowing a configured API model even when the default provider is unavailable. Model names must be unique; use `providerId:modelId` to disambiguate. Missing or ambiguous matches fail before creation. Resume still applies the selected model to the original session. A missing provider reports `MODEL_NOT_CONFIGURED`, not a missing thread. Account models requiring desktop transport must connect to a Core that already has that transport; `--endpoint` and `--auth-file` reuse its credentials and workspace without copying API keys into the CLI.

`--no-session-name` sets Core's `options.automaticSessionName=false` after checking `features.automaticSessionName`. An unsupported Core is rejected before session creation or task submission, rather than silently ignoring the flag. Sessions remain persistent; solve requests, budgets and previously recorded usage are unchanged. Omitting the flag for a new session retains automatic naming; omitting it with `--resume` preserves the session's existing choice.

`--permissions YOLO|ASK_PERMISSIONS` and `--scratch` configure local deployment; `--permission-mode` defaults to inherit, using global policy. Explicit default/acceptEdits/dontAsk/plan/bypassPermissions retain client restrictions and cannot weaken global ask/deny or Profile rules. Local launch now defaults to full-access without requiring --allow-write/--allow-network. Existing remote endpoints retain their own policy.

`--effort` accepts `default` (omit outbound effort), `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`, subject to validation by the selected model. Core selects the [tool menu](../guides/configuration.en.md#native-tool-menu) for the model and effort executing the Turn. `--tools` and `--disallowedTools` filter tools within existing grants. Resuming a session cannot add a previously denied tool. Omitting a tool filter does not freeze the initial menu into an allowlist.

## Messages and termination

Input is `{type:"user",uuid?,session_id?,message:{role:"user",content:[{type:"text",text:"hello"}]}}`, with 1 MiB lines and Core's 64 KiB text budget. session_id must match. stdout emits system/init, assistant, user/tool_result, optional stream_event and final result.

Approvals use control_request/can_use_tool and host control_response. updatedInput must match Core's effective arguments; question answers must come from the user. Missing bidirectional transport or EOF interrupts instead of inventing answers. Late, duplicate and unknown correlation IDs fail.

Success uses subtype=success/result; failures use error_during_execution or error_max_turns/errors. Only a Core outcome.code of `AGENT_MAX_TURNS_EXCEEDED` selects `error_max_turns`; similar text or a missing code retains the general failure subtype. A queued RPC that loses its reply reports unknown acceptance. A request submitted after disconnect is identified as not queued. Unknown usage/cost is omitted, not zero. Complete billing/API timing and Claude product metadata are unavailable, so strict full-SDK consumers remain unvalidated. Unconvertible media is not a successful projection.

Success exits 0; other outcomes are nonzero. SIGINT/SIGTERM await Core interruption and cleanup. Accepted work completes without waiting for stdin EOF. Disconnections do not replay; consumer fallback/recovery requires separate validation. areal serve is an additional persistent-management entry point.

Per-run MCP supports stdio or HTTP Bearer only. `--task-credential-command` may inject task credentials solely into a designated trusted executable outside the workspace. Ordinary shells/file helpers do not inherit MULTICA_* identity. Real third-party daemon/GUI integration still needs external validation; see [examples](../examples/desktop-api.en.md).

`areal service ensure/list/status/stop/bind` and `areal web` provide the [shared local service interface](local-service.en.md). Noninteractive `areal exec` / `areal -p` retains its owned lifecycle; `areal serve` retains its existing foreground launcher behavior.

CLI submissions without a bidirectional response channel use Core interactionMode=headless: questions immediately return unavailable and tools requiring human approval are denied, allowing independent work or a blocker report. Explicit bidirectional stream-json retains the host control protocol above; permission-mode=dontAsk selects headless even with that channel.

See the [client guide](../guides/clients.en.md) for command routing and migration. With no subcommand, areal opens the TUI. Noninteractive options belong to exec / -p; areal config runs diagnostics without a running service.

## Native consumers

If the event stream disconnects after Core admits an input, the CLI resubscribes and reconciles the original thread and turn or queue receipt. If it cannot recover that result, it reports an unknown outcome without resubmitting the input. A `system/stream_reconnected` record with `missed_events: true` in stream-json means intermediate events may be missing; a recovered terminal result belongs to the original turn and does not imply complete event delivery. With a Core that supports bounded history, the CLI reads the original Turn in pages when recovering a subscription or when the Turn rolls into cold storage. Final text joins nonempty messages in their persisted order; duplicate events and discarded messages do not enter the result.

`areal exec --output-format stream-json --include-native-events` additionally emits `{type:"areal_event",event:<Core notification>}` records. Native notifications preserve tool media and structured errors; the consumer must understand the Core contract. Media retained in these records does not fail the native run merely because the Claude text projection cannot represent it. Without this explicit flag, the existing strict projection behavior is preserved. Failed terminal results also retain the original optional `error` object.

Repeatable `--read-only-path PATH` forwards trusted public input roots to the owned Runtime. It conflicts with `--endpoint`: a CLI attaching to a remote Core cannot change its deployment permissions. The complete native release, including Runtime helpers, is required.
