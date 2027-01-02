[中文](SECURITY.md) | **English**

# Security reporting

The project is under development; see [support boundaries](docs/features.en.md). The Runtime sandbox does not cover Core, explicitly trusted plugin Hosts or remote services.

Report permission bypasses, credential exposure, sandbox escapes or untrusted-input execution through private reporting on the repository's [GitHub Security page](https://github.com/areal-project/AReaL-Harness/security). If unavailable, open an [issue](https://github.com/areal-project/AReaL-Harness/issues) only to request a private contact channel; omit exploit steps, sensitive logs and credentials.

Include commit, operating system, minimal reproduction, expected boundary and actual impact. Use temporary directories and synthetic data; remove tokens, user prompts, private code and internal addresses. Use the issue template for ordinary bugs.

There is no stable-version maintenance window or response-time commitment yet. Fixes require permission, cancellation, persistence and cleanup validation on affected platforms.

## Interrupted work

When [Core reloads history](core/engine/src/store.rs), unconfirmed tool calls, child processes and hooks must retain `ToolOutcome::Unknown` for the affected execution records. Never replay them automatically. Only Core determines the final status of an unfinished Turn. Core marks it as `TurnStatus::Failed` if a process or hook outcome is unconfirmed or if a tool call, its hook or a plugin operation has the outcome `ToolOutcome::Unknown`. Otherwise, Core marks it as `TurnStatus::Interrupted`. Neither status proves that no side effect occurred.

## Renderer and local access

The [shared Renderer](clients/gui/packages/client/src/websocket.ts) connects to the local Host over the application WebSocket. [Loopback HTTP](core/host/src/web_http.rs) strictly validates the target `Host`. [WebSocket upgrade and authentication](core/host/src/loopback.rs) check `Origin`, a short-lived `ticket` and the service `generation`. Keep these protections against browser CSRF and DNS rebinding even on loopback.

Under [ADR 0017](docs/adr/0017-one-protocol-one-ui.en.md), preload IPC exposes only [registered native OS capabilities](clients/gui/packages/workbench/client/desktop-contract/shell-capabilities.ts). The Renderer must never directly access Unix `control.sock`, Node primitives or plaintext credentials.

**Threat model.** Local IPC does not defend against an already compromised native process running under the same UID. Do not add custom IPC payload encryption or a parallel client-side audit write-ahead log (WAL). Preserve `0600` control socket permissions, path and symlink checks and all loopback protections above.

## Sub-agent permissions

[Delegation](docs/design/multi-agent.en.md) freezes the final scope and runs Runtime `scope.check` before creating history or making the first model request. [Inspection tasks](docs/api/core.en.md#agent-tools) default to `read-only` (`sharedReadOnly`). Only explicit `inherit` in trusted configuration with a permitting profile selects `sharedInherited`. The parent Runtime ceiling and existing read-only constraints still apply. Reject unavailable scopes. Send requests for additional authority directly to a human. Cross-agent mail cannot grant approval. Deny execution if required approval is unavailable.

## Credentials and releases

- Provider API keys and subscription tokens are stored in plaintext in `~/.areal/host/host.db`. On Unix the directory uses `0700` and the database, WAL and SHM files use `0600`. Processes running as the same user can read them. Protect the database, backups and legacy credential files and keep them out of issue reports.
- The macOS [Keychain master key service](core/host/src/credential_io.rs) currently uses the normalized service home digest in `org.areal.credential.v1.<digest(home)>`. A unified `master.key` is pending a separate [ADR 0018 S3b](docs/adr/0018-detached-host-and-unified-vault.en.md) decision and is inactive today.
- The [GUI updater](clients/gui/app/src/update/controller.cjs) sets `allowDowngrade = false`. Stable and beta macOS GUI releases require Developer ID signing and notarization. Locally signed builds may omit notarization. The macOS CLI may use Developer ID signing and its packaging skips Apple notarization. Homebrew sync checks archive digests and rejects CLI formula downgrades. See the [release guide](docs/development/releasing.en.md).
- Register security exceptions only in the existing controlled registry for the relevant check. For example, the [public hygiene check](scripts/check-public-hygiene.py) lists approved test key files centrally. Do not create another exemption path.
