[中文](backend-lifecycle.md) | **English**

# Backend lifecycle convergence

This document defines the target and acceptance boundaries. Implementation and behavioral validation determine which capabilities are available.

## Ownership

Host is the only client entry and owns project registration, activation, and cross-project configuration. Core retains execution, Store, and business receipt authority; the project service proves child exit and resource release. Clients keep projections and unsent input. One upgrade coordinator handles short downtime for the backend set; business views do not independently replace services.

NSH Mode A uses a process-owned read-only loopback snapshot when the native parent negotiates `surfaceV2`. Closing the last view or losing the parent disarms the listener. A new connection binds a fresh document to its Host port. Ordinary Web stays on the Host snapshot and Electron keeps its packaged scheme. See [Mode A](../api/host.en.md#mode-a-management-windows).

## Deliverables

1. Electron checks service ownership first and attaches to a compatible authenticated Host. Only confirmed absence permits a detached launch. Window close keeps the app available. Ordinary quit releases local resources and connections. Other clients, running turns, schedules and Remote can continue on the same generation.
2. Navigation, stopped-project history, and redacted model catalogs do not wait for execution initialization. Live sessions still read Core; persisted reads do not claim live execution state. Before a write, release the persisted reader lease and activate the target through existing authorization.
3. Allow project hibernation after fifteen continuous idle minutes. Core atomically confirms idleness; Host settles the stop receipt against the original generation. Hibernation preserves user scheduling intent. Future schedules retain only Host, which wakes Core ahead of the published next occurrence; Core retains trigger admission and deduplication. A standalone Host can reclaim idle projects after its final client releases and background demand ends. Enabled Remote or local Relay, managed service ownership, future schedules and unknown demand prevent release even without peers. Host checks admission again under the stop gate after scanning. Changes abort release. No replacement process starts.
4. Move workbench methods, consumers, and persistent responsibilities to existing Host/Core owners, deleting each old implementation after its callers switch. Native capabilities stay in Main. Workbench retirement is incomplete while supported domains still depend on it.

## Persisted state and invariants map

Before editing `clients/gui/packages/client/src/node/host-client.ts`, `clients/gui/app/src/core/service-client.cjs`, or `core/host/src/service_run.rs`, check ownership, lock order, and cross-language anchors below:

| Persisted file | Write owner | Purpose and core invariants |
| --- | --- | --- |
| `host/stop.json` | Host `server.rs` | Current Host stop receipt. Recovery reads the durable operation by its original request ID and checks the Host identity and generation. |
| `host/service-run.json` | Host `service_run.rs` | Runtime state and clean-exit proof. `lastCleanExitHostId` and `lastCleanExitGeneration` must bind to the same generation; an earlier generation's `clean` exit never proves the current generation exited cleanly. |

- **Cross-language parity anchors**:
  - Private file reads: `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, regular file + owner + `0600` mode, 256 KiB cap (Rust [storage.rs](../../core/local-service/src/storage.rs) ↔ JS `privateJson`).
  - Settled refusal: `state === "blocked"` with empty `projects` requires `hostBlocked === true` or `preparationInterrupted === true` (Rust `areal_host::settled_refusal` ↔ JS `isSettledRefusal`).
  - Shared contract vectors: [host-lifecycle-contract-vectors.json](../../schemas/host-lifecycle-contract-vectors.json), verified by both Rust `core/host/tests/lifecycle_contract_vectors.rs` and GUI `clients/gui/scripts/desktop-owner.test.cjs`.

After acquiring `host.lock`, a standalone Host releases an earlier generation’s global stop intent only when the pointer matches the original operation for the same Host. A missing or corrupt operation keeps the pointer in place and blocks activation and new stops. After detaching the pointer, the Host reconciles dispatch records and matching service receipts without replaying stops. Unconfirmed targets remain fenced until settlement or proof that a service managed by the same Host has stopped or changed generation. A current-generation stop continues to block activation.

Explicit stop or restart rechecks the canonical home, `hostId` and `generation` after confirmation. Before dispatch, Main persists the target, `requestId`, strategy and process instance in the profile’s `host-intents.json`. Reopening only queries original receipts online or offline. Project and Relay settlement still require same-generation clean exit and lease proof. Controlled `exec` may retain the PID and requires an authenticated successor with the expected version and digest. Missing evidence stays UNKNOWN. Main records the apply ID only after a prepared receipt. It removes the pending reference as soon as it verifies exit or a settled refusal. Before releasing the lock, Host records clean exit in the original stop operation’s private evidence. If a later exit replaces the latest generation, Main can still check that evidence by the original request ID, Host and generation while the receipt is retained.

A preparation or a refusal before stop dispatch leaves no stop reservation. The next startup clears the pointer. An interrupted controlled launch must revalidate the original stop and its clean exit, match the same staged target and acquire the named lock before completing the original apply.

Installation records `clientQuitPrepared`, `packageUsersReleased` and `hostStopped` separately. An external staged Host may continue active work after inventory, signature, digest, executable and late-loaded assets are verified and no other process uses the old bundle. In-bundle runtimes must stop safely. Unknown paths and other profiles using the bundle defer installation. A native handoff timeout never authorizes another install attempt. For ambiguous macOS process names, Main uses the bundled CLI to query kernel executable paths. For deleted executables, it checks the corresponding text mappings.

If binary verification or space preflight fails, Main enters Repair Mode before attaching. It applies the local network policy before allowing updates. Retry launches a fresh process. A valid upgrade prompt still requires the user’s choice. In Repair Mode or after a failed transport probe, installation detaches locally without claiming a Host stop. Both package scans remain mandatory, before native preparation and before handoff. When the CLI cannot be used, macOS supplies executable paths through the same kernel API. Unknown ownership still blocks installation.

Ordinary quit and explicit stop share a four-second budget across draft approval, window settlement and backend cleanup. Native confirmations and the unsaved settings dialog pause the clock while awaiting a choice. Saving resumes the clock. An unresponsive window still triggers native confirmation. Waiting renews the budget for the same attempt. Forced exit only detaches this desktop and may discard unsaved changes.

## Blocked explicit stop

NSH uses optional `stopDiagnosticsV1` to distinguish active work, unresolved startup, missing cleanup proof, pending global stop and unknown legacy blockers. Manual retry uses `ifIdle`. NSH verifies the original stop receipt, process exit and lease release before connecting to a new generation and resubscribing without replaying prompts.

Desktop negotiates `stopBlockersV1` to identify the operation that prevented a stop. Advanced Diagnostics retains both request IDs across settings and notice dismissal. Main checks `host.operation` using `blockerRequestId` and verifies the project, method and original generation. Missing or mismatched receipts leave the outcome unknown. Inspection never resubmits the operation or treats its settlement as a successful quit.

Automatic restoration skips hidden projects and unavailable workspace directories. Explicit selection and Back or Forward navigation retain access to persisted history. Manually stopped projects keep their explicit reconnect action.

## Acceptance

Upgrade checks cover interrupted recovery, lost responses, changed successor builds, and lock release. Read checks cover unavailable execution and stopped projects. Hibernation checks cover busy and unknown states, schedules, generation changes, and reactivation. Business paths assert authoritative receipts and client results. Process tests use isolated directories and never take over installed user data.
