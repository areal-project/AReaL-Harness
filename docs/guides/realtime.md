**中文** | [English](realtime.en.md)

# 独立实时音频客户端

[原生 Rust 包](../../realtime/Cargo.toml)是一个独立工作区。按需构建和启动，每条连接使用新进程。普通 Agent 不加载它。它没有 Host、历史、工具、麦克风或扬声器权限。调用方管理采集时间、播放代次、审核、授权、并发和通话预算。

```sh
cd realtime
cargo test --locked
cargo build --locked --release
target/release/areal-realtime --version
```

## 私有管道 v1

受信启动器为子进程单独注入环境变量 `AREAL_REALTIME_TOKEN`。它仅用于 WSS 的 Bearer 请求头，不跟随重定向。默认加载系统信任根。若显式设置 `SSL_CERT_FILE` 或 `SSL_CERT_DIR`，只加载指定的信任根。地址和可选的 `subprotocol` 必须来自受信配置。禁止从对话读取地址或把密钥放进地址、命令行、事件或日志。`--loopback-test` 仅接受 IPv4 回环的明文 WebSocket，不携带鉴权。测试可用 `AREAL_REALTIME_TEST_RUNNER` 指定在本机执行测试二进制的程序，该程序须保留管道和退出状态。

stdin 和 stdout 使用逐行 JSON，每行含换行最多 2 MiB。首行示例中的地址仅作占位。仅在收到匹配的 `ready` 后发送采样。单声道 PCM16LE 按标准 Base64 编码，`seq` 从 0 连续递增。须同时读取下行。握手、收发、回执超时或非法输入会导致失败。以固定的 `error.code` 或非零退出处理失败。成功须收到 `closed` 并核对退出状态。异常时丢弃当前连接，按消费位置接管保留的音频，不重放已交付输入。

Live 服务在 Bearer 之外要求额外网关身份时，受信启动器可只向该子进程注入 `AREAL_LIVE_AUTH_COOKIE` 和 `AREAL_LIVE_AUTH_URL`。前者仅允许一对临时授权值，后者必须是精确匹配的规范 WSS 地址，包含路径且无查询串。两项应同时设置或同时省略。只对该 Live 握手发送，不从 IPC 读取，不跟随重定向，话权与回环测试不使用。不要复用浏览器会话或记录授权值。

### 话权

```json
{"type":"start","version":1,"mode":"turn","url":"wss://voice.example.org","max_inflight":4,"receipt_timeout_ms":1280}
```

上游须确认 `x2-turn-160-v1`、会话、采样格式、禁用额外检测、非模拟和两类代次。可选 `settings` 与 `onset_profile` 见[协商约束](../../realtime/src/turn/settings.rs)。`ready` 返回代次和生效设置。每个 `append` 包含 `seq`、`audio`（恰好 5,120 字节，16 kHz，160 ms）和采集时的布尔值 `playing`。持续提供静音。按序消费 `antduplex.frame`，仅在本地采集段与当前播放相符时采纳确认插话。切段与续说不能单独触发业务。收齐回执后发 `close`。此流不提交 ASR。

#### 由采集端管理时限

受信父进程先检查 `--version` 的 `managed_turn` 为 `true`。每条连接只发一条 `start`。

```json
{"type":"start","version":1,"mode":"turn","url":"wss://voice.example.org","settings":{"preinfer":true},"max_inflight":8,"managed":{"ping_interval_ms":15000,"ping_timeout_ms":8000}}
```

- 只有 `turn` 接受 `managed`，它和 `receipt_timeout_ms` 互斥。升级成功收到 `{"type":"connected","version":1,"mode":"turn"}`，此时不发送音频。协议协商成功后再收 `ready`，按 `version`、`mode`、`backend_epoch`、`stream_epoch` 和 `settings` 验证。每次重连都开新进程，拒绝复用流代次或改变已确认的设置。
- 省略 `settings` 时沿用服务默认值，`ready.settings` 为 `null`。显式传入对象（包括 `{}`）时服务须回显全部 20 个参数，并逐项匹配覆盖值。协商值中的禁用阈值在管道用 `null`、在线上协议用 `"off"`。生效的 `preinfer` 为真时，所有帧必须带布尔型 `_x_asr_candidate`。这仅提示可提前识别，不能提交任务。
- 调用方在采集时记录单调时钟及播放代次，统一处理连接、握手、普通回执、静音宽限、关闭和重连时限。先将不同采样率的输入统一转换为 16 kHz。按 `max_inflight`（1–16）限制未确认帧数，每条已校验回执只释放一个位置。超窗失败。心跳间隔为 1,000–60,000 ms，匹配的 Pong 等待时间为 500–60,000 ms。心跳不增加音频时长。
- `REMOTE_CLOSED`（1000、1001、1012 或连接消失）、`TRANSPORT_RESET` 和 `PING_TIMEOUT` 可交由调用方按预算决定恢复。`TURN_CAPACITY_BUSY` 只表示握手时匹配到明确的席位不足响应。`REMOTE_REJECTED`、`REALTIME_REJECTED`、`AUTH_REJECTED`、`HTTP_AUTH_REJECTED`、`TURN_SETTINGS_MISMATCH`、无效或不完整的参数和回执均应停止当前连接，禁止自动重放。正常结束核对 `closed` 和退出状态。失败时关管道，限时回收原进程后再决定是否新建连接。

### Live 的服务端握手模式

```json
{"type":"start","version":1,"mode":"live","url":"wss://voice.example.org","settings":{"profile":"sglang-omni-native-ea5bad3c","model":"example","input_rate":16000,"output_rate":24000,"max_inflight":8}}
```

本配置仅支持[对应公开版本](https://github.com/sgl-project/sglang-omni/tree/ea5bad3c6fd2c69ff976b64e15d4e8d107232d9a)的 native 音频子集。部署方需单独确认入口、认证、模型和版本。`ready` 返回采样率、窗口及取消和截断能力。`append` 只带 `seq` 和 `audio`（1 个采样至 80 ms）。按 `sglang.input_audio.accepted` 释放窗口，超窗失败。会话最多接收 65,536 个上游事件。下行包括回复生命周期、音频、助手转写及进度，不能把助手转写当作用户原话。只允许单个活动回复。拒绝未协商的工具和扩展。

`cancel` 必须同时传入 `scope: "server_current"` 和本地观察的 `response_id`。服务端只取消当时正在生成的回复。若终态仍在途中，下一条回复可能被取消。需要按 ID 精确撤销的应用应禁用此命令，在本地隔离旧媒体或关闭连接。核对每条 `response.done`。支持截断时可发 `truncate`（`item_id`、实际已播放的 `audio_end_ms`）。没有通用截断回执。部分适配器仅处理最近且已取消或已结束的回复。输入完成发 `end`，等待 `sglang.input_audio.ended` 和 `sglang.input_audio.drained` 后发 `close`，核对 `session.closed`。应用必须独立控制外放，丢弃旧回复。

### Live 的主动握手模式

```json
{"type":"start","version":1,"mode":"live","url":"wss://voice.example.org/v1/live/sessions","settings":{"profile":"live-session-pcm16-v1","model":"example"}}
```

此配置适用于由客户端发送 `session.start` 的独立接口。连接前须确认部署路径、模型及认证方式。客户端不会尝试其他握手。服务端必须在 `session.started` 中确认 `session.audio.format` 为 16 kHz 的 `audio/pcm`，若返回声道数须为 1。若返回模型名，必须与请求一致。检查 `ready.model_confirmed`，为 `false` 时仅有请求的模型名。

按采集节奏每 40 ms 提交一个 `append`，仅带 `seq` 和 `audio`（640 个采样，1,280 字节）。上行是 `session.input_audio.append`。本地 `written` 带同一序号，表示 WebSocket 写入完成。远端消费进度未知。此模式不接收回执窗口、回执超时、`playing`、`end`、`cancel` 或 `truncate`。下行 `session.output_audio.delta` 和 `session.output_transcript.delta` 的 `delta` 分别为助手音频和助手文本，不得作为用户输入、工具授权或播放许可。未知事件导致失败。

会话期间和关闭时可收到能力通知（`info`，`code=capabilities`）与时长通知（`session.usage.updated`）。客户端校验结构后丢弃，通知不产生媒体或业务输入，也不授予新能力。

发送 `close` 后丢弃迟到输出，核对 `session.closed`、`closed` 和进程状态。关闭不能证明排空、截断或取消成功。此模式不提供回复归属和业务审核，接入前应使用合成音频做独立验证。
