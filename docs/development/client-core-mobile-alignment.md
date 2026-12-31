**中文** | [English](client-core-mobile-alignment.en.md)

# NSH 移动端的共享会话状态

移动端协调器负责配对、传输和本地存储。解帧后，将载荷和发起请求时的订阅身份交给 [client-ts](../../clients/client-ts/src/session/) 中的 TypeScript 模块。[NSH 应用壳](../../clients/nsh/app-shell/AppShell.tsx)和[侧聊控制器](../../clients/nsh/features/side/sideController.ts)展示了界面如何使用这些状态。

## 处理读取结果与事件

| 输入 | 共享实现 | 调用方职责 |
| --- | --- | --- |
| 壳层快照或增量 | [ShellProjection](../../clients/client-ts/src/session/navigation.ts) | 先安装快照，再应用增量。订阅变化时重新获取快照。 |
| 会话快照或更新 | [SessionProjection](../../clients/client-ts/src/session/projection.ts) 和[会话补丁](../../clients/client-ts/src/session/conversation.ts) | 将视图绑定到对应的流身份。丢弃过期事件，视图失效时重新读取。 |
| 历史回合 | [History](../../clients/client-ts/src/session/history.ts) | 将响应与原请求及游标一起处理。向前补入回合时保留滚动锚点。 |

## 恢复发送结果

开始发送时记录请求 ID、项目、线程和草稿版本。确认前断线时，[Submissions](../../clients/client-ts/src/session/receipts.ts) 将发送结果标为未知。重连后，按每条 `checkCommandReceipt` 指令向原目标查询回执。证据不足时保留未知状态。只有回执确认受理且草稿版本仍匹配时才清空草稿。

[NSH 测试](../../clients/nsh/tests/sideSessionVectors.mjs)和 [GUI 测试](../../clients/gui/renderer/src/client-state-contract-vectors.test.ts)使用同一组[状态样例](../../schemas/client-state-contract-vectors.json)。运行 `node --test clients/nsh/tests/sideSessionVectors.mjs` 即可验证这些投影，无需启动 Host。

## 留在移动仓库的平台适配器

| 移动端文件与符号 | 所有者职责 |
| --- | --- |
| `client.rs` · `HarnessCoordinator::{new,snapshot,subscribe,stop_events,emit,publish_state,log_diag,diagnostics_text}`、`HarnessNotice::{State,DiagnosticLine}` | NSH 对象、UI 监听器及有界诊断。`PendingRpc`、`OutboundFrame` 和 `ActiveLink` 管理一次性响应通道、待发字节和连接内请求匹配。 |
| `client.rs` · `set_active`、`restore`、`pair`、`update_endpoint`、`clear_device`、`bump_epoch`、`teardown_link`、`run_connection`、`handle_failure`、`channel_kind_for`、`channel_kind_from_device`、`client_kind` | 前后台生命周期、本地连接代际、配对确认、重连计时、读写超时和平台身份。在当前连接上执行共享状态机输出的操作。 |
| `wire.rs` · `build_relay_ws_url_and_origin`、`build_ws_request`、`build_tls_connector`、`PinnedCertVerifier`、`connect_noise_channel`、`NoiseTransport`、`WsBytePipe`、`encode_relay_data`、`decode_relay_data` | 管理 WebSocket Origin 与路由、证书固定、Relay 加入、Noise XX 及对端身份核验。`PROLOGUE` 标识 Noise 握手。`WireLimits::{pre_auth,authenticated}`、`read_json_frame` 和 `write_json_frame` 在 RPC 解码前限制带长度前缀的 UTF-8 帧。传输错误和网络提示留在此处。 |
| `pairing.rs` · `PairingTarget`、`parse_pairing_link`、`HarnessIdentity::{generate,from_base64,to_base64,peer_id,peer_id_string}`、`SavedHarnessDevice`、`load_saved_device`、`save_device`、`clear_saved_device`、`default_device_name` | 验证链接、Relay room、证书指纹与邀请，Ed25519 身份由平台凭据适配器管理（Keychain，另有设备文件回退）。`RemoteHello.inviteSecret` 只在握手中使用。iOS 扫码由 `mod.rs` 重导出的 `scan_qr_code` 与 `HarnessQrScanResult` 接入。 |
| `cache.rs` · `save_shell_snapshot` / `load_shell_snapshot`、`save_session_prefs` / `load_session_prefs`、`save_session_snapshot` / `load_session_snapshot`、`cache_stats`、`HarnessCacheStats`、`HarnessProjectCacheEntry`、`clear_project_cache`、`clear_host_cache`、`clear_all_cache` | 当前实现存储应用数据目录下的 JSON 文件，按 Host 隔离，会话再按项目/线程隔离。文件布局、用量统计、清理和未来可能采用的 SQLite 后端都属于移动端。Host 建立新订阅前，只以离线状态展示缓存。 |
| `errors.rs` · `humanize_error`；`mod.rs` · 公开重导出 | 本地化文案与 NSH 接口归应用所有。共享恢复逻辑处理格式化之前的结构化错误码。 |
