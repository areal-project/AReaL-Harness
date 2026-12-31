[中文](client-core-mobile-alignment.md) | **English**

# Shared session state in the NSH mobile client

The mobile coordinator handles pairing, transport and local storage. After decoding a frame, pass the payload and the identity of the requesting subscription to the TypeScript modules in [client-ts](../../clients/client-ts/src/session/). The [NSH app shell](../../clients/nsh/app-shell/AppShell.tsx) and [side chat controller](../../clients/nsh/features/side/sideController.ts) show how the UI consumes this state.

## Applying reads and events

| Input | Shared implementation | Caller responsibility |
| --- | --- | --- |
| Shell snapshot or delta | [ShellProjection](../../clients/client-ts/src/session/navigation.ts) | Install the snapshot before applying deltas. Refresh the snapshot when the subscription changes. |
| Conversation snapshot or update | [SessionProjection](../../clients/client-ts/src/session/projection.ts) and [conversation patches](../../clients/client-ts/src/session/conversation.ts) | Bind the view to its stream identity. Discard stale events and refresh an invalidated view. |
| Older turns | [History](../../clients/client-ts/src/session/history.ts) | Keep the original request and cursor with the response. Preserve the scroll anchor when prepending turns. |

## Recovering a send

Record the request ID, project, thread and draft revision when the send starts. If the link drops before confirmation, [Submissions](../../clients/client-ts/src/session/receipts.ts) marks the send as unknown. On reconnect, process each `checkCommandReceipt` action against the original target. Leave the entry unknown while evidence is missing. Clear the draft only when an accepted receipt matches its revision.

The [NSH tests](../../clients/nsh/tests/sideSessionVectors.mjs) and [GUI tests](../../clients/gui/renderer/src/client-state-contract-vectors.test.ts) exercise the same [state examples](../../schemas/client-state-contract-vectors.json). Run `node --test clients/nsh/tests/sideSessionVectors.mjs` to check the projections without starting a Host.

## Adapters that stay in the mobile repository

| Mobile source and symbols | Responsibility at the boundary |
| --- | --- |
| `client.rs` · `HarnessCoordinator::{new,snapshot,subscribe,stop_events,emit,publish_state,log_diag,diagnostics_text}`, `HarnessNotice::{State,DiagnosticLine}` | NSH objects, UI listeners and bounded diagnostics. `PendingRpc`, `OutboundFrame` and `ActiveLink` own oneshots, queued bytes and per-link correlation. |
| `client.rs` · `set_active`, `restore`, `pair`, `update_endpoint`, `clear_device`, `bump_epoch`, `teardown_link`, `run_connection`, `handle_failure`, `channel_kind_for`, `channel_kind_from_device`, `client_kind` | Foreground/background lifecycle, local epoch, pairing confirmation, retry timers, read/write deadlines and platform identity. Execute shared effects on the current link. |
| `wire.rs` · `build_relay_ws_url_and_origin`, `build_ws_request`, `build_tls_connector`, `PinnedCertVerifier`, `connect_noise_channel`, `NoiseTransport`, `WsBytePipe`, `encode_relay_data`, `decode_relay_data` | WebSocket Origin and route, TLS pinning, relay join, Noise XX and expected peer verification. `PROLOGUE` identifies the Noise handshake. `WireLimits::{pre_auth,authenticated}`, `read_json_frame` and `write_json_frame` bound length-prefixed UTF-8 frames before RPC decoding. Transport errors and network hints stay here. |
| `pairing.rs` · `PairingTarget`, `parse_pairing_link`, `HarnessIdentity::{generate,from_base64,to_base64,peer_id,peer_id_string}`, `SavedHarnessDevice`, `load_saved_device`, `save_device`, `clear_saved_device`, `default_device_name` | Validate link, relay room, certificate fingerprint and invite, keep Ed25519 identity in the platform credential adapter (Keychain with a device-file fallback). `RemoteHello.inviteSecret` is transient. The iOS QR scanner enters via `mod.rs` re-exports `scan_qr_code` and `HarnessQrScanResult`. |
| `cache.rs` · `save_shell_snapshot` / `load_shell_snapshot`, `save_session_prefs` / `load_session_prefs`, `save_session_snapshot` / `load_session_snapshot`, `cache_stats`, `HarnessCacheStats`, `HarnessProjectCacheEntry`, `clear_project_cache`, `clear_host_cache`, `clear_all_cache` | Today these are JSON files under app data, scoped by host and, for sessions, project/thread. File layout, quotas/statistics, cleanup and any future SQLite backend belong to mobile. Display cached state as offline until the Host establishes a fresh subscription. |
| `errors.rs` · `humanize_error`; `mod.rs` · public re-exports | Localized copy and NSH-facing API remain with the app. Shared recovery consumes structured codes before formatting. |
