[中文](client-core-mobile-alignment.md) | **English**

# Moving the mobile NSH client onto client-core

> iOS now uses NSH. This mapping covers the shared Rust client core. The former React/Capacitor mobile UI is deprecated.

The mobile coordinator owns framing and transport. The shared Rust crate translates decoded `areal.remote.v2` responses into state transitions and recovery effects. The mobile call sites listed here were inspected at `d1b92b3ea148`, including working-tree changes to `wire.rs`. See the [Host protocol schema](../../schemas/areal-host-protocol-v1.json).

## A. State the mobile client can reuse today

| Mobile entry or input | Existing client-core API | Wire contract and behavior |
| --- | --- | --- |
| `client.rs` · `HarnessCoordinator::request`, `HarnessNotice::Event` carrying shell data | `ShellState::install_snapshot` / `apply_delta`, `ShellSubscriptionIdentity`, `ShellView`, `ShellDelta` | Feed `ShellSubscriptionResult.snapshot` and `ShellUpdated.delta` with connection ID, gateway generation, subscription ID and sequence. Rows merge by `projectId` or `sourceId`. Duplicate sequences do nothing. `ShellError::SequenceGap` calls for a fresh subscription. |
| `client.rs` · `session.open` with `view: "conversation"`, followed by `session.updated` / `session.invalidated` | `SessionClientCore::install_session` / `apply_event`, `SubscriptionIdentity`, `SessionAccess`, `SessionEvent` | `ConversationOpenResult`, `ConversationUpdated` and `ConversationInvalidated` carry the project, service generation and thread in addition to the stream identity. The reducer ignores foreign updates and emits `ClientEffect::ResubscribeSession` on a sequence gap. |
| `client.rs` · patch payload within `HarnessNotice::Event` | `apply_conversation_patch_in_place`, `ChangedItem`, `ClientEffect::ItemsChanged` | The `ConversationItemPatch` branches replace an item (`value`) or append a suffix (`textAppend`). `apply_event` invokes the reducer and returns the changed item coordinates. |
| `client.rs` · `session.history` result and the originating request | `HistoryPageResponse`, `SessionClientCore::apply_history_page`, `prepend_history_turns` | After conversion from `ConversationHistoryResult.page`, the reducer checks subscription, thread, persisted `snapshotId` and cursor cycles before prepending turns. |
| `client.rs` · a pending write, link loss, reconnect and definitive receipt | `begin_submission`, `on_transport_lost`, `restore_with_ledger`, `on_connected`, `settle_submission_receipt` | Once keyed by the original logical command, `SubmissionLedger` restores unresolved writes as UNKNOWN. `CheckCommandReceipt` requests a read. `ClearDraftIfRevisionMatches` applies only to the submitted draft revision. |

Implementation sources: [session](../../clients/client-core/src/lib.rs), [shell](../../clients/client-core/src/shell.rs), [patch](../../clients/client-core/src/patch.rs), [recovery](../../clients/client-core/src/recovery.rs).

## B. Pure conversions implemented in client-core

The platform passes decoded frames to [remote](../../clients/client-core/src/remote.rs) and persists the original command identity with [recovery](../../clients/client-core/src/recovery.rs).

| Mobile input | Shared API and behavior |
| --- | --- |
| `RemoteHello` / `RemoteReady` | `remote::supported_client_negotiated_capabilities()` advertises the patch decoder's `conversationTextAppendV1` feature. `remote::decode_ready` verifies the API and expected Host. The generated `RemoteReady` carries a `u64` grant revision and separate `capabilities`, `methods` and `negotiatedCapabilities`. |
| `shell.subscribe`, `session.open` and subsequent events | `remote::decode_read_result` takes the requested `remote::ReadView`. `remote::ReadResult::install` establishes the baseline. `remote::decode_notification` returns `remote::Notification` for `SessionClientCore::apply_event`, `ShellState::apply_delta` or `ShellState::invalidate`. A whole mobile snapshot becomes `thread` plus `history`. Whole updates emit `ClientEffect::SnapshotReplaced`. For an invalidation without a thread ID, supply the active identity. Resubscribe when shell invalidation returns `Ok(true)` or an update reports a gap or invalid delta. |
| `session.history` | Capture `remote::PendingHistoryRead` with the original stream identity, cursor and optional snapshot ID. `remote::decode_history_page` binds conversation `page.data` or mobile `turns` to that request. Pass the response to `SessionClientCore::apply_history_page`. |
| Persisted mobile locator and `command.read` | `recovery::ScopedLocator::restore_after_restart` restores an in-flight write as UNKNOWN. `command_read_params` supplies `params.commandId` for the original Host and project. `recovery::receipt_outcome` checks the authenticated Host, request project, command, method and thread. `ScopedLocator::settle_receipt` protects edited drafts and drafts with a missing revision. Pending, uncertain and missing receipts retain UNKNOWN. Target observations cannot establish admission. |
| Enqueue or flush failure | `SubmissionState::local_not_sent` settles a confirmed pre-dispatch failure. `SubmissionState::mark_dispatch_uncertain` preserves the original locator for a read after reconnect. |
| `RemoteError` | `remote::classify_error` returns `remote::ErrorAction` alongside the structured error. The platform handles revocation, version or identity blocks, grant refresh, uncertain writes, retryable transport failures and terminal failures. |

## C. Adapters that stay in the mobile repository

| Mobile source and symbols | Responsibility at the boundary |
| --- | --- |
| `client.rs` · `HarnessCoordinator::{new,snapshot,subscribe,stop_events,emit,publish_state,log_diag,diagnostics_text}`, `HarnessNotice::{State,DiagnosticLine}` | NSH objects, UI listeners and bounded diagnostics. `PendingRpc`, `OutboundFrame` and `ActiveLink` own oneshots, queued bytes and per-link correlation. |
| `client.rs` · `set_active`, `restore`, `pair`, `update_endpoint`, `clear_device`, `bump_epoch`, `teardown_link`, `run_connection`, `handle_failure`, `channel_kind_for`, `channel_kind_from_device`, `client_kind` | Foreground/background lifecycle, local epoch, pairing confirmation, retry timers, read/write deadlines and platform identity. Execute shared effects on the current link. |
| `wire.rs` · `build_relay_ws_url_and_origin`, `build_ws_request`, `build_tls_connector`, `PinnedCertVerifier`, `connect_noise_channel`, `NoiseTransport`, `WsBytePipe`, `encode_relay_data`, `decode_relay_data` | WebSocket Origin and route, TLS pinning, relay join, Noise XX and expected peer verification. `PROLOGUE` identifies the Noise handshake. `WireLimits::{pre_auth,authenticated}`, `read_json_frame` and `write_json_frame` bound length-prefixed UTF-8 frames before RPC decoding. Transport errors and network hints stay here. |
| `pairing.rs` · `PairingTarget`, `parse_pairing_link`, `HarnessIdentity::{generate,from_base64,to_base64,peer_id,peer_id_string}`, `SavedHarnessDevice`, `load_saved_device`, `save_device`, `clear_saved_device`, `default_device_name` | Validate link, relay room, certificate fingerprint and invite, keep Ed25519 identity in the platform credential adapter (Keychain with a device-file fallback). `RemoteHello.inviteSecret` is transient. The iOS QR scanner enters via `mod.rs` re-exports `scan_qr_code` and `HarnessQrScanResult`. |
| `cache.rs` · `save_shell_snapshot` / `load_shell_snapshot`, `save_session_prefs` / `load_session_prefs`, `save_session_snapshot` / `load_session_snapshot`, `cache_stats`, `HarnessCacheStats`, `HarnessProjectCacheEntry`, `clear_project_cache`, `clear_host_cache`, `clear_all_cache` | Today these are JSON files under app data, scoped by host and, for sessions, project/thread. File layout, quotas/statistics, cleanup and any future SQLite backend belong to mobile. Display cached state as offline until the Host establishes a fresh subscription. |
| `errors.rs` · `humanize_error`; `mod.rs` · public re-exports | Localized copy and NSH-facing API remain with the app. Shared recovery consumes structured codes before formatting. |
