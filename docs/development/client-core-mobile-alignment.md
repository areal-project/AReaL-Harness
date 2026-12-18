**中文** | [English](client-core-mobile-alignment.en.md)

# 移动 NSH 客户端接入 client-core

> iOS 现使用 NSH。下表记录共享 Rust 客户端核心的接入关系，原 React/Capacitor 移动界面已弃用。

移动协调器负责解帧与传输，共享 Rust crate 将 `areal.remote.v2` 响应转换为状态和恢复动作。下表的移动端调用位置取自 `d1b92b3ea148`，含 `wire.rs` 工作区改动。线协议见 [Host 协议 schema](../../schemas/areal-host-protocol-v1.json)。

## A. 移动端可直接复用的状态处理

| 移动端入口或输入 | 已有 client-core API | 线协议和行为 |
| --- | --- | --- |
| `client.rs` · `HarnessCoordinator::request`、携带壳层数据的 `HarnessNotice::Event` | `ShellState::install_snapshot` / `apply_delta`、`ShellSubscriptionIdentity`、`ShellView`、`ShellDelta` | 将 `ShellSubscriptionResult.snapshot` 和 `ShellUpdated.delta` 连同连接 ID、网关代际、订阅 ID 与序号交给状态机。按 `projectId` 或 `sourceId` 合并行，忽略重复序号。`ShellError::SequenceGap` 表示需要重新订阅。 |
| `client.rs` · `view: "conversation"` 的 `session.open` 及随后的 `session.updated` / `session.invalidated` | `SessionClientCore::install_session` / `apply_event`、`SubscriptionIdentity`、`SessionAccess`、`SessionEvent` | `ConversationOpenResult`、`ConversationUpdated` 和 `ConversationInvalidated` 还携带项目、服务代际和线程。状态机会丢弃其他订阅的更新，跳号时返回 `ClientEffect::ResubscribeSession`。 |
| `client.rs` · `HarnessNotice::Event` 内的补丁 | `apply_conversation_patch_in_place`、`ChangedItem`、`ClientEffect::ItemsChanged` | `ConversationItemPatch` 的 `value` 替换整项，`textAppend` 追加后缀。`apply_event` 调用补丁合并并返回发生变化的 Item 坐标。 |
| `client.rs` · `session.history` 响应及对应请求 | `HistoryPageResponse`、`SessionClientCore::apply_history_page`、`prepend_history_turns` | 从 `ConversationHistoryResult.page` 转换后，状态机校验订阅、线程、持久快照的 `snapshotId` 和游标循环，再向前合并历史 Turn。 |
| `client.rs` · 未决写入、断连、重连和确定性回执 | `begin_submission`、`on_transport_lost`、`restore_with_ledger`、`on_connected`、`settle_submission_receipt` | 以原逻辑命令为键，`SubmissionLedger` 将重启时未决的写入恢复为 UNKNOWN。`CheckCommandReceipt` 发起只读核查，`ClearDraftIfRevisionMatches` 只清理与提交时修订号一致的草稿。 |

实现见[会话](../../clients/client-core/src/lib.rs)、[壳层](../../clients/client-core/src/shell.rs)、[补丁](../../clients/client-core/src/patch.rs)与[回执恢复](../../clients/client-core/src/recovery.rs)。

## B. client-core 已实现的纯转换

平台将解帧后的数据传给 [remote](../../clients/client-core/src/remote.rs)，通过 [recovery](../../clients/client-core/src/recovery.rs) 持久化原命令身份。

| 移动端输入 | 共享 API 与行为 |
| --- | --- |
| `RemoteHello` / `RemoteReady` | 接入补丁解码器后，`remote::supported_client_negotiated_capabilities()` 可声明 `conversationTextAppendV1`。`remote::decode_ready` 校验版本及预期 Host，返回协议生成的 `RemoteReady`，保留 `u64` 授权修订号，分别提供 `capabilities`、`methods` 与 `negotiatedCapabilities`。 |
| `shell.subscribe`、`session.open` 及后续事件 | `remote::decode_read_result` 接收原请求的 `remote::ReadView`，`remote::ReadResult::install` 建立基线。`remote::decode_notification` 返回 `remote::Notification`，交给 `SessionClientCore::apply_event`、`ShellState::apply_delta` 或 `ShellState::invalidate`。移动整快照映射成 `thread` 和 `history`，整快照更新发出 `ClientEffect::SnapshotReplaced`。失效通知省略线程时传入当前身份。壳层失效返回 `Ok(true)`、增量跳号或格式错误时重新订阅。 |
| `session.history` | 用 `remote::PendingHistoryRead` 保存原请求的流身份、游标及可选快照 ID。`remote::decode_history_page` 将会话的 `page.data` 或移动端 `turns` 绑定到原请求，结果交给 `SessionClientCore::apply_history_page`。 |
| 移动端持久定位记录与 `command.read` | `recovery::ScopedLocator::restore_after_restart` 将在途写入恢复为 UNKNOWN。`command_read_params` 为原 Host、原项目的读取提供 `params.commandId`。`recovery::receipt_outcome` 核对已认证 Host、请求项目、原命令、方法和线程。`ScopedLocator::settle_receipt` 保留已编辑或修订号未知的草稿。未决、缺失或证据不足的回执保留 UNKNOWN。目标的观测状态不能证明命令获准。 |
| 入队或刷新失败 | `SubmissionState::local_not_sent` 结算确定未开始投递的写入。`SubmissionState::mark_dispatch_uncertain` 保留原定位记录，重连后只读核查。 |
| `RemoteError` | `remote::classify_error` 返回 `remote::ErrorAction` 与结构化错误，由平台执行撤权清理、版本或身份阻断、授权刷新、未决写入核查、传输重试及终态处理。 |

## C. 留在移动仓库的平台适配器

| 移动端文件与符号 | 所有者职责 |
| --- | --- |
| `client.rs` · `HarnessCoordinator::{new,snapshot,subscribe,stop_events,emit,publish_state,log_diag,diagnostics_text}`、`HarnessNotice::{State,DiagnosticLine}` | NSH 对象、UI 监听器及有界诊断。`PendingRpc`、`OutboundFrame` 和 `ActiveLink` 管理一次性响应通道、待发字节和连接内请求匹配。 |
| `client.rs` · `set_active`、`restore`、`pair`、`update_endpoint`、`clear_device`、`bump_epoch`、`teardown_link`、`run_connection`、`handle_failure`、`channel_kind_for`、`channel_kind_from_device`、`client_kind` | 前后台生命周期、本地连接代际、配对确认、重连计时、读写超时和平台身份。在当前连接上执行共享状态机输出的操作。 |
| `wire.rs` · `build_relay_ws_url_and_origin`、`build_ws_request`、`build_tls_connector`、`PinnedCertVerifier`、`connect_noise_channel`、`NoiseTransport`、`WsBytePipe`、`encode_relay_data`、`decode_relay_data` | 管理 WebSocket Origin 与路由、证书固定、Relay 加入、Noise XX 及对端身份核验。`PROLOGUE` 标识 Noise 握手。`WireLimits::{pre_auth,authenticated}`、`read_json_frame` 和 `write_json_frame` 在 RPC 解码前限制带长度前缀的 UTF-8 帧。传输错误和网络提示留在此处。 |
| `pairing.rs` · `PairingTarget`、`parse_pairing_link`、`HarnessIdentity::{generate,from_base64,to_base64,peer_id,peer_id_string}`、`SavedHarnessDevice`、`load_saved_device`、`save_device`、`clear_saved_device`、`default_device_name` | 验证链接、Relay room、证书指纹与邀请，Ed25519 身份由平台凭据适配器管理（Keychain，另有设备文件回退）。`RemoteHello.inviteSecret` 只在握手中使用。iOS 扫码由 `mod.rs` 重导出的 `scan_qr_code` 与 `HarnessQrScanResult` 接入。 |
| `cache.rs` · `save_shell_snapshot` / `load_shell_snapshot`、`save_session_prefs` / `load_session_prefs`、`save_session_snapshot` / `load_session_snapshot`、`cache_stats`、`HarnessCacheStats`、`HarnessProjectCacheEntry`、`clear_project_cache`、`clear_host_cache`、`clear_all_cache` | 当前实现存储应用数据目录下的 JSON 文件，按 Host 隔离，会话再按项目/线程隔离。文件布局、用量统计、清理和未来可能采用的 SQLite 后端都属于移动端。Host 建立新订阅前，只以离线状态展示缓存。 |
| `errors.rs` · `humanize_error`；`mod.rs` · 公开重导出 | 本地化文案与 NSH 接口归应用所有。共享恢复逻辑处理格式化之前的结构化错误码。 |
