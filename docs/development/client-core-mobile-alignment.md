**中文** | [English](client-core-mobile-alignment.en.md)

# 移动 NSH 客户端接入 client-core

首个可复用的环节在 **Host 响应解码之后**。移动端协调器已经能收发帧，共享 crate 已经能维护会话，两者之间缺少将 Remote 线协议对象转换为状态机输入的代码。本次对照以移动仓库 `d1b92b3ea148` 的 `src/harness/` 为基础，包含 `wire.rs` 的工作区改动。Harness 基线为 `a8043c08a59b`。[Host 协议 schema](../../schemas/areal-host-protocol-v1.json) 中对应的 Remote API 版本是 `areal.remote.v2`。

## A. 移动端可直接复用的状态处理

| 移动端入口或输入 | 已有 client-core API | 线协议和行为 |
| --- | --- | --- |
| `client.rs` · `HarnessCoordinator::request`、携带壳层数据的 `HarnessNotice::Event` | `ShellState::install_snapshot` / `apply_delta`、`ShellSubscriptionIdentity`、`ShellView`、`ShellDelta` | 将 `ShellSubscriptionResult.snapshot` 和 `ShellUpdated.delta` 连同连接 ID、网关代际、订阅 ID 与序号交给状态机。按 `projectId` 或 `sourceId` 合并行，忽略重复序号。`ShellError::SequenceGap` 表示需要重新订阅。 |
| `client.rs` · `view: "conversation"` 的 `session.open` 及随后的 `session.updated` / `session.invalidated` | `SessionClientCore::install_session` / `apply_event`、`SubscriptionIdentity`、`SessionAccess`、`SessionEvent` | `ConversationOpenResult`、`ConversationUpdated` 和 `ConversationInvalidated` 还携带项目、服务代际和线程。状态机会丢弃其他订阅的更新，跳号时返回 `ClientEffect::ResubscribeSession`。 |
| `client.rs` · `HarnessNotice::Event` 内的补丁 | `apply_conversation_patch_in_place`、`ChangedItem`、`ClientEffect::ItemsChanged` | `ConversationItemPatch` 的 `value` 替换整项，`textAppend` 追加后缀。`apply_event` 调用补丁合并并返回发生变化的 Item 坐标。 |
| `client.rs` · `session.history` 响应及对应请求 | `HistoryPageResponse`、`SessionClientCore::apply_history_page`、`prepend_history_turns` | 从 `ConversationHistoryResult.page` 转换后，状态机校验订阅、线程、持久快照的 `snapshotId` 和游标循环，再向前合并历史 Turn。 |
| `client.rs` · 未决写入、断连、重连和确定性回执 | `begin_submission`、`on_transport_lost`、`restore_with_ledger`、`on_connected`、`settle_submission_receipt` | 以原逻辑命令为键，`SubmissionLedger` 将重启时未决的写入恢复为 UNKNOWN。`CheckCommandReceipt` 发起只读核查，`ClearDraftIfRevisionMatches` 只清理与提交时修订号一致的草稿。 |

实现见[会话](../../clients/client-core/src/lib.rs)、[壳层](../../clients/client-core/src/shell.rs)、[补丁](../../clients/client-core/src/patch.rs)与[回执恢复](../../clients/client-core/src/recovery.rs)。

## B. 移动端切换前尚缺的转换

下表的目标 API 是对 `clients/client-core` 的建议。它们均处理平台传入的数据。

| 移动端符号 | 契约差异 | 目标与验收场景 |
| --- | --- | --- |
| `client.rs` · `run_connection`、`HarnessConnectionSnapshot`、`PROTOCOL_VERSION`、`CLIENT_VERSION` | 移动端在 `RemoteHello` 中声明 `gui-read-v1`、`gui-write-v1`。协调器读取 `RemoteReady.capabilities`（授权）和 `methods`。`conversationTextAppendV1` 等线协议特性另由 `negotiatedCapabilities` 协商。移动快照把 `grantRevision` 从 `u64` 收窄为 `u32`。 | `remote::decode_ready` 校验 API 版本与预期 Host，保留完整授权修订号，分别输出授权与协商特性。会话解码器能消费追加补丁后，才在握手中声明该能力。 |
| `client.rs` · `HarnessNotice::Event(String)`、`HarnessRpcResponse::result_json`、`request` | Remote 的 `session.open` / `session.updated` 支持移动整快照与会话视图两种形态。会话形态分别携带 `snapshot.thread` / `patch`，身份字段位于外层；`SessionEvent` 要求内嵌 `identity`。`ShellState` 还缺少 `ShellInvalidated` 对应的转换。 | `remote::decode_read_result` / `decode_notification` 按请求视图分流、构造身份，失效时触发重订阅。分别输入整快照和补丁样本；旧连接迟到的更新不能污染新快照。 |
| `client.rs` · `request` 返回的 `RemoteSessionHistoryResult` | 会话分支的分页对象携带 `data` 和 `nextCursor`，已消费的游标来自原请求。`HistoryPageResponse` 还需要完成状态和持久读取的快照身份。 | `remote::decode_history_page(result, pending_read)` 将响应绑定到原订阅、游标和快照，再交给 `apply_history_page`。验收重连后迟到的分页和重复游标。 |
| `client.rs` · `persist_locator`、`settle_locator`、`list_locators`、`HarnessPendingLocator`；`pairing.rs` · `PendingLocator`、`SavedHarnessDevice.locators` | `PendingRpc` 用本次连接的 RPC `id` 配对。`command.read` 要求把持久 UUID 放进 **`params.commandId`**。定位记录包含方法、目标、准入状态和创建时间；`SubmissionRecord` 有草稿修订号，缺方法与 Host 归属。单靠旧定位记录无法还原提交时的草稿修订号。 | 在 `recovery` 增加带作用域的定位记录转换及 `receipt_outcome(RemoteCommandResult)`。按 Host/设备、逻辑命令与目标核对后结算。未决、证据不足的读取（含投递状态不明后的 `notFound`）保留 UNKNOWN。未知修订号保留草稿。`observedState.provesCommandAdmission` 恒为 false。 |
| `client.rs` · `request`、`teardown_link`、`OutboundFrame.dispatched_tx`；`wire.rs` · `write_json_frame` | 写协程报告失败时，移动端返回 `LOCAL_NOT_SENT`，但写帧可能在部分字节已写入或刷新时失败。已报告投递成功的写入若随后丢失响应，返回 `SUBMISSION_UNKNOWN`。 | `recovery` 应区分确定未开始投递和投递结果不明。入队失败可在本地判定；最后一次刷新失败必须保留原定位记录，以便只读核查。 |
| `errors.rs` · `is_terminal_revoked`、`is_terminal_blocked`；`client.rs` · `handle_failure`、`HarnessRpcResponse` | 协调器区分撤权（`AUTH_REVOKED`、`FORBIDDEN`）、版本或身份阻断、`GRANT_CHANGED` 与暂时断连。桥接层只暴露错误码和文案，`RemoteError` 还可携带 `stage`、`retryable` 和 `submissionUnknown`。 | `remote::classify_error` 保留结构化字段并区分撤权、阻断、刷新授权、重试和写入未决，再由平台清理撤权 Host 的缓存或安排重连。 |

## C. 留在移动仓库的平台适配器

| 移动端文件与符号 | 所有者职责 |
| --- | --- |
| `client.rs` · `HarnessCoordinator::{new,snapshot,subscribe,stop_events,emit,publish_state,log_diag,diagnostics_text}`、`HarnessNotice::{State,DiagnosticLine}` | NSH 对象、UI 监听器及有界诊断。`PendingRpc`、`OutboundFrame` 和 `ActiveLink` 管理一次性响应通道、待发字节和连接内请求匹配。 |
| `client.rs` · `set_active`、`restore`、`pair`、`update_endpoint`、`clear_device`、`bump_epoch`、`teardown_link`、`run_connection`、`handle_failure`、`channel_kind_for`、`channel_kind_from_device`、`client_kind` | 前后台生命周期、本地连接代际、配对确认、重连计时、读写超时和平台身份。在当前连接上执行共享状态机输出的操作。 |
| `wire.rs` · `build_relay_ws_url_and_origin`、`build_ws_request`、`build_tls_connector`、`PinnedCertVerifier`、`connect_noise_channel`、`NoiseTransport`、`WsBytePipe`、`encode_relay_data`、`decode_relay_data` | 管理 WebSocket Origin 与路由、证书固定、Relay 加入、Noise XX 及对端身份核验。`PROLOGUE` 标识 Noise 握手。`WireLimits::{pre_auth,authenticated}`、`read_json_frame` 和 `write_json_frame` 在 RPC 解码前限制带长度前缀的 UTF-8 帧。传输错误和网络提示留在此处。 |
| `pairing.rs` · `PairingTarget`、`parse_pairing_link`、`HarnessIdentity::{generate,from_base64,to_base64,peer_id,peer_id_string}`、`SavedHarnessDevice`、`load_saved_device`、`save_device`、`clear_saved_device`、`default_device_name` | 验证链接、Relay room、证书指纹与邀请，Ed25519 身份由平台凭据适配器管理（Keychain，另有设备文件回退）。`RemoteHello.inviteSecret` 只在握手中使用。iOS 扫码由 `mod.rs` 重导出的 `scan_qr_code` 与 `HarnessQrScanResult` 接入。 |
| `cache.rs` · `save_shell_snapshot` / `load_shell_snapshot`、`save_session_prefs` / `load_session_prefs`、`save_session_snapshot` / `load_session_snapshot`、`cache_stats`、`HarnessCacheStats`、`HarnessProjectCacheEntry`、`clear_project_cache`、`clear_host_cache`、`clear_all_cache` | 当前实现存储应用数据目录下的 JSON 文件，按 Host 隔离，会话再按项目/线程隔离。文件布局、用量统计、清理和未来可能采用的 SQLite 后端都属于移动端。Host 建立新订阅前，只以离线状态展示缓存。 |
| `errors.rs` · `humanize_error`；`mod.rs` · 公开重导出 | 本地化文案与 NSH 接口归应用所有。共享恢复逻辑处理格式化之前的结构化错误码。 |
