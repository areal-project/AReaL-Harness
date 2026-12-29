[中文](realtime.md) | **English**

# Standalone realtime audio client

The [native Rust package](../../realtime/Cargo.toml) has its own workspace. Build it on demand and start a fresh process for each connection. Ordinary agents do not load it. It has no Host, history, tool, microphone or speaker integration. The caller owns capture clocks, playback generations, moderation, permissions, concurrency and call budgets.

```sh
cd realtime
cargo test --locked
cargo build --locked --release
target/release/areal-realtime --version
```

## Private pipes v1

A trusted parent supplies the child with `AREAL_REALTIME_TOKEN` for the WSS Bearer header. Redirects are rejected. The client uses system trust roots by default. Setting `SSL_CERT_FILE` or `SSL_CERT_DIR` limits trust to the configured locations. Use trusted configuration for the endpoint and optional `subprotocol`. Keep credentials out of URLs, arguments, events and logs. Never take an address from a conversation. The unauthenticated `--loopback-test` mode accepts only plain WebSockets on IPv4 loopback. For local testing, `AREAL_REALTIME_TEST_RUNNER` may point to a launcher that preserves pipes and exit status.

Both pipes carry newline-delimited JSON, with a 2 MiB limit including the newline. The examples use placeholder addresses. Wait for matching `ready` before streaming mono PCM16LE in standard Base64, with consecutive `seq` starting at 0. Drain stdout concurrently. Invalid input and handshake, I/O or receipt timeouts fail the session. Treat a fixed `error.code` or nonzero exit as a failure. Require `closed` and a successful exit. On failure discard the connection and resume from the local consumption cursor without replaying accepted input.

For gateways requiring a second Live credential in addition to Bearer, a trusted launcher may set `AREAL_LIVE_AUTH_COOKIE` (one short-lived authorization pair) and `AREAL_LIVE_AUTH_URL` (the exact canonical WSS endpoint, including path and without a query) in that child only. Set both or neither. Only that Live handshake uses the pair. IPC cannot supply it, redirects are disabled, and turn and loopback modes ignore it. Do not reuse browser sessions or log credentials.

### Turn detection

```json
{"type":"start","version":1,"mode":"turn","url":"wss://voice.example.org","max_inflight":4,"receipt_timeout_ms":1280}
```

The server must confirm `x2-turn-160-v1`, session, format, disabled additional detection, non-fixture mode and both epochs. See [negotiation rules](../../realtime/src/turn/settings.rs) for optional `settings` and `onset_profile`. The client reports epochs and effective settings in `ready`. Each `append` carries `seq`, `audio` (exactly 5,120 decoded bytes at 16 kHz for 160 ms) and the capture-time boolean `playing`. Include silence. Consume `antduplex.frame` in order. Act on confirmed interruptions only when the captured playback still matches. Segment cuts and continuation alone do not admit business actions. Send `close` after all receipts. This stream sends no ASR commit.

#### Caller-managed deadlines

The trusted parent checks for `managed_turn: true` in `--version` and sends one `start` per connection.

```json
{"type":"start","version":1,"mode":"turn","url":"wss://voice.example.org","settings":{"preinfer":true},"max_inflight":8,"managed":{"ping_interval_ms":15000,"ping_timeout_ms":8000}}
```

- Only `turn` accepts `managed`. Omit `receipt_timeout_ms` in this mode. After the WebSocket upgrade, expect `{"type":"connected","version":1,"mode":"turn"}`. Hold all audio until negotiation completes. Verify `version`, `mode`, `backend_epoch`, `stream_epoch` and `settings` in `ready`. On every reconnect start a fresh process, reject reused stream epochs and require unchanged effective settings.
- Omit `settings` for server defaults and a null `ready.settings`. An explicit object, including `{}`, requires all 20 settings in the acknowledgement and an exact match for each override. Disabled thresholds use `null` in the pipe and `"off"` on the wire. With effective `preinfer` enabled, every frame must carry a boolean `_x_asr_candidate`. This is a hint for early recognition. It cannot commit a task.
- Record a monotonic timestamp and playback generation at capture. The caller owns connect, negotiation, receipt, silent grace, close and recovery deadlines. Convert input to 16 kHz before framing. Keep outstanding frames within `max_inflight` (1–16) and release one slot per verified receipt. Exceeding the window fails. The ping interval is 1,000–60,000 ms and the deadline for a matching pong is 500–60,000 ms. Heartbeats add no audio.
- The caller may apply its recovery budget to `REMOTE_CLOSED` (1000, 1001, 1012 or a lost connection), `TRANSPORT_RESET` and `PING_TIMEOUT`. Only the exact admission failure during negotiation yields `TURN_CAPACITY_BUSY`. Stop on `REMOTE_REJECTED`, `REALTIME_REJECTED`, `AUTH_REJECTED`, `HTTP_AUTH_REJECTED`, `TURN_SETTINGS_MISMATCH` or invalid or incomplete settings and receipts. Never replay automatically. Check `closed` and exit status on success. On failure close the pipes and reap the old process within a bound before deciding whether to reconnect.

### Server-initiated Live handshake

```json
{"type":"start","version":1,"mode":"live","url":"wss://voice.example.org","settings":{"profile":"sglang-omni-native-ea5bad3c","model":"example","input_rate":16000,"output_rate":24000,"max_inflight":8}}
```

This profile supports only the native audio subset of [this upstream revision](https://github.com/sgl-project/sglang-omni/tree/ea5bad3c6fd2c69ff976b64e15d4e8d107232d9a). Confirm the deployment endpoint, authentication, model and revision separately. The `ready` event gives sample rates, window size, cancellation and truncation capabilities. Each `append` carries only `seq` and `audio` (one sample to 80 ms). Release one slot per `sglang.input_audio.accepted`. Exceeding the window fails. There is a limit of 65,536 server events per session. Events cover the response lifecycle, output audio, assistant transcription and progress. Never treat assistant transcripts as user input. Only one response may be active. Unnegotiated tools and extensions are rejected.

The `cancel` command requires both `scope: "server_current"` and the locally observed `response_id`. It cancels whichever response is current on the server. If a terminal event is in transit, this may cancel the next reply. For strict per-response control, disable this command and discard old media locally or close the connection. Inspect each `response.done`. If granted, use `truncate` with `item_id` and the verified playback cursor `audio_end_ms`. There is no universal acknowledgement. Some adapters only apply truncation to the latest cancelled or finished reply. Send `end`, await `sglang.input_audio.ended` and `sglang.input_audio.drained`, send `close`, and check `session.closed`. The caller must control playback independently and discard stale output.

### Client-initiated Live handshake

```json
{"type":"start","version":1,"mode":"live","url":"wss://voice.example.org/v1/live/sessions","settings":{"profile":"live-session-pcm16-v1","model":"example"}}
```

Choose this profile for an endpoint where the client sends `session.start`. Verify the deployment path, model and authentication first. The client never retries a different handshake. The server must confirm 16 kHz `audio/pcm` in `session.started` under `session.audio.format`. A reported channel count must be one. A returned model name must match the request. If `ready.model_confirmed` is `false`, only the requested name is known.

Send one `append` every 40 ms at capture time with just `seq` and `audio` (640 samples, 1,280 bytes). The client sends `session.input_audio.append`. Local `written` with the same sequence number confirms completion of the WebSocket write. Remote consumption remains unknown. The profile rejects receipt windows, receipt timeouts, `playing`, `end`, `cancel` and `truncate`. The `delta` fields in `session.output_audio.delta` and `session.output_transcript.delta` contain assistant audio and text respectively. Never treat them as user input, tool authorization or playback approval. Unknown events fail the session.

During streaming and close, the client validates and discards capability notices (`info` with `code=capabilities`) and duration updates (`session.usage.updated`). These notices grant no permissions and produce no media or business input.

After `close`, the client discards late output. Check `session.closed`, `closed` and the exit status. Closing cannot prove drain, truncation or cancellation. This profile provides no response ownership or content approval. Validate the deployment separately using synthetic audio before integration.
