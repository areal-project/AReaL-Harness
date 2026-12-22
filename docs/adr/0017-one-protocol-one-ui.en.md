[中文](0017-one-protocol-one-ui.md) | **English**

# 0017: The Host is the only entry point; clients share one protocol and one UI

Status: accepted; the transitional Node workbench is retired and Rust Host owns GUI business. Unified protocol and client capabilities still require verification through their actual entry points. Building on the ownership in [ADR 0016](0016-shared-host.en.md), this decides how clients connect and how the UI is reused. It supersedes the statement in H2 of the [shared Host spec](../development/shared-host-spec.en.md) that "the Renderer keeps its current way of reaching Core": today the Renderer subscribes to business state through Host; Electron IPC provides native shell state and capabilities, without direct Renderer-to-Core access.

## Context

With the shared Host in place there are still three client entry points: the GUI uses 48 desktop commands on Electron Main, the remote web page and the phone use the Remote Gateway inside the Host, and TUI, CLI and the local web page ask the Host for a Core descriptor and connect to Core directly. There are also four UIs: the GUI Renderer, the remote web page, the phone page and `clients/web`. Send, stop, approve, configure and queue are implemented twice, once in Main (JS) and once in the Gateway (Rust). Main still holds about 27k lines of business code that browsers and phones cannot reuse.

NSH Mode A uses a process-owned read-only loopback snapshot when the native parent negotiates `surfaceV2`. Closing the last view or losing the parent disarms the listener. A new connection binds a fresh document to its Host port. Ordinary Web stays on the Host snapshot and Electron keeps its packaged scheme. See [Mode A](../api/host.en.md#mode-a-management-windows).

## Decision

1. **Clients are projections.** A client keeps only rebuildable projections and unsent drafts. Thread, Turn, Task and receipts are owned by Core; cross-project data is owned by the Host.
2. **The Host is the only client entry point.** GUI, web, phone, TUI and CLI connect only to the Host. The Host authenticates, authorizes, routes by `projectId` and wakes Core on demand. Project services and Core do not face clients; TUI direct-to-Core remains only for development and troubleshooting.
3. **One protocol, several transports.** Methods and messages keep the Host envelope `{version,id,method,params}` and the Gateway method table, with Rust and TypeScript types generated from one schema under `schemas/`. The local GUI and browsers use a `127.0.0.1` WebSocket the Host listens on; TUI and CLI use the Unix socket; remote clients use Noise (Direct or Relay). All three carry the same methods.
4. **One UI, several shells.** GUI and web share a React build. iOS uses NSH. The React/Capacitor mobile shell is deprecated. The Electron shell adds windows, notifications and file dialogs, plus desktop tools it registers with the Host; a browser adds nothing and is still fully usable. The UI shows entries by capability, not by platform.

   **macOS experiment.** For 90 calendar days from the merge of this amendment, experimental macOS distributions may use NSH only for windows, menus, shortcuts, the project and session sidebar, message timeline, composer and drafts, read-only diffs, and BrowserService preview and takeover. Electron remains the default release and regression baseline. Web and low-frequency surfaces (Settings, Diagnostics, Task Management and Admin) retain one React build. The experiment opens available low-frequency pages through authenticated Host web entry points.

   All shells share the Host protocol, authorization and original receipts. No new business IPC is allowed. Shared behavior must pass the same cross-language contract vectors and design tokens must come from one source. Before day 90, client and Host maintainers must record an adopt, renew or sunset decision in an ADR based on matched signed-window replays, input and scrolling correctness, resource use, recovery and privacy. On expiry, stop experimental distribution and revert to Electron unless a new decision authorizes continuation.

   Electron uses runtime digests only after v1 negotiates `runtimeMetadataV1`. All connections must share a generation. Missing control protocol or write capabilities prevent writes. Use the original version for management and never open a live Store directly. Native NSH integration requires separate acceptance.

5. **Capabilities follow grants and resources, not platforms.** Device grants are observe, submit, approve and manage. Phones get the first three by default; manage (credentials, pairing, deleting projects) is opted into at pairing. The only remaining limits are resource limits such as paging, frame size and chunked upload, announced in `hello`. Per-platform limits on session type, attachments or Workflow are removed.
6. **Rust Host and Core own business execution.** The initial protocol migration used a Host-supervised Node workbench service; that transition service is now deleted. Host owns cross-project business and execution preparation; Core owns project execution and history. The independent Node Relay retains transport responsibilities and owns no business state.

## Trade-offs

- Local traffic takes one extra hop through the Host, which is negligible; in return there is one place for auth, one list and one implementation. The performance risk is data volume, so sync must be a list subscription plus per-session subscriptions, never a full push.
- Removing the Node workbench process and private business transport reduces duplicate state and supervision paths. Electron, browser adapters and local Relay still use Node, and release layouts retain their required resources.
- During migration the old desktop IPC coexists with the protocol. New features go only into the protocol; the old IPC only shrinks.
- Released iOS and PWA clients keep working on the existing method table. New capabilities are added only through `hello` negotiation.

## Unchanged

One Host owns the main connection, registrations, operation ledger, journal and scheduling writes. Project recovery indexes rebuild from the ledger. Local clients negotiate stop diagnostics. Upgrades still require controlled downtime.

No Core Store format change, no data directory moves, no change to the supervision chain or cleanup proofs. UNKNOWN is never replayed, admission receipts win, and single-writer rules still hold. Implementation and acceptance are in the [implementation spec](../development/one-protocol-spec.en.md).

### Session backend boundary

Host routes session operations through AgentAdapter. Production registers only NativeCoreAdapter. Core retains ownership of native threads, admission and execution evidence. Host records command correlation before dispatch. Native records omit backend fields. Other correlations require backendId, ledgerBinding and sessionEpoch together. Reconciliation uses the original binding and operationId, preserves unknown outcomes and never synthesizes nativeRequestId. The test adapter exercises this contract without external processes or Core Store access. Clients negotiate session capabilities and model paging per connection. The service restricts adapter capabilities by project policy, device grants and current resources.
